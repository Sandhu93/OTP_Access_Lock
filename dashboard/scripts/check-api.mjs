// Mock check for lib/session.ts and lib/api.ts: `npm run check:api` (no network, no real credentials).
// Transpiles the two TypeScript files to a temp dir, stubs fetch + sessionStorage, and asserts the
// headers and JSON shapes the Cloudflare Worker contract expects.
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const ts = require(join(root, 'node_modules', 'typescript'));

const out = mkdtempSync(join(tmpdir(), 'acl-api-check-'));
writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}');
for (const name of ['session', 'api']) {
  const source = readFileSync(join(root, 'lib', `${name}.ts`), 'utf8');
  const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
  writeFileSync(join(out, `${name}.js`), outputText);
}

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example-project.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';
process.env.NEXT_PUBLIC_API_BASE_URL = 'http://worker.test/';

const store = new Map();
globalThis.window = {sessionStorage: {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k)}};

const calls = [];
let handler = async () => new Response('{}', {status: 200});
globalThis.fetch = async (url, init = {}) => {
  calls.push({url: String(url), method: init.method ?? 'GET', headers: {...(init.headers ?? {})}, body: init.body, credentials: init.credentials});
  return handler(String(url), init);
};
const jsonResponse = (status, body) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
const tokenBody = (access, refresh, ttl = 3600) => ({access_token: access, refresh_token: refresh, expires_in: ttl, user: {email: 'admin@example.com'}});

const session = require(join(out, 'session.js'));
const {dashboardApi, ApiError} = require(join(out, 'api.js'));
const TENANT = '11111111-1111-4111-8111-111111111111';
let passed = 0;
const test = async (name, fn) => { calls.length = 0; await fn(); passed += 1; console.log(`ok - ${name}`); };

await test('wrong password maps to invalid_credentials and stores nothing', async () => {
  handler = async () => jsonResponse(400, {error_code: 'invalid_credentials', msg: 'Invalid login credentials'});
  await assert.rejects(session.signIn('admin@example.com', 'bad'), e => e.code === 'invalid_credentials' && /Wrong email or password/.test(e.message));
  assert.equal(session.readSession(), null);
});

await test('sign-in posts to GoTrue password grant with the apikey header', async () => {
  handler = async () => jsonResponse(200, tokenBody('access-1', 'refresh-1'));
  await session.signIn('admin@example.com', 'pw');
  const call = calls[0];
  assert.equal(call.url, 'https://example-project.supabase.co/auth/v1/token?grant_type=password');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.apikey, 'sb_publishable_test');
  assert.deepEqual(JSON.parse(call.body), {email: 'admin@example.com', password: 'pw'});
  const stored = session.readSession();
  assert.equal(stored.accessToken, 'access-1');
  assert.equal(stored.refreshToken, 'refresh-1');
});

await test('API calls send Bearer + X-Tenant-ID, no cookies/CSRF, no trailing slash', async () => {
  handler = async () => jsonResponse(200, [{id: 'u1', status: 'pending_review'}]);
  const rows = await dashboardApi.getRequests(TENANT);
  assert.equal(rows[0].id, 'u1');
  const call = calls[0];
  assert.equal(call.url, 'http://worker.test/api/v1/admin/unlock-requests');
  assert.equal(call.headers.Authorization, 'Bearer access-1');
  assert.equal(call.headers['X-Tenant-ID'], TENANT);
  assert.equal(call.credentials, undefined);
  assert.equal(call.headers['X-CSRFToken'], undefined);
  assert.equal(calls.filter(c => c.url.includes('csrf')).length, 0);
});

await test('approve posts {reason} as JSON and returns the request view', async () => {
  handler = async () => jsonResponse(200, {id: 'r1', status: 'approved_waiting_second_party', otp_delivery_status: 'pending'});
  const view = await dashboardApi.approveUnlockRequest(TENANT, 'r1', 'Approved for demo');
  assert.equal(view.status, 'approved_waiting_second_party');
  const call = calls[0];
  assert.equal(call.url, 'http://worker.test/api/v1/admin/unlock-requests/r1/approve');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(call.body), {reason: 'Approved for demo'});
  assert.equal(calls.length, 1);
});

await test('auth/me parses a uuid user id and memberships; auth/config is {mode:supabase}', async () => {
  handler = async url => url.endsWith('/auth/config')
    ? jsonResponse(200, {mode: 'supabase'})
    : jsonResponse(200, {authenticated: true, user: {id: '22222222-2222-4222-8222-222222222222', email: 'admin@example.com', name: 'admin@example.com'}, mfa: false, memberships: [{tenant_id: TENANT, tenant_name: 'Northstar Bank', role: 'owner'}]});
  const me = await dashboardApi.getAuthMe();
  assert.equal(typeof me.user.id, 'string');
  assert.equal(me.memberships[0].role, 'owner');
  assert.deepEqual(await dashboardApi.getAuthConfig(), {mode: 'supabase'});
  assert.equal(calls.find(c => c.url.endsWith('/auth/config')).headers.Authorization, undefined);
});

await test('Worker error bodies surface detail and error_code (reason too short)', async () => {
  handler = async () => jsonResponse(400, {detail: 'reason: must be 3 to 1000 characters', error_code: 'invalid_request', field: 'reason'});
  await assert.rejects(dashboardApi.rejectDevice(TENANT, 'd1', 'x'), e => e instanceof ApiError && e.status === 400 && e.code === 'invalid_request' && /reason/.test(e.message));
});

await test('a 401 triggers one refresh (grant_type=refresh_token) and a retry with the new token', async () => {
  handler = async (url, init) => {
    if (url.includes('grant_type=refresh_token')) return jsonResponse(200, tokenBody('access-2', 'refresh-2'));
    return init.headers.Authorization === 'Bearer access-2' ? jsonResponse(200, []) : jsonResponse(401, {detail: 'session has expired; sign in again', error_code: 'session_expired'});
  };
  assert.deepEqual(await dashboardApi.getAlerts(TENANT), []);
  assert.equal(calls.length, 3);
  assert.deepEqual(JSON.parse(calls[1].body), {refresh_token: 'refresh-1'});
  assert.equal(calls[1].headers.apikey, 'sb_publishable_test');
  assert.equal(session.readSession().refreshToken, 'refresh-2');
});

await test('an access token near expiry is refreshed before the call', async () => {
  store.set('acl.dashboard.session', JSON.stringify({accessToken: 'old', refreshToken: 'refresh-2', expiresAt: Math.floor(Date.now() / 1000) + 10, email: 'a'}));
  handler = async url => url.includes('grant_type=refresh_token') ? jsonResponse(200, tokenBody('access-3', 'refresh-3')) : jsonResponse(200, []);
  await dashboardApi.getSites(TENANT);
  assert.ok(calls[0].url.includes('grant_type=refresh_token'));
  assert.equal(calls[1].headers.Authorization, 'Bearer access-3');
});

await test('a 401 that survives a refresh clears the session as session_expired', async () => {
  handler = async url => url.includes('grant_type=refresh_token') ? jsonResponse(200, tokenBody('access-4', 'refresh-4')) : jsonResponse(401, {detail: 'invalid session token', error_code: 'not_authenticated'});
  await assert.rejects(dashboardApi.getUsers(TENANT), e => e.code === 'session_expired');
  assert.equal(session.readSession(), null);
});

await test('with no session, calls fail with no_session before touching the network', async () => {
  await assert.rejects(dashboardApi.getOverview(TENANT), e => e.code === 'no_session');
  assert.equal(calls.length, 0);
});

await test('an unreachable Worker is reported as unreachable', async () => {
  await session.signIn('admin@example.com', 'pw').catch(() => {});
  handler = async url => { if (url.includes('/auth/v1/token')) return jsonResponse(200, tokenBody('access-5', 'refresh-5')); throw new TypeError('fetch failed'); };
  await session.signIn('admin@example.com', 'pw');
  await assert.rejects(dashboardApi.getLockers(TENANT), e => e instanceof ApiError && e.code === 'unreachable');
});

await test('sign-out clears the stored session and revokes with the bearer token', async () => {
  handler = async () => new Response(null, {status: 204});
  await dashboardApi.signOut();
  assert.equal(session.readSession(), null);
  const call = calls.at(-1);
  assert.equal(call.url, 'https://example-project.supabase.co/auth/v1/logout');
  assert.equal(call.headers.Authorization, 'Bearer access-5');
});

console.log(`${passed} checks passed`);

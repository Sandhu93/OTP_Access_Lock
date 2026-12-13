const test = require('node:test');
const assert = require('node:assert/strict');

const {expiresSoon, refreshSession, signInWithPassword} = require('../src/auth/supabaseAuth');

const config = {supabaseUrl: 'https://project.supabase.co/', publishableKey: 'sb_publishable_test'};

function fakeFetch(status, body, calls = []) {
  const impl = async (url, init) => {
    calls.push({url, init});
    return {ok: status >= 200 && status < 300, status, json: async () => body};
  };
  impl.calls = calls;
  return impl;
}

test('password sign-in posts email and password to the Supabase token endpoint', async () => {
  const fetchImpl = fakeFetch(200, {access_token: 'at', refresh_token: 'rt', expires_in: 3600, user: {email: 'person-a@example.com'}});
  const session = await signInWithPassword({...config, email: ' Person-A@Example.com ', password: 'pw', fetchImpl, now: 1_000_000});
  const [call] = fetchImpl.calls;
  assert.equal(call.url, 'https://project.supabase.co/auth/v1/token?grant_type=password');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.apikey, 'sb_publishable_test');
  assert.deepEqual(JSON.parse(call.init.body), {email: 'person-a@example.com', password: 'pw'});
  assert.equal(session.accessToken, 'at');
  assert.equal(session.refreshToken, 'rt');
  assert.equal(session.email, 'person-a@example.com');
  assert.equal(session.accessTokenExpirationDate, new Date(1_000_000 + 3_600_000).toISOString());
});

test('expires_at (epoch seconds) wins over expires_in', async () => {
  const fetchImpl = fakeFetch(200, {access_token: 'at', refresh_token: 'rt', expires_in: 10, expires_at: 2000});
  const session = await signInWithPassword({...config, email: 'a@b.c', password: 'pw', fetchImpl});
  assert.equal(session.accessTokenExpirationDate, new Date(2_000_000).toISOString());
});

test('wrong credentials give a friendly message and a 400 status', async () => {
  const fetchImpl = fakeFetch(400, {error_code: 'invalid_credentials', msg: 'Invalid login credentials'});
  await assert.rejects(signInWithPassword({...config, email: 'a@b.c', password: 'bad', fetchImpl}), error => {
    assert.equal(error.message, 'Incorrect email or password.');
    assert.equal(error.status, 400);
    return true;
  });
});

test('a network failure is reported without a status', async () => {
  const fetchImpl = async () => { throw new Error('Network request failed'); };
  await assert.rejects(signInWithPassword({...config, email: 'a@b.c', password: 'pw', fetchImpl}), error => error.status === 0 && /internet/.test(error.message));
});

test('refresh exchanges the refresh token and keeps it when the response omits one', async () => {
  const fetchImpl = fakeFetch(200, {access_token: 'new', expires_in: 3600});
  const session = await refreshSession({...config, session: {refreshToken: 'old-rt', email: 'a@b.c'}, fetchImpl, now: 0});
  const [call] = fetchImpl.calls;
  assert.equal(call.url, 'https://project.supabase.co/auth/v1/token?grant_type=refresh_token');
  assert.deepEqual(JSON.parse(call.init.body), {refresh_token: 'old-rt'});
  assert.equal(session.accessToken, 'new');
  assert.equal(session.refreshToken, 'old-rt');
  assert.equal(session.email, 'a@b.c');
});

test('a rejected refresh token surfaces as a 4xx error', async () => {
  const fetchImpl = fakeFetch(400, {error_code: 'refresh_token_not_found'});
  await assert.rejects(refreshSession({...config, session: {refreshToken: 'x'}, fetchImpl}), error => error.status === 400 && /expired/.test(error.message));
});

test('expiresSoon treats a token inside the margin as expiring', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(expiresSoon({accessToken: 't', accessTokenExpirationDate: new Date(now + 30_000).toISOString()}, now), true);
  assert.equal(expiresSoon({accessToken: 't', accessTokenExpirationDate: new Date(now + 300_000).toISOString()}, now), false);
  assert.equal(expiresSoon(null, now), true);
});

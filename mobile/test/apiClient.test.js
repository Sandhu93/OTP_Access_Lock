const test = require('node:test');
const assert = require('node:assert/strict');

const {createAccessLockApi} = require('../src/backend/apiClient');

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {get: name => (name.toLowerCase() === 'content-type' && body !== undefined ? 'application/json' : '')},
    json: async () => body,
  };
}

function makeApi(responses, options = {}) {
  const calls = [];
  const queue = [...responses];
  const tokenCalls = [];
  const api = createAccessLockApi({
    baseUrl: 'https://api.example.workers.dev/',
    getAccessToken: async force => { tokenCalls.push(Boolean(force)); return force ? 'fresh-token' : 'token'; },
    getDeviceId: async () => '11111111-1111-4111-8111-111111111111',
    fetchImpl: async (url, init) => { calls.push({url, init}); return queue.shift(); },
    ...options,
  });
  return {api, calls, tokenCalls};
}

test('requests carry the bearer token and X-Device-ID against the configured base URL', async () => {
  const {api, calls} = makeApi([response(200, [])]);
  await api.listUnlockRequests();
  assert.equal(calls[0].url, 'https://api.example.workers.dev/api/v1/mobile/unlock-requests');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer token');
  assert.equal(calls[0].init.headers['X-Device-ID'], '11111111-1111-4111-8111-111111111111');
});

test('locker_busy becomes a friendly message and keeps its error code', async () => {
  const detail = 'another unlock request is already in progress for this locker; only one person can initiate at a time';
  const {api} = makeApi([response(409, {detail, error_code: 'locker_busy'})]);
  await assert.rejects(api.createUnlockRequest({locker_id: 'x'}), error => {
    assert.equal(error.status, 409);
    assert.equal(error.errorCode, 'locker_busy');
    assert.match(error.message, /Only one person can start a request at a time/);
    return true;
  });
});

test('an unknown error code falls back to the Worker detail text', async () => {
  const {api} = makeApi([response(400, {detail: 'reason: must be 3 to 500 characters', error_code: 'invalid_request'})]);
  await assert.rejects(api.createUnlockRequest({}), error => error.message === 'reason: must be 3 to 500 characters');
});

test('a 401 is retried once with a forced token refresh', async () => {
  const {api, calls, tokenCalls} = makeApi([response(401, {detail: 'session has expired; sign in again', error_code: 'session_expired'}), response(200, [{id: 'r'}])]);
  const result = await api.listUnlockRequests();
  assert.deepEqual(result, [{id: 'r'}]);
  assert.deepEqual(tokenCalls, [false, true]);
  assert.equal(calls[1].init.headers.Authorization, 'Bearer fresh-token');
});

test('a second 401 is reported, not retried again', async () => {
  const {api, calls} = makeApi([response(401, {error_code: 'not_authenticated'}), response(401, {error_code: 'not_authenticated'})]);
  await assert.rejects(api.listUnlockRequests(), error => error.status === 401);
  assert.equal(calls.length, 2);
});

test('the OTP verify 400 body is exposed with attempts_remaining and error_code', async () => {
  const body = {verified: false, attempts_remaining: 1, error_code: 'otp_invalid'};
  const {api, calls} = makeApi([response(400, body)]);
  await assert.rejects(api.verifyOtpChallenge('22222222-2222-4222-8222-222222222222', '123456'), error => {
    assert.equal(error.errorCode, 'otp_invalid');
    assert.equal(error.body.attempts_remaining, 1);
    return true;
  });
  assert.equal(calls[0].url, 'https://api.example.workers.dev/api/v1/mobile/otp-challenges/22222222-2222-4222-8222-222222222222/verify');
  assert.deepEqual(JSON.parse(calls[0].init.body), {otp: '123456'});
});

test('DELETE presence returns null on 204', async () => {
  const {api, calls} = makeApi([{ok: true, status: 204, headers: {get: () => ''}}]);
  assert.equal(await api.endPresenceSession('33333333-3333-4333-8333-333333333333'), null);
  assert.equal(calls[0].init.method, 'DELETE');
});

test('request routes match the Worker', async () => {
  const {api, calls} = makeApi(Array.from({length: 6}, () => response(200, {})));
  await api.registerDevice({platform: 'android', public_key_fingerprint: 'ab'});
  await api.listEligibleSecondParties('loc id');
  await api.createLockerPresenceSession({});
  await api.createPresenceSession({});
  await api.heartbeatPresence('sess', {ble_session_id: '0011223344556677'});
  await api.getOtpChallenge('chal');
  const routes = calls.map(call => `${call.init.method || 'GET'} ${call.url.replace('https://api.example.workers.dev', '')}`);
  assert.deepEqual(routes, [
    'POST /api/v1/mobile/devices/register',
    'GET /api/v1/mobile/eligible-second-parties?locker_id=loc%20id',
    'POST /api/v1/mobile/locker-presence-sessions',
    'POST /api/v1/mobile/presence-sessions',
    'PATCH /api/v1/mobile/presence-sessions/sess/heartbeat',
    'GET /api/v1/mobile/otp-challenges/chal',
  ]);
});

/** Self-test of the pure parts of the rehearsal (no network, no broker, no secrets):
 *
 *   node scripts/rehearsal-selftest.mjs
 *
 * Covers the firmware header parser, the lock's grant verification (claims re-serialised in
 * received order, raw ES256 signature, every rejection path in firmware order) and the event JSON.
 * Finally it runs rehearsal-crosscheck.mjs, which signs grants with the Worker's own TypeScript
 * (src/grants.ts + src/providers.ts) to prove both sides agree on bytes. */
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {generateKeyPairSync, randomBytes, randomUUID, sign} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
  LockVerifier, deviceFingerprint, eventForOutcome, firmwareBase64urlDecode, grantEventPayload, headerMultilineString,
  headerPublicPoint, headerString, keyFingerprint, parseDeviceHeader, parseDotEnv, publicKeyFromPem, publicKeyFromPoint, sameKey,
  wranglerVar, wrongOtp,
} from './rehearsal-lib.mjs';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}\n${error.stack}`);
    process.exitCode = 1;
  }
}

const TENANT = '28d603d7-2164-4ab3-adb6-0d53334e98e6';
const LOCKER = 'acba64a7-bbd9-46a8-afe2-0fe155d70ad3';
const KEY_ID = 'access-lock-worker-v1';
const SESSION_A = '0011223344556677';
const SESSION_B = '8899aabbccddeeff';

const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
const other = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});

/** The Worker's canonicalClaims() order and buildEnvelope() shape (src/grants.ts). */
function claims(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    grant_id: randomUUID(),
    request_id: randomUUID(),
    tenant_id: TENANT,
    locker_id: LOCKER,
    required_presence_ids: [SESSION_A, SESSION_B],
    issued_at: now,
    expires_at: now + 45,
    key_id: KEY_ID,
    nonce: randomBytes(24).toString('base64url'),
    ...overrides,
  };
}
function envelope(grant, {key = privateKey, algorithm = 'ES256', tamper} = {}) {
  const text = JSON.stringify(grant);
  const signature = sign('sha256', Buffer.from(text), {key, dsaEncoding: 'ieee-p1363'}).toString('base64url');
  const body = `{"grant":${tamper ? tamper(text) : text},"signature":"${signature}","algorithm":"${algorithm}"}`;
  return Buffer.from(body);
}
const lock = (sessions = [SESSION_A, SESSION_B]) =>
  new LockVerifier({tenantId: TENANT, lockerId: LOCKER, keyId: KEY_ID, publicKey, sessions});
const now = () => Math.floor(Date.now() / 1000);

// --- Header parsing -------------------------------------------------------------------------------

const pem = publicKey.export({type: 'spki', format: 'pem'});
const jwk = publicKey.export({format: 'jwk'});
const pointBytes = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);

function headerText({eol = '\n', withPoint = true, pemOverride = pem, pointOverride = pointBytes} = {}) {
  const pemLines = pemOverride.trimEnd().split('\n').map(line => `"${line}\\n"`).join(`\\${eol}`);
  return [
    '#ifndef DEMO_DEVICE_CONFIG_H',
    '#define DEMO_WIFI_SSID "net"',
    '#define DEMO_WIFI_PASSWORD "do-not-read-me"',
    '#define DEMO_MQTT_URI "mqtts://broker.example:8883"',
    '#define DEMO_MQTT_CLIENT_ID "lock-demo"',
    '#define DEMO_MQTT_USERNAME "someuser"',
    '#define DEMO_MQTT_PASSWORD "do-not-read-me-either"',
    `#define DEMO_TENANT_ID "${TENANT}"`,
    `#define DEMO_LOCKER_ID "${LOCKER}"`,
    `#define DEMO_SIGNING_KEY_ID "${KEY_ID}"`,
    withPoint ? `static const uint8_t DEMO_SIGNING_PUBLIC_KEY[] = { ${[...pointOverride].map(b => `0x${b.toString(16).padStart(2, '0')}`).join(',')} };` : '',
    '#define DEMO_SIGNING_PUBLIC_KEY_LEN 65U',
    `#define DEMO_SIGNING_PUBLIC_KEY_PEM ${pemLines}`,
    '#endif',
  ].join(eol);
}

test('header: plain defines, and the passwords are never needed', () => {
  const text = headerText();
  assert.equal(headerString(text, 'DEMO_TENANT_ID'), TENANT);
  assert.equal(headerString(text, 'DEMO_MQTT_USERNAME'), 'someuser');
  const parsed = parseDeviceHeader(text);
  assert.equal(parsed.mqttUri, 'mqtts://broker.example:8883');
  assert.ok(!JSON.stringify(parsed).includes('do-not-read-me'));
});

test('header: multi-line backslash-continued PEM macro is concatenated and unescaped (LF and CRLF)', () => {
  for (const eol of ['\n', '\r\n']) {
    const parsed = headerMultilineString(headerText({eol}), 'DEMO_SIGNING_PUBLIC_KEY_PEM');
    assert.equal(parsed, pem);
    assert.ok(sameKey(publicKeyFromPem(parsed), publicKey));
  }
});

test('header: the byte array and the PEM describe the same key; the bytes win when they differ', () => {
  const text = headerText();
  assert.deepEqual(headerPublicPoint(text), pointBytes);
  assert.ok(sameKey(publicKeyFromPoint(pointBytes), publicKey));
  const parsed = parseDeviceHeader(text);
  assert.equal(parsed.warnings.length, 0);
  assert.equal(keyFingerprint(parsed.publicKey), keyFingerprint(publicKey));
  const otherJwk = other.publicKey.export({format: 'jwk'});
  const otherPoint = Buffer.concat([Buffer.from([4]), Buffer.from(otherJwk.x, 'base64url'), Buffer.from(otherJwk.y, 'base64url')]);
  const mismatched = parseDeviceHeader(headerText({pointOverride: otherPoint}));
  assert.equal(mismatched.warnings.length, 1);
  assert.ok(sameKey(mismatched.publicKey, other.publicKey));
});

test('header: PEM only works, and a missing define is a clear error', () => {
  const parsed = parseDeviceHeader(headerText({withPoint: false}));
  assert.ok(sameKey(parsed.publicKey, publicKey));
  assert.throws(() => parseDeviceHeader('#define DEMO_TENANT_ID "x"\n'), /DEMO_LOCKER_ID/);
});

test('header: the real header in this checkout parses (if present)', () => {
  let text;
  try {
    text = readFileSync(new URL('../../include/demo_device_config.h', import.meta.url), 'utf8');
  } catch {
    return;
  }
  if (!text) return;
  const parsed = parseDeviceHeader(text);
  assert.match(parsed.tenantId, /^[0-9a-f-]{36}$/);
  assert.match(parsed.lockerId, /^[0-9a-f-]{36}$/);
  assert.ok(parsed.publicKey);
  assert.equal(parsed.warnings.length, 0, parsed.warnings.join('; '));
});

// --- Verification: accept ---------------------------------------------------------------------------

test('verify: a Worker-shaped envelope is accepted and identifiers are echoed', () => {
  const grant = claims();
  const outcome = lock().verify(envelope(grant), now());
  assert.equal(outcome.result, 'accepted');
  assert.equal(outcome.details.authenticated, true);
  assert.equal(outcome.details.grant_id, grant.grant_id);
  assert.equal(outcome.details.request_id, grant.request_id);
  assert.deepEqual(outcome.claims.required_presence_ids, [SESSION_A, SESSION_B]);
});

test('verify: session ids match case-insensitively; a third session is allowed', () => {
  const grant = claims({required_presence_ids: [SESSION_A.toUpperCase(), SESSION_B]});
  assert.equal(lock().verify(envelope(grant), now()).result, 'accepted');
  const third = '0102030405060708';
  assert.equal(lock([SESSION_A, SESSION_B, third]).verify(envelope(claims({required_presence_ids: [SESSION_A, third]})), now()).result, 'accepted');
});

test('verify: claims are re-serialised in RECEIVED order (a re-ordered grant signed as sent is accepted)', () => {
  const grant = claims();
  const reordered = {nonce: grant.nonce, key_id: grant.key_id, ...grant};
  assert.equal(lock().verify(envelope(reordered), now()).result, 'accepted');
});

// --- Verification: every rejection, in firmware order -----------------------------------------------

test('verify: signature over different bytes than the envelope carries is bad_signature', () => {
  const grant = claims();
  const text = JSON.stringify(grant);
  const forged = text.replace(grant.nonce, `${grant.nonce.slice(0, -1)}${grant.nonce.endsWith('A') ? 'B' : 'A'}`);
  const outcome = lock().verify(envelope(grant, {tamper: () => forged}), now());
  assert.equal(outcome.result, 'bad_signature');
  assert.equal(outcome.details.authenticated, false);
});

test('verify: whitespace in the signed text breaks the signature (compact JSON is required)', () => {
  const grant = claims();
  const signature = sign('sha256', Buffer.from(JSON.stringify(grant, null, 1)), {key: privateKey, dsaEncoding: 'ieee-p1363'}).toString('base64url');
  const body = Buffer.from(`{"grant":${JSON.stringify(grant, null, 1)},"signature":"${signature}","algorithm":"ES256"}`);
  assert.equal(lock().verify(body, now()).result, 'bad_signature');
});

test('verify: another key, DER signatures and truncated signatures are bad_signature', () => {
  assert.equal(lock().verify(envelope(claims(), {key: other.privateKey}), now()).result, 'bad_signature');
  const grant = claims();
  const der = sign('sha256', Buffer.from(JSON.stringify(grant)), privateKey).toString('base64url');
  assert.equal(lock().verify(Buffer.from(`{"grant":${JSON.stringify(grant)},"signature":"${der}","algorithm":"ES256"}`), now()).result, 'bad_signature');
  const good = JSON.parse(envelope(claims()).toString());
  good.signature = good.signature.slice(0, 40);
  assert.equal(lock().verify(Buffer.from(JSON.stringify(good)), now()).result, 'bad_signature');
});

test('verify: wrong key_id, tenant or locker is wrong_device (before the signature is even checked)', () => {
  for (const patch of [{key_id: 'access-lock-kms-v1'}, {tenant_id: randomUUID()}, {locker_id: randomUUID()}]) {
    const outcome = lock().verify(envelope(claims(patch)), now());
    assert.equal(outcome.result, 'wrong_device');
    assert.equal(outcome.details.authenticated, false);
  }
  // Even an unsigned wrong-device grant is wrong_device, not bad_signature.
  const unsigned = Buffer.from(`{"grant":${JSON.stringify(claims({key_id: 'nope'}))},"signature":"AAAA","algorithm":"ES256"}`);
  assert.equal(lock().verify(unsigned, now()).result, 'wrong_device');
});

test('verify: malformed envelopes are bad_payload', () => {
  const grant = claims();
  const cases = [
    Buffer.alloc(0),
    Buffer.from('not json'),
    Buffer.from('[]'),
    Buffer.from(`{"grant":${JSON.stringify(grant)},"signature":"AAAA"}`),
    envelope(grant, {algorithm: 'HS256'}),
    Buffer.from(`{"grant":"x","signature":"AAAA","algorithm":"ES256"}`),
    Buffer.from(`{"grant":${JSON.stringify({...grant, nonce: ''})},"signature":"AAAA","algorithm":"ES256"}`),
    Buffer.from(`{"grant":${JSON.stringify({...grant, issued_at: 'soon'})},"signature":"AAAA","algorithm":"ES256"}`),
    Buffer.from(`{"grant":${JSON.stringify({...grant, expires_at: 1.5})},"signature":"AAAA","algorithm":"ES256"}`),
    Buffer.alloc(4097, 0x20),
  ];
  for (const body of cases) assert.equal(lock().verify(body, now()).result, 'bad_payload', body.toString().slice(0, 50));
});

test('verify: time window (30 s skew ahead, 120 s lifetime, expiry never extended)', () => {
  const n = now();
  const check = (grant, at = n) => lock().verify(envelope(grant), at);
  assert.equal(check(claims({issued_at: n + 30, expires_at: n + 75})).result, 'accepted');
  assert.equal(check(claims({issued_at: n + 31, expires_at: n + 76})).result, 'expired');
  assert.equal(check(claims({issued_at: n, expires_at: n + 120})).result, 'accepted');
  assert.equal(check(claims({issued_at: n, expires_at: n + 121})).result, 'expired');
  assert.equal(check(claims({issued_at: n, expires_at: n})).result, 'expired');
  assert.equal(check(claims({issued_at: n - 60, expires_at: n + 60}), n + 60).result, 'expired'); // now >= expires_at
  assert.equal(check(claims({issued_at: n - 60, expires_at: n + 60}), n + 59).result, 'accepted');
  const rejected = check(claims({issued_at: n - 100, expires_at: n - 10}));
  assert.equal(rejected.result, 'expired');
  assert.equal(rejected.details.authenticated, true, 'a signed-but-expired grant is still reported with its ids');
});

test('verify: replay of the last nonce, but not of an older one (the lock remembers one)', () => {
  const verifier = lock();
  const first = claims();
  assert.equal(verifier.verify(envelope(first), now()).result, 'accepted');
  const again = verifier.verify(envelope(claims({nonce: first.nonce})), now());
  assert.equal(again.result, 'replay');
  assert.equal(again.details.authenticated, true);
  assert.equal(verifier.verify(envelope(claims()), now()).result, 'accepted');
  assert.equal(verifier.verify(envelope(claims({nonce: first.nonce})), now()).result, 'accepted');
});

test('verify: presence ids must all be held, and at least two are required', () => {
  assert.equal(lock([SESSION_A]).verify(envelope(claims()), now()).result, 'presence');
  assert.equal(lock().verify(envelope(claims({required_presence_ids: [SESSION_A]})), now()).result, 'presence');
  assert.equal(lock().verify(envelope(claims({required_presence_ids: []})), now()).result, 'presence');
  assert.equal(lock().verify(envelope(claims({required_presence_ids: [SESSION_A, '0badbadbadbadbad']})), now()).result, 'presence');
  assert.equal(lock().verify(envelope(claims({required_presence_ids: [SESSION_A, 'zz']})), now()).result, 'presence');
  assert.equal(lock().verify(envelope(claims({required_presence_ids: [SESSION_A, 7]})), now()).result, 'presence');
  const four = [SESSION_A, SESSION_B, SESSION_A, SESSION_B];
  assert.equal(lock().verify(envelope(claims({required_presence_ids: four})), now()).result, 'presence');
  assert.equal(lock().verify(envelope(claims({required_presence_ids: 'x'})), now()).result, 'presence');
});

test('verify: a rejected grant does not burn the nonce', () => {
  const verifier = lock();
  const grant = claims({required_presence_ids: [SESSION_A, '0badbadbadbadbad']});
  assert.equal(verifier.verify(envelope(grant), now()).result, 'presence');
  assert.equal(verifier.lastNonce, '');
});

test('verify: a grant whose ids cannot be echoed is accepted but reported without ids', () => {
  const grant = claims({grant_id: 'has space "quote"'});
  const outcome = lock().verify(envelope(grant), now());
  assert.equal(outcome.result, 'accepted');
  assert.equal(outcome.details.authenticated, false);
  assert.equal(eventForOutcome(outcome), '{"event_type":"unlock_grant_accepted","reason":"signature_and_claims_valid"}');
});

// --- Events ----------------------------------------------------------------------------------------

test('events: byte-for-byte the firmware snprintf formats', () => {
  const details = {authenticated: true, grant_id: 'g-1', request_id: 'r-1'};
  assert.equal(grantEventPayload('unlock_grant_accepted', 'signature_and_claims_valid', details),
    '{"event_type":"unlock_grant_accepted","reason":"signature_and_claims_valid","grant_id":"g-1","request_id":"r-1"}');
  assert.equal(grantEventPayload('unlock_grant_rejected', 'presence', details),
    '{"event_type":"unlock_grant_rejected","reason":"presence","grant_id":"g-1","request_id":"r-1"}');
  assert.equal(grantEventPayload('unlock_grant_rejected', 'bad_signature', {authenticated: false}),
    '{"event_type":"unlock_grant_rejected","reason":"bad_signature"}');
  const parsed = JSON.parse(eventForOutcome({result: 'expired', details}));
  assert.deepEqual(Object.keys(parsed), ['event_type', 'reason', 'grant_id', 'request_id']);
});

// --- Small helpers -----------------------------------------------------------------------------------

test('base64url decoder matches the firmware quirks', () => {
  assert.deepEqual(firmwareBase64urlDecode('AAEC'), Buffer.from([0, 1, 2]));
  assert.deepEqual(firmwareBase64urlDecode('-_8'), Buffer.from([0xfb, 0xff]));
  assert.equal(firmwareBase64urlDecode('A').length, 0); // length % 4 == 1
  assert.equal(firmwareBase64urlDecode('').length, 0);
  assert.equal(firmwareBase64urlDecode('AA*A').length, 0);
  assert.equal(firmwareBase64urlDecode('A'.repeat(260)).length, 0);
});

test('dotenv, wrangler var, fingerprints and wrong OTPs', () => {
  const env = parseDotEnv('# c\nNEXT_PUBLIC_SUPABASE_URL=https://x.supabase.co\nKEY="abc"\n\n#X=1\n');
  assert.deepEqual(env, {NEXT_PUBLIC_SUPABASE_URL: 'https://x.supabase.co', KEY: 'abc'});
  assert.equal(wranglerVar('{ // c\n "GRANT_SIGNING_KEY_ID": "access-lock-worker-v1" }', 'GRANT_SIGNING_KEY_ID'), 'access-lock-worker-v1');
  assert.match(deviceFingerprint('Person-A@example.com'), /^[0-9a-f]{64}$/);
  assert.equal(deviceFingerprint('Person-A@example.com'), deviceFingerprint('person-a@example.com'));
  assert.notEqual(deviceFingerprint('a@example.com'), deviceFingerprint('b@example.com'));
  for (let i = 0; i < 500; i += 1) assert.notEqual(wrongOtp('123456'), '123456');
  assert.match(wrongOtp('000000'), /^\d{6}$/);
  assert.equal(wrongOtp('123456', (() => { let n = 0; return () => (n++ === 0 ? 0.123456 : 0.5); })()), '500000');
});

console.log(`\n${passed} self-tests passed${process.exitCode ? ', SOME FAILED' : ''}`);

// Cross-check against the Worker's own signing code (needs Node's TypeScript transform).
if (!process.exitCode && !process.argv.includes('--no-crosscheck')) {
  const result = spawnSync(process.execPath,
    ['--experimental-transform-types', '--no-warnings', fileURLToPath(new URL('./rehearsal-crosscheck.mjs', import.meta.url))],
    {stdio: 'inherit'});
  if (result.status !== 0) process.exitCode = 1;
}

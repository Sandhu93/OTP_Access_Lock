/** Proves the rehearsal's simulated lock accepts what the Worker's real signing code produces.
 * Run through rehearsal-selftest.mjs (needs Node's TypeScript transform):
 *
 *   node --experimental-transform-types scripts/rehearsal-crosscheck.mjs
 *
 * Imports src/grants.ts and src/providers.ts, signs with a throw-away key generated here, and
 * feeds the resulting envelope to the same LockVerifier the rehearsal uses. No secret is read. */
import assert from 'node:assert/strict';
import {generateKeyPairSync, randomUUID} from 'node:crypto';
import {LockVerifier} from './rehearsal-lib.mjs';

const {buildEnvelope} = await import('../src/grants.ts');
const {es256Signer, emqxPublisher} = await import('../src/providers.ts');
const {toBase64Url, randomBytes} = await import('../src/encoding.ts');

const TENANT = randomUUID();
const LOCKER = randomUUID();
const KEY_ID = 'access-lock-worker-v1';
const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
const signer = await es256Signer(privateKey.export({type: 'pkcs8', format: 'der'}).toString('base64'), KEY_ID);
const {canonicalClaims} = await import('../src/grants.ts');

const issuedAt = Math.floor(Date.now() / 1000);
const claims = {
  grant_id: randomUUID(),
  request_id: randomUUID(),
  tenant_id: TENANT,
  locker_id: LOCKER,
  required_presence_ids: ['0011223344556677', '8899AABBCCDDEEFF'.toLowerCase()],
  issued_at: issuedAt,
  expires_at: issuedAt + 45,
  key_id: signer.keyId,
  nonce: toBase64Url(randomBytes(24)),
};
const payload = buildEnvelope(claims, await signer.sign(canonicalClaims(claims)));
const lock = new LockVerifier({tenantId: TENANT, lockerId: LOCKER, keyId: KEY_ID, publicKey, sessions: claims.required_presence_ids});
const outcome = lock.verify(Buffer.from(payload), issuedAt);
assert.equal(outcome.result, 'accepted', `Worker envelope rejected by the simulated lock: ${outcome.result}`);
assert.equal(outcome.details.grant_id, claims.grant_id);

// The broker publisher's request shape: topic, QoS 1, not retained, 200 = delivered, 202 = nobody listening.
const calls = [];
for (const [status, expectOk] of [[200, true], [202, false]]) {
  const publisher = emqxPublisher({
    apiUrl: 'https://broker.invalid:8443/api/v5', appId: 'id', appSecret: 'secret',
    fetchImpl: async (url, init) => {
      calls.push({url, init});
      return new Response(null, {status});
    },
  });
  let delivered = true;
  try {
    await publisher.publish(TENANT, LOCKER, claims.grant_id, payload);
  } catch (error) {
    delivered = false;
    assert.equal(error.reason, 'no_subscriber');
  }
  assert.equal(delivered, expectOk);
}
const body = JSON.parse(calls[0].init.body);
assert.equal(body.topic, `locks/${TENANT}/${LOCKER}/commands`);
assert.equal(body.qos, 1);
assert.equal(body.retain, false);
assert.equal(body.payload, payload);
assert.ok(calls[0].url.endsWith('/publish'));

console.log('  ok  Worker-signed envelope (src/grants.ts + src/providers.ts) verifies in the simulated lock');
console.log('  ok  Worker EMQX publish request shape (topic, QoS 1, retain false, 200 vs 202)');

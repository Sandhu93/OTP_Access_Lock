/** The envelope the Worker publishes must verify the way the lock verifies it: a raw 64-byte
 * r||s ES256 signature over the exact compact JSON bytes of the `grant` object, which the lock
 * obtains by re-serializing the parsed object (cJSON_PrintUnformatted). */
import {createPublicKey, createVerify, randomUUID} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import {fromBase64} from '../src/encoding.ts';
import {buildEnvelope, canonicalClaims, type GrantClaims} from '../src/grants.ts';
import {es256Signer} from '../src/providers.ts';
// @ts-ignore -- a plain Node script without type declarations
import {generateKeys, KEY_ID} from '../scripts/setup-grant-key.mjs';

function claims(): GrantClaims {
  const issuedAt = 1_796_000_000;
  return {
    grant_id: randomUUID(),
    request_id: randomUUID(),
    tenant_id: randomUUID(),
    locker_id: randomUUID(),
    required_presence_ids: ['0123456789abcdef', 'fedcba9876543210'],
    issued_at: issuedAt,
    expires_at: issuedAt + 45,
    key_id: KEY_ID,
    nonce: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYX',
  };
}

describe('signed grant envelope', () => {
  it('verifies with Node crypto as raw r||s over the exact grant bytes', async () => {
    const keys = await generateKeys();
    const signer = await es256Signer(keys.privateKeyBase64, KEY_ID);
    const value = claims();
    const envelope = buildEnvelope(value, await signer.sign(canonicalClaims(value)));

    const parsed = JSON.parse(envelope) as {grant: GrantClaims; signature: string; algorithm: string};
    expect(parsed.algorithm).toBe('ES256');
    const signature = Buffer.from(fromBase64(parsed.signature));
    expect(signature).toHaveLength(64);

    // What the lock re-serializes from the parsed object, and the bytes as they sit in the envelope.
    const reserialized = Buffer.from(JSON.stringify(parsed.grant));
    const start = envelope.indexOf('{"grant":') + '{"grant":'.length;
    const inEnvelope = Buffer.from(envelope.slice(start, envelope.lastIndexOf(',"signature"')));
    expect(inEnvelope.equals(reserialized)).toBe(true);
    expect(Buffer.from(canonicalClaims(value)).equals(reserialized)).toBe(true);

    const publicKey = createPublicKey(keys.publicPem);
    const verify = (message: Buffer, tampered = signature) =>
      createVerify('SHA256').update(message).verify({key: publicKey, dsaEncoding: 'ieee-p1363'}, tampered);
    expect(verify(reserialized)).toBe(true);
    expect(verify(Buffer.from(JSON.stringify({...parsed.grant, expires_at: value.expires_at + 1})))).toBe(false);
    const flipped = Buffer.from(signature);
    flipped[0] = flipped[0]! ^ 1;
    expect(verify(reserialized, flipped)).toBe(false);
  });

  it('keeps claim order, integer timestamps and ASCII only', () => {
    const text = new TextDecoder().decode(canonicalClaims(claims()));
    expect(Object.keys(JSON.parse(text))).toEqual([
      'grant_id', 'request_id', 'tenant_id', 'locker_id', 'required_presence_ids',
      'issued_at', 'expires_at', 'key_id', 'nonce',
    ]);
    expect(text).toMatch(/"issued_at":1796000000,"expires_at":1796000045,/);
    expect(() => canonicalClaims({...claims(), nonce: 'café'})).toThrow();
  });
});

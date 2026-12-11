import {describe, expect, it} from 'vitest';
import {loadConfig} from '../src/env.ts';
import {toBase64} from '../src/encoding.ts';
import {buildEnvelope, canonicalClaims, type GrantClaims} from '../src/grants.ts';
import {OtpCrypto} from '../src/otp.ts';
import {Router} from '../src/router.ts';
import {signToken, verifyToken} from './helpers.ts';
import {generateKeyPair} from 'jose';
import {randomUUID} from 'node:crypto';

const key = () => toBase64(crypto.getRandomValues(new Uint8Array(32)));

describe('OTP crypto', () => {
  it('generates six-digit codes', async () => {
    const otp = await OtpCrypto.create(key(), key());
    for (let i = 0; i < 200; i += 1) expect(otp.generate()).toMatch(/^\d{6}$/);
  });

  it('hashes with salt and pepper and compares in constant time', async () => {
    const otp = await OtpCrypto.create(key(), key());
    const salt = otp.newSalt();
    const hash = await otp.hash('123456', salt);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await otp.matches('123456', salt, hash)).toBe(true);
    expect(await otp.matches('123457', salt, hash)).toBe(false);
    expect(await otp.hash('123456', otp.newSalt())).not.toBe(hash);
    const otherPepper = await OtpCrypto.create(key(), key());
    expect(await otherPepper.hash('123456', salt)).not.toBe(hash);
  });

  it('binds the envelope to its challenge', async () => {
    const otp = await OtpCrypto.create(key(), key());
    const challenge = randomUUID();
    const sealed = await otp.seal('654321', challenge);
    expect(sealed).not.toContain('654321');
    expect(sealed.length).toBeLessThanOrEqual(512);
    expect(await otp.open(sealed, challenge)).toBe('654321');
    await expect(otp.open(sealed, randomUUID())).rejects.toThrow();
  });

  it('rejects missing or short keys', async () => {
    await expect(OtpCrypto.create(undefined, key())).rejects.toThrow();
    await expect(OtpCrypto.create(toBase64(new Uint8Array(16)), key())).rejects.toThrow();
    await expect(OtpCrypto.create(key(), toBase64(new Uint8Array(16)))).rejects.toThrow();
  });
});

describe('grant encoding', () => {
  const claims: GrantClaims = {
    nonce: 'n0nce-value_ABCDEFGHIJKLMNOPQRSTUV',
    key_id: 'worker-v1',
    expires_at: 1710000045,
    issued_at: 1710000000,
    required_presence_ids: ['0011223344556677', '8899aabbccddeeff'],
    locker_id: 'acba64a7-bbd9-46a8-afe2-0fe155d70ad3',
    tenant_id: '28d603d7-2164-4ab3-adb6-0d53334e98e6',
    request_id: '11111111-2222-4333-8444-555555555555',
    grant_id: '66666666-7777-4888-9999-000000000000',
  };

  it('matches the byte format the Django signer produced', () => {
    // json.dumps(claims, separators=(",", ":"), ensure_ascii=True) with keys in this order.
    const expected = '{"grant_id":"66666666-7777-4888-9999-000000000000","request_id":"11111111-2222-4333-8444-555555555555",'
      + '"tenant_id":"28d603d7-2164-4ab3-adb6-0d53334e98e6","locker_id":"acba64a7-bbd9-46a8-afe2-0fe155d70ad3",'
      + '"required_presence_ids":["0011223344556677","8899aabbccddeeff"],"issued_at":1710000000,"expires_at":1710000045,'
      + '"key_id":"worker-v1","nonce":"n0nce-value_ABCDEFGHIJKLMNOPQRSTUV"}';
    expect(new TextDecoder().decode(canonicalClaims(claims))).toBe(expected);
  });

  it('embeds the same bytes in the envelope', () => {
    const envelope = buildEnvelope(claims, new Uint8Array(64).fill(255));
    const parsed = JSON.parse(envelope);
    expect(parsed.algorithm).toBe('ES256');
    expect(parsed.signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(JSON.stringify(parsed.grant)).toBe(new TextDecoder().decode(canonicalClaims(claims)));
  });

  it('refuses non-ASCII claims', () => {
    expect(() => canonicalClaims({...claims, key_id: 'clé'})).toThrow();
  });
});

describe('config', () => {
  it('clamps grant and OTP lifetimes to the firmware and database limits', () => {
    const config = loadConfig({SUPABASE_URL: 'https://x.supabase.co', GRANT_TTL_SECONDS: '600', OTP_TTL_SECONDS: '5'});
    expect(config.grantTtlSeconds).toBe(120);
    expect(config.otpTtlSeconds).toBe(30);
    expect(config.autoApproveDevices).toBe(false);
  });

  it('requires the Supabase project URL', () => {
    expect(() => loadConfig({SUPABASE_URL: ''})).toThrow();
    expect(() => loadConfig({SUPABASE_URL: 'https://x.supabase.co/rest/v1'})).toThrow();
  });
});

describe('router', () => {
  it('matches parameters and ignores trailing slashes', () => {
    const router = new Router().on('POST', '/api/v1/admin/unlock-requests/:id/approve', async () => new Response());
    const match = router.match('POST', '/api/v1/admin/unlock-requests/abc/approve/');
    expect(match && match !== 405 ? match.params : null).toEqual({id: 'abc'});
    expect(router.match('GET', '/api/v1/admin/unlock-requests/abc/approve')).toBe(405);
    expect(router.match('POST', '/api/v1/admin/unlock-requests/abc')).toBeNull();
  });
});

describe('token verification', () => {
  const user = randomUUID();

  it('accepts a valid Supabase access token', async () => {
    const principal = await verifyToken(await signToken(user, {email: 'p@example.com', aal: 'aal2'}));
    expect(principal).toMatchObject({userId: user, email: 'p@example.com', aal: 'aal2'});
  });

  it('rejects expired, wrong-audience, anonymous-role and foreign-key tokens', async () => {
    await expect(verifyToken(await signToken(user, {expiresIn: '-1m'}))).rejects.toMatchObject({status: 401, errorCode: 'session_expired'});
    await expect(verifyToken(await signToken(user, {audience: 'other'}))).rejects.toMatchObject({status: 401});
    await expect(verifyToken(await signToken(user, {role: 'anon'}))).rejects.toMatchObject({status: 401});
    const foreign = await generateKeyPair('ES256');
    await expect(verifyToken(await signToken(user, {key: foreign.privateKey}))).rejects.toMatchObject({status: 401});
    await expect(verifyToken('not-a-token')).rejects.toMatchObject({status: 401});
  });
});

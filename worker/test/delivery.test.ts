/** Real signer and publisher, the lock-result endpoint, and the key setup script. */
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {canonicalClaims, GrantDeliveryFailed, type GrantClaims} from '../src/grants.ts';
import {fromBase64, toBase64, utf8} from '../src/encoding.ts';
import {handleRequest} from '../src/app.ts';
import {emqxPublisher, es256Signer, grantProviders} from '../src/providers.ts';
// @ts-ignore -- a plain Node script without type declarations
import {buildProbe, generateKeys, headerString, KEY_ID, setDevVar, updateDeviceHeader} from '../scripts/setup-grant-key.mjs';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {approvedWithOtp, createWorld, LOCKER_ID, SUPABASE_URL, TENANT_ID, type World} from './helpers.ts';

const SECRET = 'lock-event-secret-0123456789-abcdefghij';
const ECDSA = {name: 'ECDSA', hash: 'SHA-256'} as const;

async function verifies(publicPoint: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  const key = await crypto.subtle.importKey('raw', publicPoint, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['verify']);
  return crypto.subtle.verify(ECDSA, key, signature, message);
}

describe('grant signer', () => {
  it('signs with the stored PKCS#8 key as raw r||s', async () => {
    const keys = await generateKeys();
    const signer = await es256Signer(keys.privateKeyBase64, KEY_ID);
    const signature = await signer.sign(utf8('claims'));
    expect(signature).toHaveLength(64);
    expect(await verifies(keys.publicPoint, utf8('claims'), signature)).toBe(true);
  });

  it('is not built from partial or broken settings', async () => {
    const keys = await generateKeys();
    const complete = {
      SUPABASE_URL, GRANT_SIGNING_PRIVATE_KEY: keys.privateKeyBase64, GRANT_SIGNING_KEY_ID: KEY_ID,
      EMQX_API_URL: 'https://broker.test:8443/api/v5', EMQX_APP_ID: 'id', EMQX_APP_SECRET: 'secret',
    };
    expect((await grantProviders(complete)).signer?.keyId).toBe(KEY_ID);
    for (const broken of [
      {...complete, EMQX_APP_SECRET: ''},
      {...complete, GRANT_SIGNING_PRIVATE_KEY: toBase64(utf8('not a key'))},
      {...complete, EMQX_API_URL: 'http://broker.test/api/v5'},
    ]) {
      expect(await grantProviders(broken)).toEqual({signer: null, publisher: null});
    }
  });
});

describe('EMQX publisher', () => {
  const sent: {url: string; init: RequestInit}[] = [];
  const publisher = (status: number | Error) => emqxPublisher({
    apiUrl: 'https://broker.test:8443/api/v5/', appId: 'app', appSecret: 'shh',
    async fetchImpl(url, init) {
      sent.push({url, init});
      if (status instanceof Error) throw status;
      return new Response('{}', {status});
    },
  });
  beforeEach(() => {
    sent.length = 0;
  });

  it('publishes to the lock command topic with QoS 1 and no retain', async () => {
    await publisher(200).publish(TENANT_ID, LOCKER_ID, 'grant', '{"grant":{}}');
    expect(sent[0]!.url).toBe('https://broker.test:8443/api/v5/publish');
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual(
      {topic: `locks/${TENANT_ID}/${LOCKER_ID}/commands`, payload: '{"grant":{}}', qos: 1, retain: false});
    expect((sent[0]!.init.headers as Record<string, string>).Authorization).toBe(`Basic ${toBase64(utf8('app:shh'))}`);
    expect(sent[0]!.init.redirect).toBe('manual');
  });

  it.each([
    [202, 'no_subscriber'], [401, 'broker_auth'], [403, 'broker_auth'], [201, 'broker_http_201'],
    [302, 'broker_http_302'], [500, 'broker_http_500'], [new Error('offline'), 'broker_unreachable'],
  ])('does not treat %s as delivered', async (status, reason) => {
    const failure = await publisher(status).publish(TENANT_ID, LOCKER_ID, 'grant', '{}').catch(error => error);
    expect(failure).toBeInstanceOf(GrantDeliveryFailed);
    expect(failure.reason).toBe(reason);
  });

  it('refuses a topic that is not built from UUIDs', async () => {
    await expect(publisher(200).publish('+', LOCKER_ID, 'grant', '{}')).rejects.toBeInstanceOf(GrantDeliveryFailed);
    expect(sent).toEqual([]);
  });
});

describe('lock events endpoint', () => {
  let world: World;
  beforeEach(async () => {
    world = await createWorld({LOCK_EVENT_SECRET: SECRET});
  });
  afterEach(async () => {
    await world.close();
  });

  async function post(body: unknown, authorization: string | null = `Bearer ${SECRET}`) {
    const headers: Record<string, string> = {'Content-Type': 'application/json'};
    if (authorization !== null) headers.Authorization = authorization;
    const response = await handleRequest(new Request('https://api.test/api/v1/broker/lock-events', {
      method: 'POST', headers, body: JSON.stringify(body),
    }), world.deps);
    return {status: response.status, body: await response.json() as any};
  }

  async function issuedGrant() {
    const {as, requestId, challengeId, otp} = await approvedWithOtp(world);
    const verified = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(verified.body.request.status).toBe('token_issued');
    return {requestId, grantId: world.publisher.published[0]!.grantId};
  }

  const event = (grantId: string, type = 'unlock_grant_accepted', reason = 'signature_and_claims_valid') => ({
    topic: `locks/${TENANT_ID}/${LOCKER_ID}/events`,
    payload: JSON.stringify({event_type: type, reason, grant_id: grantId}),
  });
  const status = async (requestId: string) =>
    (await world.owner`select status from access_lock.unlock_requests where id = ${requestId}`)[0]!.status;

  it('marks the request actuated only for an authenticated report', async () => {
    const {requestId, grantId} = await issuedGrant();
    for (const authorization of [null, 'Bearer wrong', `Bearer ${SECRET}x`, SECRET]) {
      expect((await post(event(grantId), authorization)).status).toBe(401);
    }
    expect(await status(requestId)).toBe('token_issued');
    expect((await post(event(grantId))).body).toEqual({recorded: true});
    expect(await status(requestId)).toBe('actuated');
  });

  it('accepts an inlined payload object and aborts on a rejection', async () => {
    const {requestId, grantId} = await issuedGrant();
    const rejected = event(grantId, 'unlock_grant_rejected', 'presence');
    expect((await post({...rejected, payload: JSON.parse(rejected.payload)})).body).toEqual({recorded: true});
    expect(await status(requestId)).toBe('aborted');
  });

  it('ignores other lockers, unmatched events and other payloads', async () => {
    const {requestId, grantId} = await issuedGrant();
    const elsewhere = {...event(grantId), topic: `locks/${TENANT_ID}/${crypto.randomUUID()}/events`};
    expect((await post(elsewhere)).body).toEqual({recorded: false});
    const unsigned = {topic: event(grantId).topic, payload: '{"event_type":"unlock_grant_rejected","reason":"bad_signature"}'};
    expect((await post(unsigned)).body).toEqual({recorded: false});
    expect((await post({topic: event(grantId).topic, payload: 'not json'})).body).toEqual({recorded: false});
    expect((await post({...event(grantId), topic: `locks/${TENANT_ID}/${LOCKER_ID}/telemetry`})).status).toBe(400);
    expect(await status(requestId)).toBe('token_issued');
  });

  it('records a rejection that arrives before the publish is recorded', async () => {
    const {as, requestId, challengeId, otp} = await approvedWithOtp(world);
    const publish = world.publisher.publish.bind(world.publisher);
    world.publisher.publish = async (tenantId, lockerId, grantId, payload) => {
      await publish(tenantId, lockerId, grantId, payload);
      await post(event(grantId, 'unlock_grant_rejected', 'expired'));
    };
    const verified = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(verified.body.request.status).toBe('aborted');
    expect(await status(requestId)).toBe('aborted');
  });

  it('audits an actuation reported after the request was closed', async () => {
    const {requestId, grantId} = await issuedGrant();
    await post(event(grantId, 'unlock_grant_rejected', 'expired'));
    await post(event(grantId));
    expect(await status(requestId)).toBe('aborted');
    const entries = await world.owner`select event_type from access_lock.audit_log_entries where event_type = 'unlock_grant.actuated_after_close'`;
    expect(entries).toHaveLength(1);
  });

  it('is closed when no secret is configured', async () => {
    const closed = await createWorld({LOCK_EVENT_SECRET: 'short'});
    try {
      const response = await handleRequest(new Request('https://api.test/api/v1/broker/lock-events', {
        method: 'POST', headers: {Authorization: 'Bearer short'}, body: '{}',
      }), closed.deps);
      expect(response.status).toBe(503);
    } finally {
      await closed.close();
    }
  });
});

describe('key setup script', () => {
  const header = [
    '#define DEMO_WIFI_SSID "keep-me"',
    '#define DEMO_TENANT_ID "28d603d7-2164-4ab3-adb6-0d53334e98e6"',
    '#define DEMO_SIGNING_KEY_ID "old"',
    'static const uint8_t DEMO_SIGNING_PUBLIC_KEY[] = { 0x04,0x00 };',
    '#define DEMO_SIGNING_PUBLIC_KEY_LEN 65U',
    '#define DEMO_SIGNING_PUBLIC_KEY_PEM "-----BEGIN PUBLIC KEY-----\\n"\\',
    '"OLD\\n"\\',
    '"-----END PUBLIC KEY-----\\n"',
    '#endif',
    '',
  ];

  it.each(['\n', '\r\n'])('replaces only the signing lines (line ending %j)', async eol => {
    const keys = await generateKeys();
    const updated = updateDeviceHeader(header.join(eol), {keyId: KEY_ID, publicPoint: keys.publicPoint, publicPem: keys.publicPem});
    const lines = updated.split(eol);
    expect(lines.slice(0, 2)).toEqual(header.slice(0, 2));
    expect(lines.slice(-2)).toEqual(['#endif', '']);
    expect(headerString(updated, 'DEMO_SIGNING_KEY_ID')).toBe(KEY_ID);
    expect(updated).not.toContain('OLD');
    const bytes = /DEMO_SIGNING_PUBLIC_KEY\[\] = \{ ([^}]*) \}/.exec(updated)![1]!.split(',').map(Number);
    expect(bytes).toEqual(Array.from(keys.publicPoint));
    // Applying it again gives the same file.
    expect(updateDeviceHeader(updated, {keyId: KEY_ID, publicPoint: keys.publicPoint, publicPem: keys.publicPem})).toBe(updated);
  });

  it('refuses a header without the signing lines', async () => {
    const keys = await generateKeys();
    expect(() => updateDeviceHeader('#define OTHER 1\n', {keyId: KEY_ID, publicPoint: keys.publicPoint, publicPem: keys.publicPem})).toThrow();
  });

  it('builds a probe in the Worker\'s canonical form, naming no real session', async () => {
    const keys = await generateKeys();
    const envelope = JSON.parse(await buildProbe(keys.signingKey, {tenantId: TENANT_ID, lockerId: LOCKER_ID, keyId: KEY_ID}));
    const claims = envelope.grant as GrantClaims;
    expect(new TextDecoder().decode(canonicalClaims(claims))).toBe(JSON.stringify(claims));
    expect(claims.required_presence_ids).toHaveLength(2);
    for (const id of claims.required_presence_ids) expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(await verifies(keys.publicPoint, canonicalClaims(claims), fromBase64(envelope.signature))).toBe(true);
  });

  it('sets one .dev.vars line and keeps the others', () => {
    expect(setDevVar('A=1\nGRANT_SIGNING_PRIVATE_KEY=old\nB=2\n', 'GRANT_SIGNING_PRIVATE_KEY', 'new')).toBe('A=1\nGRANT_SIGNING_PRIVATE_KEY=new\nB=2\n');
    expect(setDevVar('A=1', 'GRANT_SIGNING_PRIVATE_KEY', 'x=y')).toBe('A=1\nGRANT_SIGNING_PRIVATE_KEY=x=y\n');
    expect(setDevVar('', 'GRANT_SIGNING_PRIVATE_KEY', 'x')).toBe('GRANT_SIGNING_PRIVATE_KEY=x\n');
  });

  it('uses the key ID the Worker is configured with', () => {
    const wrangler = readFileSync(fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href), 'utf8');
    expect(wrangler).toContain(`"GRANT_SIGNING_KEY_ID": "${KEY_ID}"`);
  });
});

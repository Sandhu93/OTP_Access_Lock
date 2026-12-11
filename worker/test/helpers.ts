/** Test harness: a fresh database per test, real Supabase-style tokens, and fake grant providers. */
import {randomUUID} from 'node:crypto';
import {createLocalJWKSet, exportJWK, generateKeyPair, SignJWT} from 'jose';
import postgres from 'postgres';
import {inject} from 'vitest';
import {handleRequest} from '../src/app.ts';
import {tokenVerifier} from '../src/auth.ts';
import {connect, type Sql} from '../src/db.ts';
import type {Deps} from '../src/deps.ts';
import {toBase64} from '../src/encoding.ts';
import {loadConfig, type Env} from '../src/env.ts';
import {GrantDeliveryFailed, type GrantPublisher, type GrantSigner} from '../src/grants.ts';
import {OtpCrypto} from '../src/otp.ts';

export const TENANT_ID = '28d603d7-2164-4ab3-adb6-0d53334e98e6';
export const LOCKER_ID = 'acba64a7-bbd9-46a8-afe2-0fe155d70ad3';
export const PERSON_A = '0b8f3c1e-7a2d-4e6b-9c1a-00000000a001';
export const PERSON_B = '0b8f3c1e-7a2d-4e6b-9c1a-00000000b001';
export const BLE_A = '00112233445566aa';
export const BLE_B = '8899aabbccddeeff';
export const SUPABASE_URL = 'https://test-project.supabase.co';
export const DASHBOARD_ORIGIN = 'http://localhost:3000';

// --- Tokens --------------------------------------------------------------------------------

const issuer = `${SUPABASE_URL}/auth/v1`;
const keys = await generateKeyPair('ES256', {extractable: true});
const publicJwk = {...(await exportJWK(keys.publicKey)), kid: 'test-key', alg: 'ES256'};
export const verifyToken = tokenVerifier(createLocalJWKSet({keys: [publicJwk]}), issuer);

export async function signToken(userId: string, options: {
  expiresIn?: string; audience?: string; role?: string; aal?: string; email?: string; key?: CryptoKey;
} = {}): Promise<string> {
  const key = options.key ?? keys.privateKey;
  return new SignJWT({role: options.role ?? 'authenticated', email: options.email ?? `${userId.slice(0, 8)}@example.com`, aal: options.aal ?? 'aal1'})
    .setProtectedHeader({alg: 'ES256', kid: 'test-key'})
    .setIssuer(issuer)
    .setAudience(options.audience ?? 'authenticated')
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? '10m')
    .sign(key);
}

// --- Grant providers -----------------------------------------------------------------------

/** A real ES256 signer (WebCrypto returns raw r||s), so tests can verify what the lock verifies. */
export async function testSigner(): Promise<GrantSigner & {publicKey: CryptoKey}> {
  const pair = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign', 'verify']) as CryptoKeyPair;
  return {
    keyId: 'test-signing-key',
    publicKey: pair.publicKey,
    async sign(message) {
      return new Uint8Array(await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, pair.privateKey, message));
    },
  };
}

export class FakePublisher implements GrantPublisher {
  readonly published: {tenantId: string; lockerId: string; grantId: string; payload: string}[] = [];
  attempts = 0;
  failWith: string | null = null;

  async publish(tenantId: string, lockerId: string, grantId: string, payload: string): Promise<void> {
    this.attempts += 1;
    if (this.failWith) throw new GrantDeliveryFailed(this.failWith, `simulated: ${this.failWith}`);
    this.published.push({tenantId, lockerId, grantId, payload});
  }
}

// --- Database and app ----------------------------------------------------------------------

export interface World {
  deps: Deps;
  /** The table owner, for arranging state the API cannot (and for inspection). */
  owner: Sql;
  publisher: FakePublisher;
  signer: GrantSigner & {publicKey: CryptoKey};
  authA: string;
  authB: string;
  authAdmin: string;
  deviceA: string;
  deviceB: string;
  close(): Promise<void>;
}

let counter = 0;

export async function createWorld(envOverrides: Partial<Env> = {}): Promise<World> {
  const db = inject('testDb');
  const name = `access_lock_t${process.pid}_${counter++}_${Date.now()}`;
  const admin = postgres(db.admin_url, {max: 1, onnotice: () => {}});
  await admin.unsafe(`create database "${name}" template "${db.template}"`);
  await admin.end();

  const ownerUrl = new URL(db.admin_url);
  ownerUrl.pathname = `/${name}`;
  const apiUrl = new URL(ownerUrl);
  apiUrl.username = 'access_lock_api';
  apiUrl.password = db.api_password;
  const owner = postgres(ownerUrl.toString(), {max: 2, onnotice: () => {}});

  const authA = randomUUID();
  const authB = randomUUID();
  const authAdmin = randomUUID();
  const deviceA = randomUUID();
  const deviceB = randomUUID();
  await owner`insert into auth.users (id, email) values (${authA}, 'a@example.com'), (${authB}, 'b@example.com'), (${authAdmin}, 'admin@example.com')`;
  await owner`update access_lock.enrolled_users set auth_user_id = ${authA} where id = ${PERSON_A}`;
  await owner`update access_lock.enrolled_users set auth_user_id = ${authB} where id = ${PERSON_B}`;
  await owner`insert into access_lock.tenant_memberships (tenant_id, auth_user_id, role) values (${TENANT_ID}, ${authAdmin}, 'owner')`;
  await owner`
    insert into access_lock.devices (id, tenant_id, user_id, platform, public_key_fingerprint, status)
    values (${deviceA}, ${TENANT_ID}, ${PERSON_A}, 'android', ${'a'.repeat(64)}, 'active'),
           (${deviceB}, ${TENANT_ID}, ${PERSON_B}, 'android', ${'b'.repeat(64)}, 'active')`;

  const sql = connect(apiUrl.toString());
  const signer = await testSigner();
  const publisher = new FakePublisher();
  const config = loadConfig({SUPABASE_URL, ALLOWED_ORIGINS: DASHBOARD_ORIGIN, ...envOverrides});
  const otp = await OtpCrypto.create(toBase64(crypto.getRandomValues(new Uint8Array(32))), toBase64(crypto.getRandomValues(new Uint8Array(32))));
  const deps: Deps = {sql, config, otp, verifyToken, signer, publisher};
  return {
    deps, owner, publisher, signer, authA, authB, authAdmin, deviceA, deviceB,
    async close() {
      await sql.end({timeout: 5});
      await owner.end({timeout: 5});
      const cleanup = postgres(db.admin_url, {max: 1, onnotice: () => {}});
      await cleanup.unsafe(`drop database if exists "${name}" with (force)`);
      await cleanup.end();
    },
  };
}

export interface CallOptions {
  token?: string;
  deviceId?: string;
  tenantId?: string;
  body?: unknown;
  origin?: string;
}

export interface CallResult {
  status: number;
  body: any;
  headers: Headers;
}

export async function call(deps: Deps, method: string, path: string, options: CallOptions = {}): Promise<CallResult> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.deviceId) headers['X-Device-ID'] = options.deviceId;
  if (options.tenantId) headers['X-Tenant-ID'] = options.tenantId;
  if (options.origin) headers.Origin = options.origin;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await handleRequest(new Request(`https://api.test${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  }), deps);
  const text = await response.text();
  return {status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers};
}

/** Convenience callers for the three people in the demo tenant. */
export async function actors(world: World) {
  const [tokenA, tokenB, tokenAdmin] = await Promise.all([signToken(world.authA), signToken(world.authB), signToken(world.authAdmin)]);
  return {
    a: (method: string, path: string, body?: unknown) => call(world.deps, method, path, {token: tokenA, deviceId: world.deviceA, body}),
    b: (method: string, path: string, body?: unknown) => call(world.deps, method, path, {token: tokenB, deviceId: world.deviceB, body}),
    admin: (method: string, path: string, body?: unknown) => call(world.deps, method, path, {token: tokenAdmin, body}),
  };
}

/** Runs the flow up to an approved request with both people present and B holding the OTP. */
export async function approvedWithOtp(world: World) {
  const as = await actors(world);
  const created = await as.a('POST', '/api/v1/mobile/unlock-requests', {locker_id: LOCKER_ID, reason: 'Cash audit', ble_session_id: BLE_A});
  if (created.status !== 201) throw new Error(`create failed: ${JSON.stringify(created.body)}`);
  const requestId = created.body.id as string;
  const approved = await as.admin('POST', `/api/v1/admin/unlock-requests/${requestId}/approve/`, {reason: 'Scheduled audit'});
  if (approved.status !== 200) throw new Error(`approve failed: ${JSON.stringify(approved.body)}`);
  const joined = await as.b('POST', '/api/v1/mobile/presence-sessions', {request_id: requestId, locker_id: LOCKER_ID, ble_session_id: BLE_B});
  if (joined.status !== 201) throw new Error(`join failed: ${JSON.stringify(joined.body)}`);
  const challengeId = approved.body.otp_challenge_id as string;
  const challenge = await as.b('GET', `/api/v1/mobile/otp-challenges/${challengeId}`);
  if (challenge.status !== 200) throw new Error(`challenge failed: ${JSON.stringify(challenge.body)}`);
  return {as, requestId, challengeId, otp: challenge.body.otp as string, presenceA: created.body.presence_session_id as string, presenceB: joined.body.session_id as string};
}

export function wrongCode(otp: string): string {
  return otp === '000000' ? '111111' : '000000';
}

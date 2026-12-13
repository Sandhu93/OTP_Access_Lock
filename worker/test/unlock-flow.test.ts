/** End-to-end unlock flow through the Worker's request handler against a real database. */
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {fromBase64} from '../src/encoding.ts';
import {recordLockGrantResult} from '../src/services.ts';
import {
  actors, approvedWithOtp, BLE_A, BLE_B, call, createWorld, LOCKER_ID, PERSON_A, PERSON_B, signToken, TENANT_ID, wrongCode,
  type World,
} from './helpers.ts';

let world: World;
beforeEach(async () => {
  world = await createWorld();
});
afterEach(async () => {
  await world.close();
});

async function requestStatus(requestId: string): Promise<string> {
  const [row] = await world.owner`select status from access_lock.unlock_requests where id = ${requestId}`;
  return row!.status as string;
}

describe('happy path', () => {
  it('approves, delivers the OTP only to Person B, and publishes a grant the lock can verify', async () => {
    const {as, requestId, challengeId, otp} = await approvedWithOtp(world);
    expect(otp).toMatch(/^\d{6}$/);

    // The dashboard never sees the OTP.
    const adminView = await as.admin('GET', `/api/v1/admin/unlock-requests/${requestId}/`);
    expect(JSON.stringify(adminView.body)).not.toContain(otp);
    expect(adminView.body.otp_delivery_status).toBe('delivered');

    const verified = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(verified.status).toBe(200);
    expect(verified.body.verified).toBe(true);
    expect(verified.body.request.status).toBe('token_issued');

    // The published envelope is exactly what the firmware verifies.
    expect(world.publisher.published).toHaveLength(1);
    const {payload, tenantId, lockerId, grantId} = world.publisher.published[0]!;
    expect([tenantId, lockerId]).toEqual([TENANT_ID, LOCKER_ID]);
    const envelope = JSON.parse(payload);
    expect(envelope.grant).toMatchObject({
      grant_id: grantId, request_id: requestId, tenant_id: TENANT_ID, locker_id: LOCKER_ID,
      required_presence_ids: [BLE_A, BLE_B], key_id: 'test-signing-key',
    });
    expect(envelope.grant.expires_at - envelope.grant.issued_at).toBe(45);
    const signedBytes = new TextEncoder().encode(JSON.stringify(envelope.grant));
    const valid = await crypto.subtle.verify({name: 'ECDSA', hash: 'SHA-256'}, world.signer.publicKey, fromBase64(envelope.signature), signedBytes);
    expect(valid).toBe(true);

    // "Unlocked" only after the lock confirms.
    expect(await recordLockGrantResult(world.deps.sql, TENANT_ID, LOCKER_ID, grantId, true, 'signature_and_claims_valid')).toBe('actuated');
    const final = await as.a('GET', `/api/v1/mobile/unlock-requests/${requestId}`);
    expect(final.body.status).toBe('actuated');
    expect(final.body.grant_id).toBe(grantId);

    // The audit chain is intact and holds no OTP.
    const [chain] = await world.owner`select access_lock.first_broken_audit_seq(${TENANT_ID}) as broken`;
    expect(chain!.broken).toBeNull();
    const entries = await world.owner`select event_type, details::text as details from access_lock.audit_log_entries order by seq`;
    expect(entries.map(entry => entry.event_type)).toEqual([
      'unlock_request.created', 'unlock_request.approved', 'otp.retrieved', 'otp.verified', 'unlock_grant.published', 'unlock_grant.actuated',
    ]);
    expect(entries.some(entry => String(entry.details).includes(otp))).toBe(false);
  });

  it('reports presence for both participants', async () => {
    const {as, requestId} = await approvedWithOtp(world);
    const view = await as.a('GET', `/api/v1/mobile/unlock-requests/${requestId}`);
    expect(view.body.presence).toEqual({requester_connected: true, second_party_connected: true});
  });

  it('lists the approved request in Person B\'s picker only', async () => {
    const {as, requestId} = await approvedWithOtp(world);
    const forB = await as.b('GET', '/api/v1/mobile/unlock-requests');
    expect(forB.body.map((request: {id: string}) => request.id)).toEqual([requestId]);
    const forA = await as.a('GET', '/api/v1/mobile/unlock-requests');
    expect(forA.body).toEqual([]);
  });
});

describe('one initiator at a time', () => {
  it('rejects a second request on the same locker until the first is finished', async () => {
    const as = await actors(world);
    const first = await as.a('POST', '/api/v1/mobile/unlock-requests', {locker_id: LOCKER_ID, reason: 'First', ble_session_id: BLE_A});
    expect(first.status).toBe(201);
    const second = await as.b('POST', '/api/v1/mobile/unlock-requests', {locker_id: LOCKER_ID, reason: 'Second', ble_session_id: BLE_B});
    expect(second.status).toBe(409);
    expect(second.body.error_code).toBe('locker_busy');

    // Once the first request's window closes, the other person may initiate.
    await world.owner`update access_lock.unlock_requests set expires_at = requested_at + interval '1 millisecond' where id = ${first.body.id}`;
    const retry = await as.b('POST', '/api/v1/mobile/unlock-requests', {locker_id: LOCKER_ID, reason: 'Second', ble_session_id: BLE_B});
    expect(retry.status).toBe(201);
    expect(retry.body.requester).toBe(PERSON_B);
    expect(retry.body.second_party).toBe(PERSON_A);
    expect(await requestStatus(first.body.id)).toBe('expired');
  });

  it('lets an admin cancel an approved request so an abandoned one does not hold the locker', async () => {
    const {as, requestId, challengeId, otp} = await approvedWithOtp(world);
    const cancelled = await as.admin('POST', `/api/v1/admin/unlock-requests/${requestId}/reject/`, {reason: 'Demo reset'});
    expect(cancelled.body.status).toBe('aborted');
    expect(await requestStatus(requestId)).toBe('aborted');
    // The code no longer works and no grant is ever issued.
    const verified = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(verified.status).toBe(409);
    expect(world.publisher.published).toEqual([]);
    // Ending it again is refused, and the locker is free for a new request.
    expect((await as.admin('POST', `/api/v1/admin/unlock-requests/${requestId}/reject/`, {reason: 'Again'})).status).toBe(409);
    const next = await as.b('POST', '/api/v1/mobile/unlock-requests', {locker_id: LOCKER_ID, reason: 'Fresh start', ble_session_id: BLE_B});
    expect(next.status).toBe(201);
  });

  it('does not let an admin cancel a request whose grant was already issued', async () => {
    const {as, requestId, challengeId, otp} = await approvedWithOtp(world);
    await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(await requestStatus(requestId)).toBe('token_issued');
    expect((await as.admin('POST', `/api/v1/admin/unlock-requests/${requestId}/reject/`, {reason: 'Too late'})).status).toBe(409);
    expect(await requestStatus(requestId)).toBe('token_issued');
  });
});

describe('OTP rules', () => {
  it('locks out after two wrong codes and raises an alert', async () => {
    const {as, requestId, challengeId, otp} = await approvedWithOtp(world);
    const first = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp: wrongCode(otp)});
    expect(first.status).toBe(400);
    expect(first.body).toMatchObject({verified: false, error_code: 'otp_invalid', attempts_remaining: 1});
    const second = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp: wrongCode(otp)});
    expect(second.body).toMatchObject({verified: false, error_code: 'otp_locked_out', attempts_remaining: 0});
    expect(await requestStatus(requestId)).toBe('otp_locked_out');
    const third = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(third.status).toBe(409);
    const alerts = await as.admin('GET', '/api/v1/admin/alerts/');
    expect(alerts.body).toHaveLength(1);
    expect(alerts.body[0]).toMatchObject({category: 'otp_lockout', severity: 'critical'});
    expect(world.publisher.attempts).toBe(0);
  });

  it('only gives the OTP to the second party, with both people present', async () => {
    const as = await actors(world);
    const created = await as.a('POST', '/api/v1/mobile/unlock-requests', {locker_id: LOCKER_ID, reason: 'Audit', ble_session_id: BLE_A});
    const approved = await as.admin('POST', `/api/v1/admin/unlock-requests/${created.body.id}/approve`, {reason: 'Approved for audit'});
    const challengeId = approved.body.otp_challenge_id;

    expect((await as.a('GET', `/api/v1/mobile/otp-challenges/${challengeId}`)).status).toBe(404);
    const absent = await as.b('GET', `/api/v1/mobile/otp-challenges/${challengeId}`);
    expect(absent.status).toBe(409);
    expect(absent.body.error_code).toBe('presence_required');

    await as.b('POST', '/api/v1/mobile/presence-sessions', {request_id: created.body.id, locker_id: LOCKER_ID, ble_session_id: BLE_B});
    await world.owner`update access_lock.presence_sessions set last_heartbeat_at = now() - interval '1 minute' where user_id = ${PERSON_A}`;
    expect((await as.b('GET', `/api/v1/mobile/otp-challenges/${challengeId}`)).body.error_code).toBe('presence_required');

    await as.a('PATCH', `/api/v1/mobile/presence-sessions/${created.body.presence_session_id}/heartbeat`, {});
    const retrieved = await as.b('GET', `/api/v1/mobile/otp-challenges/${challengeId}`);
    expect(retrieved.status).toBe(200);
    expect(retrieved.headers.get('cache-control')).toContain('no-store');
  });

  it('expires the request with its OTP', async () => {
    const {as, requestId, challengeId, otp} = await approvedWithOtp(world);
    await world.owner`update access_lock.otp_challenges set issued_at = now() - interval '5 minutes', expires_at = now() - interval '1 second' where id = ${challengeId}`;
    const fetched = await as.b('GET', `/api/v1/mobile/otp-challenges/${challengeId}`);
    expect(fetched.status).toBe(410);
    const verified = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(verified.body.error_code).toBe('challenge_expired');
    expect(await requestStatus(requestId)).toBe('expired');
  });
});

describe('grant delivery', () => {
  it('fails closed when the lock is offline and retries only when the code is resubmitted', async () => {
    const {as, requestId, challengeId, otp, presenceA} = await approvedWithOtp(world);
    world.publisher.failWith = 'no_subscribers';
    const failed = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(failed.status).toBe(503);
    expect(failed.body.error_code).toBe('grant_delivery_failed');
    expect(await requestStatus(requestId)).toBe('presence_verifying');
    const [attempt] = await world.owner`select failure_reason, published_at from access_lock.signed_unlock_grants where request_id = ${requestId}`;
    expect(attempt).toMatchObject({failure_reason: 'no_subscribers', published_at: null});

    // Heartbeats never retry a failed delivery on their own.
    world.publisher.failWith = null;
    await as.a('PATCH', `/api/v1/mobile/presence-sessions/${presenceA}/heartbeat`, {});
    expect(world.publisher.attempts).toBe(1);

    // A wrong code on the retry path consumes nothing and sends nothing.
    const wrong = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp: wrongCode(otp)});
    expect(wrong.status).toBe(400);
    expect(world.publisher.attempts).toBe(1);

    const retried = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(retried.status).toBe(200);
    expect(retried.body.request.status).toBe('token_issued');
    expect(retried.body.attempts_remaining).toBe(2);
    expect(world.publisher.published).toHaveLength(1);
  });

  it('fails closed when signing is not configured, without recording a grant', async () => {
    const {as, requestId, challengeId, otp} = await approvedWithOtp(world);
    world.deps.signer = null;
    const response = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(response.status).toBe(503);
    expect(response.body.error_code).toBe('grant_provider_unavailable');
    expect(await requestStatus(requestId)).toBe('presence_verifying');
    const grants = await world.owner`select 1 from access_lock.signed_unlock_grants where request_id = ${requestId}`;
    expect(grants).toHaveLength(0);
  });

  it('issues the grant from a heartbeat when presence returns after verification', async () => {
    const {as, requestId, challengeId, otp, presenceA} = await approvedWithOtp(world);
    // Verify while A is present, then let A's presence lapse before the grant is attempted.
    await world.owner`update access_lock.presence_sessions set last_heartbeat_at = now() - interval '1 minute' where user_id = ${PERSON_A} and request_id = ${requestId}`;
    await world.owner`insert into access_lock.presence_sessions (tenant_id, user_id, locker_id, ble_session_id) values (${TENANT_ID}, ${PERSON_A}, ${LOCKER_ID}, ${BLE_A})`;
    const verified = await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    expect(verified.body.request.status).toBe('presence_verifying');
    expect(world.publisher.attempts).toBe(0);
    await as.a('PATCH', `/api/v1/mobile/presence-sessions/${presenceA}/heartbeat`, {});
    expect(world.publisher.published).toHaveLength(1);
    expect(await requestStatus(requestId)).toBe('token_issued');
  });
});

describe('lock results', () => {
  async function issued() {
    const flow = await approvedWithOtp(world);
    await flow.as.b('POST', `/api/v1/mobile/otp-challenges/${flow.challengeId}/verify`, {otp: flow.otp});
    return {...flow, grantId: world.publisher.published[0]!.grantId};
  }

  it('aborts on a rejection but ignores a replay', async () => {
    const {requestId, grantId} = await issued();
    expect(await recordLockGrantResult(world.deps.sql, TENANT_ID, LOCKER_ID, grantId, false, 'replay')).toBe('token_issued');
    expect(await recordLockGrantResult(world.deps.sql, TENANT_ID, LOCKER_ID, grantId, false, 'presence')).toBe('aborted');
    expect(await requestStatus(requestId)).toBe('aborted');
  });

  it('ignores results for unknown grants or another locker', async () => {
    const {requestId, grantId} = await issued();
    expect(await recordLockGrantResult(world.deps.sql, TENANT_ID, LOCKER_ID, crypto.randomUUID(), true, '')).toBeNull();
    expect(await recordLockGrantResult(world.deps.sql, TENANT_ID, crypto.randomUUID(), grantId, true, '')).toBeNull();
    expect(await requestStatus(requestId)).toBe('token_issued');
  });

  it('closes a grant the lock never confirmed instead of reporting success', async () => {
    const {as, requestId} = await issued();
    await world.owner`update access_lock.signed_unlock_grants set issued_at = now() - interval '90 seconds', expires_at = now() - interval '20 seconds' where request_id = ${requestId}`;
    const view = await as.a('GET', `/api/v1/mobile/unlock-requests/${requestId}`);
    expect(view.body.status).toBe('expired');
  });

  it('still records actuation when the broker acknowledgement was lost', async () => {
    const {as, requestId, challengeId, otp} = await approvedWithOtp(world);
    world.publisher.failWith = 'timeout';
    await as.b('POST', `/api/v1/mobile/otp-challenges/${challengeId}/verify`, {otp});
    const [attempt] = await world.owner`select id from access_lock.signed_unlock_grants where request_id = ${requestId}`;
    expect(await recordLockGrantResult(world.deps.sql, TENANT_ID, LOCKER_ID, attempt!.id, true, '')).toBe('actuated');
  });
});

describe('mobile identity and device', () => {
  it('requires a signed-in, enrolled person with an active device', async () => {
    const path = `/api/v1/mobile/eligible-second-parties?locker_id=${LOCKER_ID}`;
    expect((await call(world.deps, 'GET', path)).status).toBe(401);
    const stranger = await call(world.deps, 'GET', path, {token: await signToken(crypto.randomUUID()), deviceId: world.deviceA});
    expect(stranger.body.error_code).toBe('identity_not_enrolled');
    const tokenA = await signToken(world.authA);
    expect((await call(world.deps, 'GET', path, {token: tokenA})).body.error_code).toBe('device_not_active');
    expect((await call(world.deps, 'GET', path, {token: tokenA, deviceId: world.deviceB})).body.error_code).toBe('device_not_active');
    const ok = await call(world.deps, 'GET', path, {token: tokenA, deviceId: world.deviceA});
    expect(ok.body).toEqual([{id: PERSON_B, display_name: 'Person B', employee_id: 'DEMO-B'}]);
  });

  it('registers a first phone as pending and refuses a second phone', async () => {
    await world.owner`delete from access_lock.devices where user_id = ${PERSON_A}`;
    const token = await signToken(world.authA);
    const register = (fingerprint: string) => call(world.deps, 'POST', '/api/v1/mobile/devices/register', {
      token, body: {platform: 'android', public_key_fingerprint: fingerprint},
    });
    const first = await register('c'.repeat(64));
    expect(first.status).toBe(202);
    expect(first.body.status).toBe('pending');
    expect((await register('c'.repeat(64))).status).toBe(202);
    const second = await register('d'.repeat(64));
    expect(second.status).toBe(409);
    expect(second.body.error_code).toBe('device_reenrollment_requires_second_party');

    const status = await call(world.deps, 'GET', `/api/v1/mobile/devices/${first.body.device_id}/enrollment-status`, {token});
    expect(status.body.status).toBe('pending');
    const tokenB = await signToken(world.authB);
    expect((await call(world.deps, 'GET', `/api/v1/mobile/devices/${first.body.device_id}/enrollment-status`, {token: tokenB})).status).toBe(404);
  });

  it('hides another person\'s request', async () => {
    const as = await actors(world);
    const created = await as.a('POST', '/api/v1/mobile/unlock-requests', {locker_id: LOCKER_ID, reason: 'Audit', ble_session_id: BLE_A});
    await world.owner`update access_lock.unlock_requests set second_party_id = null where id = ${created.body.id}`;
    expect((await as.b('GET', `/api/v1/mobile/unlock-requests/${created.body.id}`)).status).toBe(404);
  });

  it('validates input', async () => {
    const as = await actors(world);
    const bad = await as.a('POST', '/api/v1/mobile/unlock-requests', {locker_id: LOCKER_ID, reason: 'Audit', ble_session_id: 'zz'});
    expect(bad.status).toBe(400);
    expect(bad.body.field).toBe('ble_session_id');
    expect((await as.a('GET', '/api/v1/mobile/unlock-requests/not-a-uuid')).status).toBe(404);
    expect(PERSON_B).toBeTruthy();
  });
});

/** Mobile API (`/api/v1/mobile/...`): the port of backend/core/mobile_views.py.
 *
 * Callers are enrolled people signed in with Supabase Auth. Every route except device
 * registration and enrollment status also requires the caller's own admin-approved device
 * (X-Device-ID). Paths, bodies and error codes match the Django API the app already uses.
 */
import {mobileIdentity, requireActiveDevice, type MobileIdentity} from '../context.ts';
import {withTenant, pgError, type Tx} from '../db.ts';
import type {Deps} from '../deps.ts';
import {GrantDeliveryFailed, GrantProviderUnavailable} from '../grants.ts';
import {
  ApiError, BLE_SESSION_ID, isUuid, json, noContent, optionalMatch, optionalUuid, readJson, requireChoice,
  requireMatch, requireString, requireUuid,
} from '../http.ts';
import type {Router} from '../router.ts';
import {
  audit, freshPresenceUserIds, issueGrantIfReady, lockChallenge, normalizeRequest, normalizeStaleRequests, verifyOtp,
} from '../services.ts';
import {unlockRequestView, unlockRequestViews} from '../views.ts';
import {
  APPROVED_WAITING, EXPIRED, OTP_LOCKED_OUT, PRESENCE_VERIFYING, REQUEST_WINDOW_MINUTES, TOKEN_ISSUED,
} from '../workflow.ts';
import {processLockEvent} from './broker.ts';

const FINGERPRINT = /^[0-9a-f]{32,128}$/;
const OTP_CODE = /^\d{6}$/;

export function registerMobileRoutes(router: Router): void {
  const base = '/api/v1/mobile';
  router
    .on('POST', `${base}/devices/register`, registerDevice)
    .on('GET', `${base}/devices/:deviceId/enrollment-status`, deviceEnrollmentStatus)
    .on('GET', `${base}/eligible-second-parties`, eligibleSecondPartiesRoute)
    .on('GET', `${base}/unlock-requests`, listSecondPartyRequests)
    .on('POST', `${base}/unlock-requests`, createUnlockRequest)
    .on('GET', `${base}/unlock-requests/:requestId`, getUnlockRequest)
    .on('POST', `${base}/presence-sessions`, joinRequestPresence)
    .on('POST', `${base}/locker-presence-sessions`, reportLockerPresence)
    .on('PATCH', `${base}/presence-sessions/:sessionId/heartbeat`, heartbeat)
    .on('DELETE', `${base}/presence-sessions/:sessionId`, endPresence)
    .on('GET', `${base}/otp-challenges/:challengeId`, getOtpChallenge)
    .on('POST', `${base}/otp-challenges/:challengeId/verify`, verifyOtpChallenge);
}

// --- Devices -------------------------------------------------------------------------------

async function registerDevice(request: Request, deps: Deps): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const body = await readJson(request);
  const platform = requireChoice(body, 'platform', ['android', 'ios'] as const);
  const fingerprint = requireMatch(body, 'public_key_fingerprint', FINGERPRINT);
  const pushToken = typeof body.push_token === 'string' ? body.push_token.slice(0, 4096) : '';

  const device = await withTenant(deps.sql, identity.tenantId, async tx => {
    // Serialize registrations for this person.
    await tx`select id from access_lock.enrolled_users where id = ${identity.userId}::uuid for update`;
    let [existing] = await tx<{id: string; status: string}[]>`
      select id, status from access_lock.devices
       where user_id = ${identity.userId}::uuid and public_key_fingerprint = ${fingerprint}`;
    if (existing && (existing.status === 'rejected' || existing.status === 'revoked')) {
      throw new ApiError(403, 'This device enrollment was rejected or revoked; re-enrollment requires the approved second-party ceremony.', 'device_enrollment_closed');
    }
    if (!existing) {
      const [other] = await tx`select 1 from access_lock.devices where user_id = ${identity.userId}::uuid limit 1`;
      if (other) {
        throw new ApiError(409, 'A different device is already enrolled or awaiting review; replacement enrollment requires the approved second-party ceremony.', 'device_reenrollment_requires_second_party');
      }
      const status = deps.config.autoApproveDevices ? 'active' : 'pending';
      [existing] = await tx<{id: string; status: string}[]>`
        insert into access_lock.devices (tenant_id, user_id, platform, public_key_fingerprint, status)
        values (${identity.tenantId}::uuid, ${identity.userId}::uuid, ${platform}, ${fingerprint}, ${status})
        returning id, status`;
      await audit(tx, identity.tenantId, identity.actor,
        status === 'pending' ? 'mobile_device.enrollment_requested' : 'mobile_device.auto_enrolled_demo', null,
        {device_id: existing!.id, user_id: identity.userId, platform});
    }
    await tx`
      update access_lock.devices set platform = ${platform}, push_token = ${pushToken}, last_seen_at = now()
       where id = ${existing!.id}::uuid`;
    return existing!;
  });
  return json(device.status === 'active' ? 200 : 202, {device_id: device.id, status: device.status});
}

async function deviceEnrollmentStatus(request: Request, deps: Deps, params: Record<string, string>): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const deviceId = params.deviceId ?? '';
  if (!isUuid(deviceId)) throw new ApiError(404, 'device enrollment not found');
  const device = await withTenant(deps.sql, identity.tenantId, async tx => {
    const [row] = await tx<{id: string; status: string; reviewed_at: Date | null}[]>`
      select id, status, reviewed_at from access_lock.devices
       where id = ${deviceId}::uuid and user_id = ${identity.userId}::uuid`;
    return row;
  });
  if (!device) throw new ApiError(404, 'device enrollment not found');
  return json(200, {device_id: device.id, status: device.status, reviewed_at: device.reviewed_at});
}

// --- Eligibility ---------------------------------------------------------------------------

async function isEnrolled(tx: Tx, userId: string, lockerId: string): Promise<boolean> {
  const [row] = await tx`
    select 1 from access_lock.locker_enrollments
     where locker_id = ${lockerId}::uuid and user_id = ${userId}::uuid and revoked_at is null`;
  return Boolean(row);
}

async function lockerExists(tx: Tx, lockerId: string): Promise<boolean> {
  const [row] = await tx`select 1 from access_lock.lockers where id = ${lockerId}::uuid and status <> 'revoked'`;
  return Boolean(row);
}

/** Other active people enrolled on the locker who have an active device. */
function eligibleSecondParties(tx: Tx, lockerId: string, exceptUserId: string) {
  return tx<{id: string; display_name: string; employee_id: string}[]>`
    select u.id, u.display_name, u.employee_id
      from access_lock.enrolled_users u
      join access_lock.locker_enrollments e
        on e.user_id = u.id and e.locker_id = ${lockerId}::uuid and e.revoked_at is null
     where u.status = 'active' and u.id <> ${exceptUserId}::uuid
       and exists (select 1 from access_lock.devices d where d.user_id = u.id and d.status = 'active')
     order by u.display_name, u.employee_id`;
}

async function eligibleSecondPartiesRoute(request: Request, deps: Deps, _params: Record<string, string>, url: URL): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const lockerId = url.searchParams.get('locker_id') ?? '';
  const parties = await withTenant(deps.sql, identity.tenantId, async tx => {
    await requireActiveDevice(tx, identity);
    if (!isUuid(lockerId) || !(await lockerExists(tx, lockerId))) {
      throw new ApiError(404, 'locker is not available to this identity');
    }
    if (!(await isEnrolled(tx, identity.userId, lockerId))) throw new ApiError(403, 'locker enrollment is required');
    return eligibleSecondParties(tx, lockerId, identity.userId);
  });
  return json(200, parties);
}

// --- Unlock requests -----------------------------------------------------------------------

/** Person B's picker: approved requests waiting for this person, with a live OTP. */
async function listSecondPartyRequests(request: Request, deps: Deps): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const views = await withTenant(deps.sql, identity.tenantId, async tx => {
    await requireActiveDevice(tx, identity);
    await normalizeStaleRequests(tx, tx`r.second_party_id = ${identity.userId}::uuid`);
    return unlockRequestViews(tx, tx`
      r.second_party_id = ${identity.userId}::uuid and r.status = ${APPROVED_WAITING} and r.expires_at > now()
      and c.expires_at > now()`, 20);
  });
  return json(200, views);
}

async function createUnlockRequest(request: Request, deps: Deps): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const body = await readJson(request);
  const lockerId = requireUuid(body, 'locker_id');
  const reason = requireString(body, 'reason', 3, 500);
  const bleSessionId = requireMatch(body, 'ble_session_id', BLE_SESSION_ID).toLowerCase();
  const requestedSecondParty = optionalUuid(body, 'second_party_id');

  const result = await withTenant(deps.sql, identity.tenantId, async tx => {
    await requireActiveDevice(tx, identity);
    if (!(await lockerExists(tx, lockerId)) || !(await isEnrolled(tx, identity.userId, lockerId))) {
      throw new ApiError(403, 'locker enrollment is required');
    }
    const eligible = await eligibleSecondParties(tx, lockerId, identity.userId);
    let secondParty: string | undefined;
    if (requestedSecondParty) {
      secondParty = eligible.find(party => party.id === requestedSecondParty)?.id;
      if (!secondParty) {
        throw new ApiError(400, 'selected second party is not eligible for this locker', 'second_party_not_eligible');
      }
    } else if (eligible.length === 1) {
      // An unambiguous eligible person needs no extra selection step.
      secondParty = eligible[0]!.id;
    } else if (eligible.length > 1) {
      throw new ApiError(409, 'choose an eligible second party before submitting this request', 'second_party_selection_required');
    }
    if (!secondParty) {
      throw new ApiError(409, 'an eligible second party with an active enrolled device is required; ask an administrator to check locker enrollment and device approval', 'eligible_second_party_required');
    }

    // Free the locker's single active-request slot if the previous request has gone stale.
    await normalizeStaleRequests(tx, tx`r.locker_id = ${lockerId}::uuid`);
    let created: {id: string} | undefined;
    try {
      [created] = await tx<{id: string}[]>`
        insert into access_lock.unlock_requests (tenant_id, locker_id, requester_id, second_party_id, reason, expires_at)
        values (${identity.tenantId}::uuid, ${lockerId}::uuid, ${identity.userId}::uuid, ${secondParty}::uuid, ${reason},
                now() + make_interval(mins => ${REQUEST_WINDOW_MINUTES}))
        returning id`;
    } catch (error) {
      if (pgError(error)?.constraint === 'unlock_requests_one_active_per_locker') {
        throw new ApiError(409, 'another unlock request is already in progress for this locker; only one person can initiate at a time', 'locker_busy');
      }
      throw error;
    }
    if (!created) throw new Error('unlock request insert returned no row');
    // The requester keeps this backend presence session fresh while the admin and the second
    // party complete the flow; BLE heartbeats alone never reach the backend.
    const [presence] = await tx<{id: string}[]>`
      insert into access_lock.presence_sessions (tenant_id, request_id, user_id, locker_id, ble_session_id)
      values (${identity.tenantId}::uuid, ${created.id}::uuid, ${identity.userId}::uuid, ${lockerId}::uuid, ${bleSessionId})
      returning id`;
    await audit(tx, identity.tenantId, identity.actor, 'unlock_request.created', created.id, {second_party_id: secondParty});
    return {view: await unlockRequestView(tx, created.id), presenceSessionId: presence!.id};
  });
  return json(201, {...result.view, presence_session_id: result.presenceSessionId});
}

async function getUnlockRequest(request: Request, deps: Deps, params: Record<string, string>): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const requestId = params.requestId ?? '';
  if (!isUuid(requestId)) throw new ApiError(404, 'request not found');
  const load = () => withTenant(deps.sql, identity.tenantId, async tx => {
    await requireActiveDevice(tx, identity);
    const [owned] = await tx`
      select 1 from access_lock.unlock_requests
       where id = ${requestId}::uuid and (requester_id = ${identity.userId}::uuid or second_party_id = ${identity.userId}::uuid)`;
    if (!owned) throw new ApiError(404, 'request not found');
    const row = await normalizeRequest(tx, requestId);
    const present = await freshPresenceUserIds(tx, row!);
    return {
      view: await unlockRequestView(tx, requestId),
      presence: {
        requester_connected: present.has(row!.requester_id),
        second_party_connected: row!.second_party_id ? present.has(row!.second_party_id) : false,
      },
    };
  });
  let result = await load();
  // The grant is out and only the lock's verdict is missing: fetch it from the broker now rather
  // than depending on a broker rule to push it.
  if (result.view?.status === TOKEN_ISSUED && (await pullLockResults(deps)) > 0) result = await load();
  // Warm-up: while the second party is entering the OTP, subscribe once so the broker queues the
  // lock's verdict for the pull above (a cold session would drop the first verdict after an idle
  // hour). Results are handled the same way; nothing here issues or opens anything.
  else if (result.view?.status === PRESENCE_VERIFYING) await pullLockResults(deps);
  return json(200, {...result.view, presence: result.presence});
}

/** Pulls pending lock events and applies each exactly like the webhook does. A failure here must
 * never fail the status poll, so it is logged by name only and reported as "nothing handled". */
async function pullLockResults(deps: Deps): Promise<number> {
  if (!deps.lockEvents) return 0;
  try {
    return await deps.lockEvents.pull(async (topic, payload) => {
      await processLockEvent(deps.sql, topic, payload);
    });
  } catch (error) {
    // The reason is one of this code base's fixed failure codes (broker_auth, broker_timeout, ...).
    console.warn(JSON.stringify({
      event: 'lock_events.pull_failed',
      error: error instanceof Error ? error.name : 'unknown',
      reason: error instanceof GrantDeliveryFailed ? error.reason : undefined,
    }));
    return 0;
  }
}

// --- Presence ------------------------------------------------------------------------------

async function joinRequestPresence(request: Request, deps: Deps): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const body = await readJson(request);
  const requestId = requireUuid(body, 'request_id');
  const lockerId = requireUuid(body, 'locker_id');
  const bleSessionId = requireMatch(body, 'ble_session_id', BLE_SESSION_ID).toLowerCase();

  const session = await withTenant(deps.sql, identity.tenantId, async tx => {
    await requireActiveDevice(tx, identity);
    const unlock = await normalizeRequest(tx, requestId);
    if (!unlock || unlock.locker_id !== lockerId || !(await isEnrolled(tx, identity.userId, lockerId))) {
      throw new ApiError(403, 'presence session is not valid for this tenant/locker/request');
    }
    if (unlock.status !== APPROVED_WAITING) {
      throw new ApiError(409, 'administrator approval is required before presence can be joined', 'request_not_approved');
    }
    if (identity.userId !== unlock.requester_id && identity.userId !== unlock.second_party_id) {
      throw new ApiError(403, 'identity is not a participant in this request');
    }
    const [row] = await tx<{id: string; last_heartbeat_at: Date}[]>`
      insert into access_lock.presence_sessions (tenant_id, request_id, user_id, locker_id, ble_session_id)
      values (${identity.tenantId}::uuid, ${requestId}::uuid, ${identity.userId}::uuid, ${lockerId}::uuid, ${bleSessionId})
      returning id, last_heartbeat_at`;
    return row!;
  });
  return json(201, {session_id: session.id, last_heartbeat_at: session.last_heartbeat_at});
}

/** Presence at a locker before any request exists, so the other person's app can show who is there. */
async function reportLockerPresence(request: Request, deps: Deps): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const body = await readJson(request);
  const lockerId = requireUuid(body, 'locker_id');
  const bleSessionId = requireMatch(body, 'ble_session_id', BLE_SESSION_ID).toLowerCase();
  const session = await withTenant(deps.sql, identity.tenantId, async tx => {
    await requireActiveDevice(tx, identity);
    if (!(await lockerExists(tx, lockerId)) || !(await isEnrolled(tx, identity.userId, lockerId))) {
      throw new ApiError(403, 'locker enrollment is required for presence reporting');
    }
    const [row] = await tx<{id: string; last_heartbeat_at: Date}[]>`
      insert into access_lock.presence_sessions (tenant_id, request_id, user_id, locker_id, ble_session_id)
      values (${identity.tenantId}::uuid, null, ${identity.userId}::uuid, ${lockerId}::uuid, ${bleSessionId})
      returning id, last_heartbeat_at`;
    return row!;
  });
  return json(201, {session_id: session.id, last_heartbeat_at: session.last_heartbeat_at});
}

async function heartbeat(request: Request, deps: Deps, params: Record<string, string>): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const sessionId = params.sessionId ?? '';
  if (!isUuid(sessionId)) throw new ApiError(404, 'presence session not found');
  const body = await readJson(request);
  const bleSessionId = optionalMatch(body, 'ble_session_id', BLE_SESSION_ID)?.toLowerCase() ?? null;

  const session = await withTenant(deps.sql, identity.tenantId, async tx => {
    await requireActiveDevice(tx, identity);
    const [row] = await tx<{id: string; request_id: string | null; last_heartbeat_at: Date; request_status: string | null}[]>`
      update access_lock.presence_sessions p
         set last_heartbeat_at = now(), ble_session_id = coalesce(${bleSessionId}::text, p.ble_session_id)
       where p.id = ${sessionId}::uuid and p.user_id = ${identity.userId}::uuid and p.ended_at is null
      returning p.id, p.request_id, p.last_heartbeat_at,
                (select r.status from access_lock.unlock_requests r where r.id = p.request_id) as request_status`;
    if (!row) throw new ApiError(404, 'presence session not found');
    return row;
  });
  if (session.request_id && session.request_status === PRESENCE_VERIFYING) {
    // Completes a grant whose second presence arrived after the OTP was verified. Never retries
    // a failed delivery on its own: that needs the person to resubmit the code.
    await withGrantErrors(() => issueGrantIfReady(deps, identity.tenantId, session.request_id!, {retryAfterFailure: false}));
  }
  return json(200, {session_id: session.id, last_heartbeat_at: session.last_heartbeat_at});
}

async function endPresence(request: Request, deps: Deps, params: Record<string, string>): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const sessionId = params.sessionId ?? '';
  if (!isUuid(sessionId)) throw new ApiError(404, 'presence session not found');
  await withTenant(deps.sql, identity.tenantId, async tx => {
    await requireActiveDevice(tx, identity);
    const [row] = await tx`
      update access_lock.presence_sessions set ended_at = now()
       where id = ${sessionId}::uuid and user_id = ${identity.userId}::uuid and ended_at is null
      returning id`;
    if (!row) throw new ApiError(404, 'presence session not found');
  });
  return noContent();
}

// --- OTP -----------------------------------------------------------------------------------

async function loadOwnChallenge(tx: Tx, identity: MobileIdentity, challengeId: string) {
  if (!isUuid(challengeId)) throw new ApiError(404, 'challenge not found');
  const [owned] = await tx<{request_id: string}[]>`
    select request_id from access_lock.otp_challenges
     where id = ${challengeId}::uuid and recipient_id = ${identity.userId}::uuid`;
  if (!owned) throw new ApiError(404, 'challenge not found');
  // Lock order everywhere: request, then challenge.
  const unlock = (await normalizeRequest(tx, owned.request_id))!;
  const challenge = (await lockChallenge(tx, challengeId))!;
  return {unlock, challenge};
}

async function requireBothPresent(tx: Tx, unlock: Parameters<typeof freshPresenceUserIds>[1], identity: MobileIdentity, detail: string) {
  const present = await freshPresenceUserIds(tx, unlock);
  if (!present.has(unlock.requester_id) || !present.has(identity.userId)) {
    throw new ApiError(409, detail, 'presence_required');
  }
}

async function getOtpChallenge(request: Request, deps: Deps, params: Record<string, string>): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const result = await withTenant(deps.sql, identity.tenantId, async tx => {
    await requireActiveDevice(tx, identity);
    const {unlock, challenge} = await loadOwnChallenge(tx, identity, params.challengeId ?? '');
    if (challenge.expired && !challenge.verified_at) throw new ApiError(410, 'OTP challenge has expired', 'challenge_expired');
    if (unlock.status !== APPROVED_WAITING) {
      throw new ApiError(409, 'administrator approval is required before this challenge can be used', 'request_not_approved');
    }
    await requireBothPresent(tx, unlock, identity, 'both people must have a fresh locker-presence heartbeat before the OTP can be retrieved');
    if (challenge.delivery_status !== 'delivered') throw new ApiError(409, 'challenge is not ready for retrieval');
    let otp: string;
    try {
      otp = await deps.otp.open(challenge.otp_ciphertext, challenge.id);
    } catch {
      throw new ApiError(503, 'challenge envelope is unavailable');
    }
    await audit(tx, identity.tenantId, identity.actor, 'otp.retrieved', unlock.id, {challenge_id: challenge.id});
    return {
      challenge_id: challenge.id,
      request_id: unlock.id,
      otp,
      expires_at: challenge.expires_at,
      attempts_remaining: Math.max(challenge.max_attempts - challenge.attempts, 0),
    };
  });
  return json(200, result, {'Cache-Control': 'no-store, private'});
}

async function verifyOtpChallenge(request: Request, deps: Deps, params: Record<string, string>): Promise<Response> {
  const identity = await mobileIdentity(request, deps);
  const body = await readJson(request);
  const challengeId = params.challengeId ?? '';

  const checked = await withTenant(deps.sql, identity.tenantId, async tx => {
    await requireActiveDevice(tx, identity);
    const {unlock, challenge} = await loadOwnChallenge(tx, identity, challengeId);
    const code = requireMatch(body, 'otp', OTP_CODE);
    if (challenge.verified_at && unlock.status === PRESENCE_VERIFYING) {
      // The code was already accepted but the grant was not delivered: resubmitting the same code
      // retries delivery. No attempt is consumed either way.
      if (!(await deps.otp.matches(code, challenge.otp_salt, challenge.otp_hash))) {
        return {requestId: unlock.id, verified: false};
      }
      await requireBothPresent(tx, unlock, identity, 'both people must remain connected while verifying the OTP');
      return {requestId: unlock.id, verified: true};
    }
    if (challenge.expired && !challenge.verified_at) return {requestId: unlock.id, verified: false};
    if (unlock.status !== APPROVED_WAITING) {
      throw new ApiError(409, 'administrator approval is required before this challenge can be used', 'request_not_approved');
    }
    await requireBothPresent(tx, unlock, identity, 'both people must remain connected while verifying the OTP');
    return {requestId: unlock.id, verified: await verifyOtp(tx, deps.otp, unlock, challenge, code)};
  });

  if (checked.verified) {
    await withGrantErrors(() => issueGrantIfReady(deps, identity.tenantId, checked.requestId, {retryAfterFailure: true}));
  }

  const state = await withTenant(deps.sql, identity.tenantId, async tx => {
    const [row] = await tx<{attempts: number; max_attempts: number; expired: boolean}[]>`
      select attempts, max_attempts, expires_at <= now() as expired from access_lock.otp_challenges where id = ${challengeId}::uuid`;
    return {challenge: row!, view: (await unlockRequestView(tx, checked.requestId))!};
  });
  const response: Record<string, unknown> = {
    verified: checked.verified,
    request: state.view,
    attempts_remaining: Math.max(state.challenge.max_attempts - state.challenge.attempts, 0),
  };
  if (!checked.verified) {
    if (state.view.status === EXPIRED || state.challenge.expired) response.error_code = 'challenge_expired';
    else if (state.view.status === OTP_LOCKED_OUT) response.error_code = 'otp_locked_out';
    else response.error_code = 'otp_invalid';
  }
  return json(checked.verified ? 200 : 400, response);
}

// --- Grant errors --------------------------------------------------------------------------

const GRANT_DELIVERY_FAILED_DETAIL =
  'The signed unlock grant could not be delivered to the locker, so it remains locked. Check that the locker is online and try again.';

/** Fail closed: a signing or delivery problem is a 503 and never implies the locker opened. */
async function withGrantErrors<T>(issue: () => Promise<T>): Promise<T> {
  try {
    return await issue();
  } catch (error) {
    if (error instanceof GrantDeliveryFailed) {
      throw new ApiError(503, GRANT_DELIVERY_FAILED_DETAIL, 'grant_delivery_failed');
    }
    if (error instanceof GrantProviderUnavailable) {
      throw new ApiError(503, 'Unlock authorization is temporarily unavailable because the grant provider is not configured. The locker remains locked; contact the administrator.', 'grant_provider_unavailable');
    }
    throw error;
  }
}

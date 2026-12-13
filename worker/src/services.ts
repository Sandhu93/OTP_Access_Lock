/** Unlock workflow: the port of backend/core/services.py.
 *
 * Every function that changes a request locks its row first (SELECT ... FOR UPDATE) and works
 * inside the caller's tenant transaction, so concurrent approvals, OTP attempts and presence
 * heartbeats are serialized per request. Time comparisons use the database clock (now()).
 */
import {withTenant, pgError, type Fragment, type Sql, type Tx} from './db.ts';
import type {Deps} from './deps.ts';
import {canonicalClaims, buildEnvelope, GrantDeliveryFailed, GrantProviderUnavailable, type GrantClaims} from './grants.ts';
import {ApiError} from './http.ts';
import {OTP_MAX_ATTEMPTS, type OtpCrypto} from './otp.ts';
import {toBase64Url, randomBytes} from './encoding.ts';
import {
  ACTIVE_STATUSES, ACTUATED, APPROVED_WAITING, EXPIRED, GRANT_ATTEMPT_IN_FLIGHT_SECONDS,
  GRANT_CONFIRMATION_GRACE_SECONDS, NON_TERMINAL_LOCK_REJECTIONS, OTP_LOCKED_OUT, PENDING_REVIEW,
  PRESENCE_FRESH_SECONDS, PRESENCE_VERIFYING, REJECTED, TOKEN_ISSUED, ABORTED,
} from './workflow.ts';

export interface Actor {
  type: 'admin' | 'user' | 'device' | 'system';
  id: string;
}

export const SYSTEM: Actor = {type: 'system', id: 'system'};

export interface RequestRow {
  id: string;
  tenant_id: string;
  locker_id: string;
  requester_id: string;
  second_party_id: string | null;
  status: string;
  expires_at: Date;
}

// --- Audit ---------------------------------------------------------------------------------

/** Appends to the tenant's hash-chained audit log (the database computes the chain). Never put
 * OTPs, tokens, signatures or keys in `details`. */
export async function audit(
  tx: Tx, tenantId: string, actor: Actor, eventType: string, requestId: string | null, details: Record<string, unknown> = {},
): Promise<void> {
  await tx`
    insert into access_lock.audit_log_entries (tenant_id, actor_type, actor_id, event_type, request_id, details)
    values (${tenantId}::uuid, ${actor.type}, ${actor.id}, ${eventType}, ${requestId}::uuid, ${JSON.stringify(details)}::text::jsonb)`;
}

// --- Request rows and expiry ---------------------------------------------------------------

export async function lockRequest(tx: Tx, requestId: string): Promise<RequestRow | null> {
  const [row] = await tx<RequestRow[]>`
    select id, tenant_id, locker_id, requester_id, second_party_id, status, expires_at
      from access_lock.unlock_requests where id = ${requestId}::uuid for update`;
  return row ?? null;
}

/** Moves a request that can no longer proceed into its terminal state, so no client ever sees a
 * stale request as actionable. Returns the request after normalization. */
export async function normalizeRequest(tx: Tx, requestId: string): Promise<RequestRow | null> {
  const request = await lockRequest(tx, requestId);
  if (!request) return null;
  if ((ACTIVE_STATUSES as readonly string[]).includes(request.status)) {
    const [windowClosed] = await tx`
      update access_lock.unlock_requests set status = ${EXPIRED}
       where id = ${requestId}::uuid and expires_at <= now() returning id`;
    if (windowClosed) {
      await audit(tx, request.tenant_id, SYSTEM, 'unlock_request.expired', requestId);
      return {...request, status: EXPIRED};
    }
  }
  if (request.status === APPROVED_WAITING) {
    const [otpExpired] = await tx`
      update access_lock.unlock_requests r set status = ${EXPIRED}
        from access_lock.otp_challenges c
       where r.id = ${requestId}::uuid and c.request_id = r.id and c.verified_at is null and c.expires_at <= now()
      returning r.id`;
    if (otpExpired) {
      await audit(tx, request.tenant_id, SYSTEM, 'otp.expired', requestId);
      return {...request, status: EXPIRED};
    }
  }
  if (request.status === TOKEN_ISSUED) {
    // The broker accepted the grant but the lock never reported a result, and the grant can no
    // longer be used: close the request rather than imply the locker opened.
    const [unconfirmed] = await tx<{grant_id: string}[]>`
      update access_lock.unlock_requests r set status = ${EXPIRED}
        from access_lock.signed_unlock_grants g
       where r.id = ${requestId}::uuid and g.request_id = r.id and g.published_at is not null
         and g.actuated_at is null
         and g.expires_at + make_interval(secs => ${GRANT_CONFIRMATION_GRACE_SECONDS}) <= now()
      returning g.id as grant_id`;
    if (unconfirmed) {
      await audit(tx, request.tenant_id, SYSTEM, 'unlock_grant.unconfirmed', requestId, {grant_id: unconfirmed.grant_id});
      return {...request, status: EXPIRED};
    }
  }
  return request;
}

/** Normalizes the stale requests among those matching `scope` (a fragment over alias r). */
export async function normalizeStaleRequests(tx: Tx, scope: Fragment): Promise<void> {
  const stale = await tx<{id: string}[]>`
    select r.id from access_lock.unlock_requests r
     where ${scope}
       and r.status in ${tx([...ACTIVE_STATUSES])}
       and (
         r.expires_at <= now()
         or (r.status = ${APPROVED_WAITING} and exists (
               select 1 from access_lock.otp_challenges c
                where c.request_id = r.id and c.verified_at is null and c.expires_at <= now()))
         or (r.status = ${TOKEN_ISSUED} and exists (
               select 1 from access_lock.signed_unlock_grants g
                where g.request_id = r.id and g.published_at is not null and g.actuated_at is null
                  and g.expires_at + make_interval(secs => ${GRANT_CONFIRMATION_GRACE_SECONDS}) <= now()))
       )
     order by r.requested_at
     limit 50`;
  for (const {id} of stale) await normalizeRequest(tx, id);
}

/** Participants with a fresh presence heartbeat at the request's locker, from a session bound to
 * the request or a locker-level session. Used for display and OTP retrieval checks. */
export async function freshPresenceUserIds(tx: Tx, request: RequestRow): Promise<Set<string>> {
  const rows = await tx<{user_id: string}[]>`
    select distinct user_id from access_lock.presence_sessions
     where locker_id = ${request.locker_id}::uuid
       and ended_at is null
       and last_heartbeat_at >= now() - make_interval(secs => ${PRESENCE_FRESH_SECONDS})
       and user_id in (${request.requester_id}::uuid, ${request.second_party_id}::uuid)
       and (request_id = ${request.id}::uuid or request_id is null)`;
  return new Set(rows.map(row => row.user_id));
}

// --- Admin review --------------------------------------------------------------------------

export async function approveRequest(
  tx: Tx, otp: OtpCrypto, otpTtlSeconds: number, admin: Actor, requestId: string, reason: string, secondPartyId: string | null,
): Promise<void> {
  const request = await normalizeRequest(tx, requestId);
  if (!request) throw new ApiError(404, 'request not found');
  if (request.status === EXPIRED) throw new ApiError(409, 'request has expired', 'request_expired');
  if (request.status !== PENDING_REVIEW) throw new ApiError(409, 'request is not awaiting review', 'request_not_pending');

  let secondParty = request.second_party_id;
  if (!secondParty && secondPartyId && secondPartyId !== request.requester_id) {
    const [eligible] = await tx`
      select u.id from access_lock.enrolled_users u
        join access_lock.locker_enrollments e on e.user_id = u.id and e.locker_id = ${request.locker_id}::uuid and e.revoked_at is null
       where u.id = ${secondPartyId}::uuid and u.status = 'active'`;
    if (eligible) secondParty = secondPartyId;
  }
  const [active] = secondParty
    ? await tx`select 1 from access_lock.enrolled_users where id = ${secondParty}::uuid and status = 'active'`
    : [];
  if (!secondParty || !active) {
    throw new ApiError(409, 'request has no eligible active second party', 'second_party_required');
  }

  await tx`
    update access_lock.unlock_requests
       set status = ${APPROVED_WAITING}, second_party_id = ${secondParty}::uuid, reviewed_by = ${admin.id}::uuid,
           reviewed_at = now(), admin_review_reason = ${reason}
     where id = ${requestId}::uuid`;
  await audit(tx, request.tenant_id, admin, 'unlock_request.approved', requestId, {reason_recorded: true});

  // The OTP stays inside the authenticated delivery boundary: only the second party's app can
  // retrieve it (GET /mobile/otp-challenges/{id}); it is never returned to the dashboard.
  const challengeId = crypto.randomUUID();
  const code = otp.generate();
  const salt = otp.newSalt();
  await tx`
    insert into access_lock.otp_challenges
      (id, tenant_id, request_id, recipient_id, otp_hash, otp_salt, otp_ciphertext, delivery_status, expires_at, max_attempts)
    values (${challengeId}::uuid, ${request.tenant_id}::uuid, ${requestId}::uuid, ${secondParty}::uuid,
            ${await otp.hash(code, salt)}, ${salt}, ${await otp.seal(code, challengeId)}, 'delivered',
            now() + make_interval(secs => ${otpTtlSeconds}), ${OTP_MAX_ATTEMPTS})`;
}

/** Rejects a request awaiting review. A request already approved but with no grant issued yet
 * (waiting for the OTP, or OTP verified and waiting for delivery) is cancelled instead, so an
 * abandoned request cannot hold the locker until its window runs out. Cancelling only ends the
 * request: it can never issue or deliver a grant, and nothing issued is affected. */
export async function rejectRequest(tx: Tx, admin: Actor, requestId: string, reason: string): Promise<void> {
  const request = await normalizeRequest(tx, requestId);
  if (!request) throw new ApiError(404, 'request not found');
  if (request.status === APPROVED_WAITING || request.status === PRESENCE_VERIFYING) {
    // The approval's reviewer and reason stay as they were; the cancellation and its reason are audited.
    await tx`update access_lock.unlock_requests set status = ${ABORTED} where id = ${requestId}::uuid`;
    await audit(tx, request.tenant_id, admin, 'unlock_request.cancelled', requestId, {previous_status: request.status, reason});
    return;
  }
  if (request.status !== PENDING_REVIEW) throw new ApiError(409, 'request is not awaiting review', 'request_not_pending');
  await tx`
    update access_lock.unlock_requests
       set status = ${REJECTED}, reviewed_by = ${admin.id}::uuid, reviewed_at = now(), admin_review_reason = ${reason}
     where id = ${requestId}::uuid`;
  await audit(tx, request.tenant_id, admin, 'unlock_request.rejected', requestId, {reason_recorded: true});
}

// --- OTP verification ----------------------------------------------------------------------

interface ChallengeRow {
  id: string;
  request_id: string;
  otp_hash: string;
  otp_salt: string;
  otp_ciphertext: string;
  delivery_status: string;
  expires_at: Date;
  attempts: number;
  max_attempts: number;
  locked_at: Date | null;
  verified_at: Date | null;
  expired: boolean;
}

export async function lockChallenge(tx: Tx, challengeId: string): Promise<ChallengeRow | null> {
  const [row] = await tx<ChallengeRow[]>`
    select id, request_id, otp_hash, otp_salt, otp_ciphertext, delivery_status, expires_at, attempts, max_attempts,
           locked_at, verified_at, expires_at <= now() as expired
      from access_lock.otp_challenges where id = ${challengeId}::uuid for update`;
  return row ?? null;
}

/** Checks the OTP and counts failed attempts. Runs in the caller's transaction, which must commit
 * even when the code is wrong so the attempt is recorded. The request must already be locked. */
export async function verifyOtp(tx: Tx, otp: OtpCrypto, request: RequestRow, challenge: ChallengeRow, code: string): Promise<boolean> {
  if (challenge.verified_at) return true;
  if (request.status !== APPROVED_WAITING) return false;
  if (challenge.locked_at || challenge.attempts >= challenge.max_attempts) {
    await lockOut(tx, request, challenge);
    return false;
  }
  if (challenge.expired) {
    await tx`update access_lock.unlock_requests set status = ${EXPIRED} where id = ${request.id}::uuid`;
    await audit(tx, request.tenant_id, SYSTEM, 'otp.expired', request.id);
    return false;
  }
  if (!(await otp.matches(code, challenge.otp_salt, challenge.otp_hash))) {
    const attempts = challenge.attempts + 1;
    await tx`update access_lock.otp_challenges set attempts = ${attempts} where id = ${challenge.id}::uuid`;
    if (attempts >= challenge.max_attempts) {
      await lockOut(tx, request, {...challenge, attempts});
    } else {
      await audit(tx, request.tenant_id, SYSTEM, 'otp.failed', request.id, {attempts});
    }
    return false;
  }
  await tx`update access_lock.otp_challenges set verified_at = now() where id = ${challenge.id}::uuid`;
  await tx`update access_lock.unlock_requests set status = ${PRESENCE_VERIFYING} where id = ${request.id}::uuid`;
  await audit(tx, request.tenant_id, SYSTEM, 'otp.verified', request.id);
  return true;
}

async function lockOut(tx: Tx, request: RequestRow, challenge: ChallengeRow): Promise<void> {
  if (!challenge.locked_at) {
    await tx`update access_lock.otp_challenges set locked_at = now() where id = ${challenge.id}::uuid`;
  }
  if (request.status !== OTP_LOCKED_OUT) {
    await tx`update access_lock.unlock_requests set status = ${OTP_LOCKED_OUT} where id = ${request.id}::uuid`;
  }
  const message = `OTP challenge locked for request ${request.id}`;
  await tx`
    insert into access_lock.security_alerts (tenant_id, locker_id, severity, category, message)
    select ${request.tenant_id}::uuid, ${request.locker_id}::uuid, 'critical', 'otp_lockout', ${message}
     where not exists (select 1 from access_lock.security_alerts where category = 'otp_lockout' and message = ${message})`;
  await audit(tx, request.tenant_id, SYSTEM, 'otp.locked_out', request.id, {max_attempts: challenge.max_attempts});
}

// --- Signed grant issuance -----------------------------------------------------------------

export type IssueOutcome =
  | 'not_ready'       // not in presence_verifying, or a participant's presence is not fresh
  | 'already_issued'  // a grant for this request was already published
  | 'in_flight'       // another delivery attempt is still undecided
  | 'awaiting_retry'  // an earlier delivery failed; only an explicit OTP resubmit retries
  | 'published';

interface PendingAttempt {
  claims: GrantClaims;
}

/** Issues and publishes a signed grant once the OTP is verified and both participants have a
 * fresh presence session for the request.
 *
 * The attempt is recorded before publishing, so if the broker acknowledgement is lost but the
 * lock still actuates, its result event can be matched. A failed delivery leaves the request in
 * presence_verifying; heartbeats do not retry it on their own (`retryAfterFailure` false), so the
 * locker never opens later without the person resubmitting the code.
 * Throws GrantProviderUnavailable or GrantDeliveryFailed; the caller maps them to HTTP 503.
 */
export async function issueGrantIfReady(
  deps: Deps, tenantId: string, requestId: string, options: {retryAfterFailure: boolean},
): Promise<IssueOutcome> {
  const prepared = await withTenant<IssueOutcome | PendingAttempt>(deps.sql, tenantId, async tx => {
    const request = await lockRequest(tx, requestId);
    if (!request) return 'not_ready';
    if (request.status === TOKEN_ISSUED || request.status === ACTUATED) return 'already_issued';
    if (request.status !== PRESENCE_VERIFYING || !request.second_party_id) return 'not_ready';

    const sessions = await tx<{user_id: string; ble_session_id: string}[]>`
      select distinct on (user_id) user_id, ble_session_id from access_lock.presence_sessions
       where request_id = ${requestId}::uuid and ended_at is null
         and last_heartbeat_at >= now() - make_interval(secs => ${PRESENCE_FRESH_SECONDS})
       order by user_id, last_heartbeat_at desc`;
    const byUser = new Map(sessions.map(session => [session.user_id, session.ble_session_id]));
    const requesterSession = byUser.get(request.requester_id);
    const secondPartySession = byUser.get(request.second_party_id);
    if (!requesterSession || !secondPartySession) return 'not_ready';

    const attempts = await tx<{published: boolean; failed: boolean; recent: boolean}[]>`
      select published_at is not null as published, failed_at is not null as failed,
             issued_at > now() - make_interval(secs => ${GRANT_ATTEMPT_IN_FLIGHT_SECONDS}) as recent
        from access_lock.signed_unlock_grants where request_id = ${requestId}::uuid
       order by issued_at desc`;
    if (attempts.some(attempt => attempt.published)) return 'already_issued';
    const latest = attempts[0];
    if (latest && !latest.failed && latest.recent) return 'in_flight';
    if (latest && !options.retryAfterFailure) return 'awaiting_retry';
    if (!deps.signer || !deps.publisher) {
      throw new GrantProviderUnavailable('grant signing or delivery is not configured');
    }

    const issuedAt = Math.floor(Date.now() / 1000);
    const claims: GrantClaims = {
      grant_id: crypto.randomUUID(),
      request_id: requestId,
      tenant_id: request.tenant_id,
      locker_id: request.locker_id,
      // The lock checks each ID against the BLE sessions it currently holds.
      required_presence_ids: [requesterSession.toLowerCase(), secondPartySession.toLowerCase()],
      issued_at: issuedAt,
      expires_at: issuedAt + deps.config.grantTtlSeconds,
      key_id: deps.signer.keyId,
      nonce: toBase64Url(randomBytes(24)),
    };
    await tx`
      insert into access_lock.signed_unlock_grants (id, tenant_id, request_id, locker_id, key_id, nonce, issued_at, expires_at)
      values (${claims.grant_id}::uuid, ${claims.tenant_id}::uuid, ${requestId}::uuid, ${claims.locker_id}::uuid,
              ${claims.key_id}, ${claims.nonce}, to_timestamp(${claims.issued_at}), to_timestamp(${claims.expires_at}))`;
    return {claims};
  });
  if (typeof prepared === 'string') return prepared;
  const {claims} = prepared;

  try {
    const signature = await deps.signer!.sign(canonicalClaims(claims));
    await deps.publisher!.publish(claims.tenant_id, claims.locker_id, claims.grant_id, buildEnvelope(claims, signature));
  } catch (error) {
    const reason = error instanceof GrantDeliveryFailed ? error.reason : 'signing_failed';
    await withTenant(deps.sql, tenantId, async tx => {
      await tx`
        update access_lock.signed_unlock_grants set failed_at = now(), failure_reason = ${reason.slice(0, 64)}
         where id = ${claims.grant_id}::uuid and published_at is null and failed_at is null`;
      await audit(tx, tenantId, SYSTEM, 'unlock_grant.delivery_failed', requestId, {grant_id: claims.grant_id, reason});
    });
    // Metadata only: never the grant payload or its signature.
    console.warn(JSON.stringify({event: 'unlock_grant.delivery_failed', request_id: requestId, grant_id: claims.grant_id, reason}));
    if (error instanceof GrantDeliveryFailed) throw error;
    throw new GrantProviderUnavailable('grant signing failed');
  }

  await withTenant(deps.sql, tenantId, async tx => {
    const request = await lockRequest(tx, requestId);
    try {
      await tx`update access_lock.signed_unlock_grants set published_at = now() where id = ${claims.grant_id}::uuid and failed_at is null`;
    } catch (error) {
      // Another attempt was already published (only if this publish outlived the in-flight window).
      if (pgError(error)?.code !== '23505') throw error;
    }
    if (request?.status === PRESENCE_VERIFYING) {
      await tx`update access_lock.unlock_requests set status = ${TOKEN_ISSUED} where id = ${requestId}::uuid`;
      await audit(tx, tenantId, SYSTEM, 'unlock_grant.published', requestId, {grant_id: claims.grant_id, key_id: claims.key_id});
    }
  });
  return 'published';
}

// --- Lock results --------------------------------------------------------------------------

/** Applies the lock's verification result for a grant. Status reporting only: actuation authority
 * is the signed grant the lock verified. Unknown grants, or grants for another locker, are ignored. */
export async function recordLockGrantResult(
  sql: Sql, tenantId: string, lockerId: string, grantId: string, accepted: boolean, reason: string,
): Promise<string | null> {
  return withTenant(sql, tenantId, async tx => {
    const [grant] = await tx<{id: string; request_id: string; actuated_at: Date | null; in_flight: boolean}[]>`
      select id, request_id, actuated_at, published_at is null and failed_at is null as in_flight
        from access_lock.signed_unlock_grants
       where id = ${grantId}::uuid and locker_id = ${lockerId}::uuid for update`;
    if (!grant) return null;
    const request = await lockRequest(tx, grant.request_id);
    if (!request) return null;
    if (accepted) {
      if (!grant.actuated_at) {
        await tx`update access_lock.signed_unlock_grants set actuated_at = now() where id = ${grant.id}::uuid`;
      }
      if (request.status === PRESENCE_VERIFYING) {
        // The broker's acknowledgement was lost but the lock did receive the grant.
        await tx`update access_lock.unlock_requests set status = ${TOKEN_ISSUED} where id = ${request.id}::uuid`;
        request.status = TOKEN_ISSUED;
      }
      if (request.status === TOKEN_ISSUED) {
        await tx`update access_lock.unlock_requests set status = ${ACTUATED} where id = ${request.id}::uuid`;
        await audit(tx, tenantId, {type: 'device', id: lockerId}, 'unlock_grant.actuated', request.id, {grant_id: grant.id});
        return ACTUATED;
      }
      if (!grant.actuated_at) {
        // The lock opened for a request already closed (for example a delayed report): record it.
        await audit(tx, tenantId, {type: 'device', id: lockerId}, 'unlock_grant.actuated_after_close', request.id, {
          grant_id: grant.id, request_status: request.status,
        });
      }
      return request.status;
    }
    // The lock can answer before the publish is recorded; that grant has evidently arrived.
    if (request.status === PRESENCE_VERIFYING && grant.in_flight && !NON_TERMINAL_LOCK_REJECTIONS.has(reason)) {
      await tx`update access_lock.unlock_requests set status = ${TOKEN_ISSUED} where id = ${request.id}::uuid`;
      request.status = TOKEN_ISSUED;
    }
    if (request.status === TOKEN_ISSUED && !grant.actuated_at && !NON_TERMINAL_LOCK_REJECTIONS.has(reason)) {
      await tx`update access_lock.unlock_requests set status = ${ABORTED} where id = ${request.id}::uuid`;
      await audit(tx, tenantId, {type: 'device', id: lockerId}, 'unlock_grant.rejected_by_lock', request.id, {
        grant_id: grant.id, reason: reason.slice(0, 64),
      });
      return ABORTED;
    }
    return request.status;
  });
}

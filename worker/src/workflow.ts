/** Unlock request state machine. Mirrors the database trigger and docs/API_CONTRACT.md. */

export const PENDING_REVIEW = 'pending_review';
export const APPROVED_WAITING = 'approved_waiting_second_party';
export const PRESENCE_VERIFYING = 'presence_verifying';
export const TOKEN_ISSUED = 'token_issued';
export const ACTUATED = 'actuated';
export const REJECTED = 'rejected';
export const OTP_LOCKED_OUT = 'otp_locked_out';
export const EXPIRED = 'expired';
export const ABORTED = 'aborted';

/** Statuses that still hold the locker's single active-request slot. */
export const ACTIVE_STATUSES = [PENDING_REVIEW, APPROVED_WAITING, PRESENCE_VERIFYING, TOKEN_ISSUED] as const;

/** Presence heartbeats older than this do not count as being at the locker. */
export const PRESENCE_FRESH_SECONDS = 30;
/** How long a request stays open for review and completion. */
export const REQUEST_WINDOW_MINUTES = 10;
/** After a published grant expires, how long to wait for the lock's result before closing the
 * request as unconfirmed. */
export const GRANT_CONFIRMATION_GRACE_SECONDS = 15;
/** An undecided delivery attempt younger than this blocks a second, concurrent attempt. */
export const GRANT_ATTEMPT_IN_FLIGHT_SECONDS = 15;
/** Lock rejection reasons that do not end the request (QoS 1 can redeliver an accepted grant). */
export const NON_TERMINAL_LOCK_REJECTIONS = new Set(['replay']);

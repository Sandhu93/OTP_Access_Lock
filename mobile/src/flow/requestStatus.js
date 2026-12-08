// Maps a backend unlock-request status to what the app may show.
//
// Only `actuated` means the locker itself verified the signed grant and unlocked.
// `token_issued` means the broker accepted the grant for delivery; the locker has not
// confirmed it yet, so the app must never present that state as "unlocked".

const TERMINAL_FAILURE_STATUSES = ['rejected', 'expired', 'aborted', 'otp_locked_out'];
const APPROVED_STATUSES = ['approved_waiting_second_party', 'presence_verifying'];

function requestOutcome(status, previousStatus) {
  if (status === 'actuated') return {kind: 'success'};
  if (status === 'token_issued') return {kind: 'awaitingLock'};
  if (APPROVED_STATUSES.includes(status)) return {kind: 'approved'};
  if (!TERMINAL_FAILURE_STATUSES.includes(status)) return {kind: 'pending'};
  if (status === 'rejected') return {kind: 'failure', failureType: 'adminRejected'};
  if (status === 'otp_locked_out') return {kind: 'failure', failureType: 'otpLockedOut'};
  // The backend aborts a request only when the locker reports that it rejected the grant.
  if (status === 'aborted') return {kind: 'failure', failureType: 'lockRejected'};
  // A grant that was sent but never confirmed expires shortly after its own lifetime.
  if (previousStatus === 'token_issued') return {kind: 'failure', failureType: 'lockNotConfirmed'};
  return {kind: 'failure', failureType: 'requestExpired'};
}

module.exports = {requestOutcome};

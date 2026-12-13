// Maps Worker `error_code` values to messages a person at the locker can act on.
// Unknown codes fall back to the Worker's own `detail` text.

const FRIENDLY = {
  locker_busy: 'Another unlock request is already in progress for this locker. Only one person can start a request at a time. Wait for it to finish or expire (up to 10 minutes), or ask the administrator to reject it.',
  device_not_active: 'This phone has not been approved yet. Ask the administrator to approve this device on the dashboard, then try again.',
  identity_not_enrolled: 'This account is not enrolled for the locker. Ask the administrator to link your account.',
  device_reenrollment_requires_second_party: 'A different phone is already enrolled for this account. Ask the administrator to remove the old device entry, then sign in again.',
  device_enrollment_closed: 'This phone enrollment was rejected or revoked. Ask the administrator to remove it and try again.',
  eligible_second_party_required: 'The other person is not ready yet: they must be enrolled for this locker and have an approved phone. Ask the administrator to check.',
  second_party_selection_required: 'Choose who will confirm presence, then submit again.',
  second_party_not_eligible: 'That person cannot confirm this locker. Choose someone else.',
  session_expired: 'Your sign-in has expired. Sign in again.',
  not_authenticated: 'You are not signed in. Sign in again.',
  presence_required: 'Both people must be connected to the locker. Keep both phones connected and try again.',
  grant_delivery_failed: 'The unlock command could not be delivered to the locker, so it stays locked. Check that the locker is online, then enter the code again.',
  grant_provider_unavailable: 'Unlock authorization is temporarily unavailable. The locker stays locked; contact the administrator.',
  challenge_expired: 'The one-time code has expired. The first person must submit a new request.',
  request_not_approved: 'The administrator has not approved this request.',
  otp_locked_out: 'Too many incorrect codes. The request is locked and the administrator has been alerted.',
  otp_invalid: 'That code was not accepted. Check it and try again.',
};

function friendlyApiMessage(errorCode, detail, status) {
  if (errorCode && FRIENDLY[errorCode]) return FRIENDLY[errorCode];
  if (detail) return detail;
  if (status === 401) return 'You are not signed in. Sign in again.';
  if (status === 403) return 'This phone or account is not allowed to do that. Check that the device is approved.';
  return `Access Lock API request failed (${status})`;
}

module.exports = {FRIENDLY, friendlyApiMessage};

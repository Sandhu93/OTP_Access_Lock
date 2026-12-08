const test = require('node:test');
const assert = require('node:assert/strict');

const {requestOutcome} = require('../src/flow/requestStatus');

test('only an actuated request is shown as unlocked', () => {
  assert.deepEqual(requestOutcome('actuated'), {kind: 'success'});
  assert.deepEqual(requestOutcome('token_issued'), {kind: 'awaitingLock'});
});

test('approved and verifying requests keep waiting', () => {
  assert.deepEqual(requestOutcome('approved_waiting_second_party'), {kind: 'approved'});
  assert.deepEqual(requestOutcome('presence_verifying'), {kind: 'approved'});
  assert.deepEqual(requestOutcome('pending_review'), {kind: 'pending'});
});

test('a locker rejection is reported as a locker failure', () => {
  assert.deepEqual(requestOutcome('aborted', 'token_issued'), {kind: 'failure', failureType: 'lockRejected'});
});

test('an expired grant that was never confirmed is distinguished from an expired request', () => {
  assert.deepEqual(requestOutcome('expired', 'token_issued'), {kind: 'failure', failureType: 'lockNotConfirmed'});
  assert.deepEqual(requestOutcome('expired', 'approved_waiting_second_party'), {kind: 'failure', failureType: 'requestExpired'});
});

test('administrator rejection and OTP lockout keep their own failure copy', () => {
  assert.deepEqual(requestOutcome('rejected'), {kind: 'failure', failureType: 'adminRejected'});
  assert.deepEqual(requestOutcome('otp_locked_out'), {kind: 'failure', failureType: 'otpLockedOut'});
});

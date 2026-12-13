# Access Lock Backend API Contract

Status: **local integration profile connected / production providers not yet approved**.

Implementations: the Cloudflare Worker in `worker/` (Supabase Auth + Supabase Postgres) is the
hosted implementation; the Django backend in `backend/` is the original local profile. Where they
differ, this document describes the Worker and notes the Django behavior. See `worker/README.md`.

The backend is the authorization source of truth. The admin dashboard and mobile app are clients;
neither client may approve, issue an OTP, or decide that a lock should actuate.

Request reads normalize an expired active request to the terminal `expired` state before returning
it. Mobile approved-request lists and presence creation must never make an expired request
actionable. OTP challenge retrieval and verification require the parent request to remain in
`approved_waiting_second_party`; an expired, rejected, locked, or otherwise stale challenge is
rejected without returning the OTP. Error responses include a machine-readable `error_code` so
clients can distinguish approval, expiry, and OTP lockout states.

## Service boundaries

- `admin/v1` — tenant-scoped dashboard operations for admins.
- `mobile/v1` — authenticated user/device operations from the mobile application.
- `device/v1` — lock telemetry, presence events, and signed-grant delivery through the MQTT gateway.
- `audit/v1` — read-only, tenant-scoped audit and security events.

All production routes require authenticated identity and explicit tenant membership. A development
tenant header must never be accepted in a production deployment.

## Authentication mode

**Worker:** every route except `/healthz` and `/api/v1/auth/config` requires a Supabase Auth access
token (`Authorization: Bearer ...`), verified against the project's published signing keys
(issuer `<SUPABASE_URL>/auth/v1`, audience `authenticated`). `GET /api/v1/auth/config` returns
`{"mode": "supabase"}`. Mobile callers must be linked to an active enrolled user; dashboard callers
need an active tenant membership, and send `X-Tenant-ID` when they belong to several tenants. With
`REQUIRE_ADMIN_MFA=true`, admin routes require an MFA session (`aal2`). There are no cookies, so no
CSRF endpoint, and CORS allows only the configured dashboard origins.

**Django:** `GET /api/v1/auth/config` returns the configured mode (`oidc` or `password_demo`). OIDC remains the
default. The temporary password mode is enabled only by setting `AUTH_MODE=password_demo` and
providing `DEMO_AUTH_SIGNING_KEY` through a secret manager; it is not production authentication.
Dashboard password sign-in creates a Django session and requires CSRF protection. Mobile password
sign-in requires an active tenant, active enrolled employee ID, and a provisioned account; it returns
a no-store bearer token with a maximum one-hour lifetime (default 15 minutes). Password login is
throttled. Mobile bearer requests re-check account/enrollment status, and all existing device and
tenant authorization checks still apply.

```text
POST /api/v1/auth/password-login  # dashboard only, password_demo mode
POST /api/v1/auth/mobile-login   # mobile only, password_demo mode
GET  /api/v1/auth/me
GET  /api/v1/auth/csrf
POST /api/v1/auth/logout
```

Set demo account passwords interactively with `python manage.py set_demo_password`; never pass
passwords as command-line arguments or commit them.

## Admin endpoints

```text
GET    /api/v1/admin/overview
GET    /api/v1/admin/unlock-requests
GET    /api/v1/admin/unlock-requests/{request_id}
POST   /api/v1/admin/unlock-requests/{request_id}/approve
POST   /api/v1/admin/unlock-requests/{request_id}/reject
GET    /api/v1/admin/sites
POST   /api/v1/admin/sites
GET    /api/v1/admin/lockers
POST   /api/v1/admin/lockers
PATCH  /api/v1/admin/lockers/{locker_id}
GET    /api/v1/admin/users
POST   /api/v1/admin/users
POST   /api/v1/admin/users/{user_id}/revoke
GET    /api/v1/admin/devices
POST   /api/v1/admin/devices/{device_id}/approve
POST   /api/v1/admin/devices/{device_id}/reject
POST   /api/v1/admin/devices/{device_id}/revoke
POST   /api/v1/admin/enrollments
POST   /api/v1/admin/enrollments/{enrollment_id}/revoke
GET    /api/v1/admin/audit-events
GET    /api/v1/admin/alerts
```

Approval requires a reason note. The response contains the request state and OTP delivery status,
never the OTP value. Approval creates a single-use, one-minute OTP challenge for the eligible
second party. The dashboard must not display or transport the OTP.

`reject` also ends a request that is already approved but has no grant issued yet
(`approved_waiting_second_party` or `presence_verifying`): it becomes `aborted` and the audit log
records `unlock_request.cancelled` with the reason. Once a grant is issued the request cannot be
cancelled (`409 request_not_pending`).

## Mobile endpoints

```text
POST   /api/v1/mobile/presence-sessions
PATCH  /api/v1/mobile/presence-sessions/{session_id}/heartbeat
DELETE /api/v1/mobile/presence-sessions/{session_id}
POST   /api/v1/mobile/devices/register
GET    /api/v1/mobile/devices/{device_id}/enrollment-status
GET    /api/v1/mobile/eligible-second-parties?locker_id={locker_id}
POST   /api/v1/mobile/unlock-requests
GET    /api/v1/mobile/unlock-requests
GET    /api/v1/mobile/unlock-requests/{request_id}
GET    /api/v1/mobile/otp-challenges/{challenge_id}
POST   /api/v1/mobile/otp-challenges/{challenge_id}/verify
```

The OIDC profile validates OIDC bearer tokens and supports device registration, unlock-request
creation, participant presence sessions, heartbeats, and OTP verification. In password-demo mode,
mobile sign-in instead uses short-lived backend-issued bearer tokens. Mobile requests after
registration must send the active `X-Device-ID`; revoked devices are rejected. The challenge GET
decrypts the backend envelope only for the authenticated second-party device and returns the OTP to
that mobile client over the authenticated TLS API. It never appears in FCM metadata, the dashboard,
or backend logs.

The eligible-second-parties endpoint returns only other active users in the caller's tenant
who are enrolled for the requested locker and have an active device. The locker ID is tenant-scoped;
a caller without enrollment is denied.

The backend verifies the authenticated device identity, locker enrollment, active BLE/presence
session, request state, OTP hash, expiry, and retry count before issuing any signed grant.

In production mode, first-time mobile registration creates a tenant/user-bound `pending` device and
returns HTTP 202; the mobile app polls only that device's enrollment status using its authenticated
identity. Tenant owners/admins can approve or reject a pending first-time device with a required
reason, and the decision is audit logged. Operators cannot approve device identities. The app
proceeds only after the API reports `active`. A user's second distinct device is not eligible for
this admin-only first-enrollment flow: replacement/re-enrollment needs the separate second-party
ceremony described in `SECURITY_RULES.md`, which remains unimplemented and fails closed. Explicit
local `DEV_MODE` retains its clearly marked auto-enrollment behavior for local demonstration only.

The mobile unlock-request response includes `presence_session_id` for the requester-created
backend presence session. The requester must PATCH that session's heartbeat while the request is
active; local BLE heartbeats do not update the backend freshness timestamp.

After OTP verification and confirmation of the required fresh presence sessions, the local
integration profile creates a short-lived ES256 grant and publishes it to the lock's MQTT command
topic. The grant is an envelope containing the grant claims, `algorithm: ES256`, and a base64url
signature. The dashboard receives only request state and delivery status; it never receives the
OTP, grant signature, or raw MQTT command. The ESP32 validates the envelope, device and tenant
binding, request and expiry fields, nonce freshness, and every required BLE presence identifier
before allowing the actuator callback.

## Broker endpoint (Worker)

`POST /api/v1/broker/lock-events` takes `{"topic": "locks/{tenant}/{locker}/events", "payload": ...}`
from the MQTT broker's rule engine, with `Authorization: Bearer <LOCK_EVENT_SECRET>`. The payload
is the lock's event, as JSON text or an object. It answers `{"recorded": true|false}`; 400 for any
other topic, 401 for a wrong secret and 503 when no secret of 32 or more characters is configured.
It only reports status and can never issue a grant. A rejection that arrives while the publish is
still being recorded ends the request as `aborted`; an actuation reported for an already closed
request is audited as `unlock_grant.actuated_after_close`.

## State machine

```text
PENDING_REVIEW -> REJECTED
PENDING_REVIEW -> APPROVED_WAITING_SECOND_PARTY
APPROVED_WAITING_SECOND_PARTY -> OTP_LOCKED_OUT
APPROVED_WAITING_SECOND_PARTY -> EXPIRED
APPROVED_WAITING_SECOND_PARTY -> PRESENCE_VERIFYING
PRESENCE_VERIFYING -> TOKEN_ISSUED
PRESENCE_VERIFYING -> ABORTED
TOKEN_ISSUED -> ACTUATED
TOKEN_ISSUED -> EXPIRED
```

`TOKEN_ISSUED` means the MQTT broker acknowledged the signed grant for the lock's command topic;
it does not mean the lock opened. `ACTUATED` is set only when the lock reports
`unlock_grant_accepted` for that grant, and `ABORTED` when it reports a rejection (see
`DEVICE_MQTT_PROTOCOL.md`). If the lock reports nothing, the request moves to `EXPIRED` 15 seconds
after the grant's own expiry. Clients must show "unlocked" only for `ACTUATED`.

If signing or MQTT delivery fails, OTP verification and heartbeat routes return HTTP 503 with
`error_code` `grant_delivery_failed` (broker did not accept the grant, or the lock is offline) or
`grant_provider_unavailable` (signer not configured). In either case the same code can be
resubmitted while the request is open, and no attempt is consumed:

- **Worker:** the OTP stays verified and the request stays `presence_verifying`. Resubmitting the
  same code retries delivery (a different code is rejected without counting an attempt). Presence
  heartbeats issue a grant only if none was attempted yet, so a failed delivery is never retried
  without the person acting. Each delivery attempt is recorded before it is published, so a lock
  result can be matched even if the broker's acknowledgement was lost; at most one grant per
  request is ever recorded as published.
- **Django:** the OTP verification is rolled back with the failed grant.

Only one request per locker can be in progress (`pending_review` through `token_issued`): either
enrolled person may initiate, but a second request while one is open returns HTTP 409
`locker_busy`. Stale requests are expired first, so a timed-out request never blocks the locker.

Every transition is transactional, idempotent where appropriate, tenant-scoped, and recorded in
the audit log. OTP verification and attempt increments must use a database row lock or equivalent
atomic update.

## Provider status

The local Docker profile includes Keycloak, Mosquitto mTLS, an FCM HTTP v1 adapter, and an explicit
development signing adapter. The FCM message is only a wake-up event; it carries a challenge ID
and expiry, never the OTP. The hosted demo uses a separate continuous Cloud Run worker pool for the
EMQX subscriber; the API container itself serves HTTP only. Production requires an approved
OIDC/MFA provider, cloud KMS/HSM, managed per-lock MQTT certificate lifecycle, and provider
integration tests.

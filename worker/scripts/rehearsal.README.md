# Demo rehearsal (no phones, no hardware)

`rehearsal.mjs` runs the whole unlock flow against the **deployed** Worker and the real EMQX broker.
It plays the admin, Person A, Person B and **the lock itself** (an MQTT client named
`rehearsal-lock-<random>`, never the real `lock-demo`). It verifies the grant exactly like
`src/grant_verifier.c` (signature over the received claims, key ID, tenant/locker, 30 s skew, 120 s
lifetime, both BLE session IDs) and reports the result on the events topic in the firmware's JSON.

**The real lock must be OFF while it runs.** The Worker publishes a genuine signed grant to the
lock's command topic; a powered lock subscribed to it would fire its relay. The script refuses to run
without `--i-know-the-real-lock-is-off`, and, before anything is created, listens for the real
lock's 30 s heartbeat on the telemetry topic and stops if it hears one (`--allow-real-lock` skips
that and lets the real lock receive the grant).

## Run

From `worker/` (Node 20+; `npm install` once, it needs the `mqtt` dev dependency):

```powershell
$env:WORKER_URL = 'https://access-lock-api.<account>.workers.dev'
node scripts/rehearsal.mjs --i-know-the-real-lock-is-off
```

Anything not set in the environment is asked for (secrets with echo off): the three account
passwords (Enter = same as the previous one) and the MQTT password. The Supabase URL and publishable
key come from `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY`, else `NEXT_PUBLIC_*`, else
`dashboard/.env.local`. Tenant/locker IDs, the lock's public key and the default MQTT URL/user come
from `include/demo_device_config.h` (its passwords are never read). Other variables: see
`node scripts/rehearsal.mjs --help`. Takes about 40 s (30 s of it is the real-lock listen).

It creates real rows: it enrols a test device per account (a stable fingerprint, reused on re-runs,
approved through the admin API if pending; an account that already has an active device uses that
one) and one unlock request, which ends `actuated`.

## Expected output

One line per step with timing, ending in `PASS ... "actuated"`. The negative checks must show
`409 locker_busy` for the second request and `HTTP 400 otp_invalid ... no grant sent` for the wrong
code (that costs one of the two OTP attempts; the correct code still works). Exit code 0 = PASS,
1 = FAIL, 2 = could not start.

## Reading a failure

Each failed step prints `what happened` (HTTP status, `error_code`, the Worker's `detail`) and
`likely cause`. By step:

| Failing step | Usually means |
|---|---|
| Worker reachable | wrong `WORKER_URL`, Worker not deployed; PC clock more than 20 s off the Worker's |
| Lock connects to the broker | wrong `MQTT_URL`/credentials, port 8883 blocked, or the EMQX ACL denies the user subscribing to `.../commands` |
| Sign in | wrong password/email, wrong publishable key, Supabase project paused |
| `GET /auth/me` | 401: Worker's `SUPABASE_URL` differs or JWKS unavailable; 500/503: Hyperdrive or database not working, missing secrets (`npx wrangler tail`); 403 `mfa_required`: set `REQUIRE_ADMIN_MFA=false` |
| Locker exists / tenant | `DEMO_TENANT_ID`/`DEMO_LOCKER_ID` in the firmware header are not the rows in Supabase |
| Register device | `identity_not_enrolled` (account not enrolled), `device_enrollment_closed` (device rejected before) |
| Eligible second party | Person B not enrolled on the locker, or has no active device |
| Create request | `locker_busy`: an earlier request is still open (frees itself in up to 10 min) |
| Approve | admin role is not owner/admin; OTP secrets missing |
| Fetch OTP | `presence_required` (stale heartbeat), 503 envelope unavailable (`OTP_ENCRYPTION_KEY` changed) |
| Submit correct OTP | 503 `grant_provider_unavailable`: signing key or EMQX secrets missing; 503 `grant_delivery_failed`: EMQX REST refused or no subscriber (`wrangler tail` shows the reason) |
| Lock verifies the grant | the lock's own verdict: `wrong_device` = key ID/tenant/locker mismatch (Worker `GRANT_SIGNING_KEY_ID` vs `DEMO_SIGNING_KEY_ID`), `bad_signature` = Worker private key is not the pair of the header's public key, `expired` = clock/TTL, `presence` = wrong BLE IDs |
| Request becomes actuated | the lock accepted the grant but the event never reached the Worker: check the EMQX rule on `locks/+/+/events`, its HTTP action URL, and that its `Authorization: Bearer` equals the Worker's `LOCK_EVENT_SECRET` |

If a run fails after the request is approved, the request keeps the locker busy until it expires
(about 3 minutes while waiting for the OTP, about a minute after a published but unconfirmed grant,
up to 10 minutes otherwise). Wait before starting the real demo.

A PASS does not cover BLE, the ESP32 itself (its NTP clock, TLS to EMQX, the relay) or the phone UI.

## Self-tests (no network, no secrets)

```powershell
node scripts/rehearsal-selftest.mjs                                              # parser + verifier + Worker cross-check
node --experimental-transform-types scripts/rehearsal-e2e-mock.mjs               # whole script against local fakes
```

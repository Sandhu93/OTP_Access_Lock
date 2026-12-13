# Access Lock API (Cloudflare Worker)

This Worker is the authorization source of truth. It replaces the Django backend and serves the same
`/api/v1/mobile/...` and `/api/v1/admin/...` contract (see `docs/API_CONTRACT.md`).

- **Sign-in:** Supabase Auth access tokens, checked against the project's published signing keys.
- **Data:** Supabase Postgres, reached through Cloudflare Hyperdrive. The Worker connects as the
  `access_lock_api` role and sets the tenant on every transaction, and row-level security
  enforces it.

```text
src/index.ts          entry point: builds dependencies per request
src/app.ts            CORS, routing, error mapping (never leaks internal errors)
src/routes/mobile.ts  app endpoints (devices, requests, presence, OTP)
src/routes/admin.ts   dashboard endpoints (overview, reviews, inventory, audit)
src/services.ts       unlock workflow: expiry, approval, OTP checks, grant issuance, lock results
src/otp.ts            OTP generation, keyed hashing, AES-GCM envelope
src/grants.ts         grant claims and envelope (byte-compatible with the lock firmware)
src/providers.ts      ES256 signer and EMQX HTTP publisher
src/routes/broker.ts  lock results forwarded by an EMQX rule (and the shared handler)
src/lock-events.ts    pulls lock results from the broker on status polls
src/auth.ts           Supabase token verification
src/db.ts             postgres.js connection and tenant transactions
```

**Status (phase 3):** grant signing, MQTT delivery and lock results are implemented and tested
locally; none of it has run on Cloudflare or EMQX yet. `docs/DEMO_RUNBOOK.md` is the step-by-step
checklist for the demo; this file is the reference. Until every setting below is present, a correct OTP
is accepted but grant issuance fails closed with `503 grant_provider_unavailable`. Telemetry (the
locker's online status) and the scheduled cleanup are not implemented (phase 4).

## One-time setup

Use PowerShell in `worker/`:

```powershell
npm install
npx wrangler login
```

### 1. Hyperdrive (the database connection)

Supabase's certificate is not publicly trusted, so the Worker cannot connect to it directly.
Hyperdrive connects for it. Hyperdrive is included in the Workers free plan (100,000 queries a day).

1. In Supabase, go to **Database → Settings → SSL Configuration → Download certificate**. Save the
   file as `prod-ca.crt` outside the repo.
2. Upload it so that Hyperdrive verifies Supabase's identity, not just encrypts the connection:
   ```powershell
   npx wrangler cert upload certificate-authority --ca-cert C:\path\to\prod-ca.crt --name supabase-ca
   ```
   Note the certificate ID it prints.
3. In Supabase, open **Connect → Session pooler**. Note the host, for example
   `aws-0-<region>.pooler.supabase.com`. Then create the Hyperdrive config, typing the
   `access_lock_api` password at the prompt:
   ```powershell
   $secure = Read-Host 'access_lock_api password' -AsSecureString
   $pw = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
   npx wrangler hyperdrive create access-lock-db `
     --host <pooler-host> --port 5432 --database postgres `
     --user access_lock_api.ivtaaeamrnzxphftnpjy --password $pw `
     --ca-certificate-id <certificate-id> --sslmode verify-full `
     --caching-disabled --binding HYPERDRIVE --update-config
   Remove-Variable pw, secure
   ```
   - `--caching-disabled` is required. Hyperdrive otherwise caches read queries for up to a
     minute, so a revoked person or admin could keep access that long.
   - If creation fails with a host-name mismatch, use `--sslmode verify-ca` instead. That still
     checks the certificate was issued by Supabase.
   - `--update-config` writes the new ID into `wrangler.jsonc`. The ID is not a secret; commit it.

### 2. Deploy

```powershell
npm run deploy
```

Deploy before you set secrets: `wrangler secret put` on a Worker that does not exist yet asks a
yes/no question, which would swallow a piped secret. Until the secrets exist the Worker answers
`503 not_configured`, which is expected.

Wrangler prints the Worker URL, for example `https://access-lock-api.<account>.workers.dev`. Then:

- Use that URL as `NEXT_PUBLIC_API_BASE_URL` for the dashboard and as the app's API base URL.
- Add the dashboard's Pages origin to `ALLOWED_ORIGINS` in `wrangler.jsonc` (phase 5).

The Workers free plan allows 100,000 requests a day.

### 3. Secrets

Each OTP key is 32 random bytes, generated and sent straight to Cloudflare without being displayed:

```powershell
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put OTP_HASH_PEPPER
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put OTP_ENCRYPTION_KEY
```

- `OTP_HASH_PEPPER` keeps OTP hashes useless without the Worker. Changing it invalidates any OTP
  that is in progress.
- `OTP_ENCRYPTION_KEY` encrypts the OTP envelope that the second party's app retrieves.

### 4. Broker (EMQX Serverless)

On the deployment's overview page, create an API key and note the API endpoint
(the **REST API** address shown there; it looks like `https://<host>:8443/api/v5`, and the Worker
adds `/publish` to it). Enter each value at the prompt:

```powershell
npx wrangler secret put EMQX_API_URL
npx wrangler secret put EMQX_APP_ID
npx wrangler secret put EMQX_APP_SECRET
```

Make a random lock-event secret of at least 32 characters, keep it in your password manager, and
store it with `npx wrangler secret put LOCK_EVENT_SECRET`.

Under **Access Control → Authorization**, let the lock's MQTT user subscribe only to
`locks/<tenant>/<locker>/commands` and publish only to its own `telemetry` and `events` topics, and
deny everything else to every client. Two things depend on this: a grant counts as delivered when
*any* subscriber receives it, and a lock result is trusted because of the topic it arrives on.

### Grant delivery over MQTT (use this if the EMQX REST API answers 403)

The Worker can publish the signed grant straight to the broker over MQTT 5 with TLS (a Cloudflare
Workers TCP socket to the broker's `8883` listener; the platform verifies the broker certificate)
instead of calling the REST API. Set three secrets, each at the hidden prompt:

```powershell
npx wrangler secret put MQTT_BROKER_URL   # mqtts://d9665f16.ala.asia-southeast1.emqxsl.com:8883
npx wrangler secret put MQTT_USERNAME
npx wrangler secret put MQTT_PASSWORD
```

- `MQTT_BROKER_URL` must start with `mqtts://`; any other scheme is refused.
- The user may be the same one the lock uses, or a new one created under **Access Control ->
  Authentication** (preferred, so the Worker's access can be revoked on its own). It needs permission
  to publish to `locks/<tenant>/<locker>/commands`, and to nothing else.
- When all three exist the MQTT publisher is used and the `EMQX_API_*` values are ignored. If any of the
  three is missing the Worker falls back to the REST API when that is fully configured, and otherwise
  grant issuing fails closed (`grant_provider_unavailable`).
- Delivery counts only when the broker returns a PUBACK with success. "No matching subscribers"
  (the lock is offline) is reported as `grant_delivery_failed`, as with the REST API.

### 5. Lock results

In EMQX **Data Integration**, create an HTTP Server connector for the Worker URL, then a rule:

```sql
SELECT topic, payload FROM "locks/+/+/events"
```

with an HTTP action:

- `POST` to path `/api/v1/broker/lock-events`
- headers `Content-Type: application/json` and `Authorization: Bearer <lock-event secret>`
- body `{"topic":"${topic}","payload":${payload}}`

Without this rule (or the pull below) a request stays at "waiting for the locker" and then expires.

### Lock confirmation without an EMQX rule

The rule above is optional when the Worker has the three `MQTT_*` settings. A Worker cannot keep an
MQTT connection open, so the app's status poll fetches the lock's verdict itself:

- `GET /api/v1/mobile/unlock-requests/:id` checks the request. Only if it is `token_issued` (the grant
  is out and the lock has not reported yet) does the Worker open a short MQTT 5 connection with the
  fixed client id `worker-events`, clean start off and a session expiry of 3600 s, and subscribe to
  `locks/+/+/events` at QoS 1. The broker keeps that session, so events published between polls are
  queued and delivered on the next connect.
- Each event goes through the same code as the webhook (`processLockEvent` in
  `src/routes/broker.ts`, which calls `recordLockGrantResult`). The broker's PUBACK is sent only after
  the event is recorded, so a failure means the broker redelivers it on the next poll. The pull ends
  after 400 ms without traffic or 2.5 s in total, then the request is reloaded and returned, now
  `actuated` or `aborted` if the lock's report was waiting.
- Per isolate there is at most one pull at a time (concurrent polls share it) and a new one starts
  no sooner than 1.5 s after the last. A failing pull never fails the poll; it logs
  `lock_events.pull_failed` with the error name and a fixed reason code (`broker_auth`,
  `broker_subscribe_refused`, `broker_timeout`, ...), never a payload or a credential.
- Both paths are idempotent: with the EMQX rule on as well, whichever reaches the Worker first wins and
  the other changes nothing. Neither can open the lock; they only report what the lock said.
- The broker user in `MQTT_USERNAME` must be allowed to **subscribe** to `locks/+/+/events` in addition
  to publishing to `locks/<tenant>/<locker>/commands`. A refused subscription shows up as
  `broker_subscribe_refused`.
- The subscription belongs to the persistent session. The first pull (or the first one after an hour
  without any) creates it, and events published before that are not queued. If the very first unlock
  after a long idle period stays at "waiting for the locker", that is why; the next one works.
- Two Worker isolates polling at the same moment take the session over from each other (the broker
  sends DISCONNECT 0x8E to the older one). That is handled quietly and nothing is lost, because
  unacknowledged messages stay in the session.

### 6. Grant signing key and lock firmware

From `worker/`, with the lock's `include/demo_device_config.h` present:

```powershell
node scripts/setup-grant-key.mjs --probe
```

The script makes a P-256 key pair, stores the private key as a Worker secret without showing or
saving it, writes the public key and key ID into the firmware header, and waits. Build and flash
the firmware, then press Enter to send one signed probe. The probe names BLE sessions that do not
exist, so it cannot open the lock; the serial log should show
`grant verification result=presence`. Any other result means the lock does not yet trust the key,
or its tenant, locker or clock differs.

If Cloudflare is not available, `node scripts/setup-grant-key.mjs --local` keeps the private key in
`worker/.dev.vars` (gitignored) for `npm run dev` instead of storing it in Cloudflare.

## Running locally

1. Copy `.dev.vars.example` to `.dev.vars`. It is gitignored. A local copy with random local-only
   keys already exists if you set up phase 2 with Claude. Never reuse local keys in production.
2. Point the Hyperdrive binding at a database for this terminal session, then start the Worker:
   ```powershell
   $env:CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = 'postgres://access_lock_api.ivtaaeamrnzxphftnpjy:<password>@<pooler-host>:5432/postgres?sslmode=require'
   npm run dev          # http://127.0.0.1:8787
   ```
   - If the local runtime refuses Supabase's certificate, use `npx wrangler dev --remote`
     instead. It runs on Cloudflare with the real Hyperdrive config and is still free.
   - You can also use a fully local database (`npx supabase start`, or
     `supabase/tests/serve_test_db.py`) with its own connection string.

Then set `NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:8787` in `dashboard/.env.local`.

## Tests

The tests drive the real request handler against a real Postgres:

- Each test gets a fresh copy of the migrated database.
- Tokens are signed like Supabase's.
- The grant signer and publisher are stand-ins.

They need Python with `supabase/tests/requirements.txt` installed, because the throwaway Postgres
comes from `pgserver`. Run them from a terminal whose path uses an uppercase drive letter
(`D:\...`). With a lowercase `d:` Node loads Vitest twice and every suite fails with "failed to find
the runner".

```powershell
pip install -r ..\supabase\tests\requirements.txt
$env:ACCESS_LOCK_TEST_PYTHON = 'python'   # or the full path to that interpreter
npm test
npm run typecheck
```

## Differences from the Django API

| Area | Django | Worker |
|---|---|---|
| Sign-in | Keycloak OIDC, or password demo | Supabase Auth bearer tokens. `GET /api/v1/auth/config` returns `{"mode": "supabase"}`. There are no session cookies, so there is no CSRF endpoint. |
| OTP storage | scrypt hash, Fernet envelope | HMAC-SHA256 with a per-challenge salt and a Worker-only pepper, plus an AES-256-GCM envelope bound to the challenge ID (WebCrypto has no scrypt) |
| OTP challenge IDs | integers | UUIDs |
| Failed grant delivery | The OTP verification was rolled back | The OTP stays verified and the request stays `presence_verifying`. Resubmitting the same code retries delivery and uses no attempt. Heartbeats never retry a failed delivery on their own, so the locker never opens later without the person acting. |
| Grant records | Saved after a successful publish | Saved before publishing, so the lock's result can still be matched if the broker's acknowledgement is lost |
| Second request on a busy locker | Allowed | `409 locker_busy`: one initiator at a time per locker. A request that no one finishes ends by itself (10 minutes, or when its OTP expires). An admin can end it sooner with the reject endpoint, which now also cancels a request that is approved but has no grant yet (it becomes `aborted`). |
| Revoking a person | Status change only | Their open requests are also ended |
| Dashboard OTP reveal (`demo-otp`) | Available in password-demo mode | Always `404` |
| Admin MFA | Keycloak policy | Set `REQUIRE_ADMIN_MFA=true` to require a Supabase MFA session (`aal2`) |
| Not yet ported | — | Creating or editing sites, lockers, users, enrollments and policies (the dashboard does not call them); `auth/logout` (the dashboard signs out with supabase-js) |

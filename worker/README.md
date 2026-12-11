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
src/auth.ts           Supabase token verification
src/db.ts             postgres.js connection and tenant transactions
```

**Status (phase 2):** signing and MQTT delivery are not wired yet (phase 3). Until then, a correct
OTP is accepted, but grant issuance fails closed with `503 grant_provider_unavailable`. The lock
event webhook and the scheduled cleanup come in phase 4.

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

### 2. Secrets

Each OTP key is 32 random bytes, generated and sent straight to Cloudflare without being displayed:

```powershell
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put OTP_HASH_PEPPER
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put OTP_ENCRYPTION_KEY
```

- `OTP_HASH_PEPPER` keeps OTP hashes useless without the Worker. Changing it invalidates any OTP
  that is in progress.
- `OTP_ENCRYPTION_KEY` encrypts the OTP envelope that the second party's app retrieves.

Phase 3 adds the grant signing key and the EMQX credentials the same way.

### 3. Deploy

```powershell
npm run deploy
```

Wrangler prints the Worker URL, for example `https://access-lock-api.<account>.workers.dev`. Then:

- Use that URL as `NEXT_PUBLIC_API_BASE_URL` for the dashboard and as the app's API base URL.
- Add the dashboard's Pages origin to `ALLOWED_ORIGINS` in `wrangler.jsonc` (phase 5).

The Workers free plan allows 100,000 requests a day.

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
| Second request on a busy locker | Allowed | `409 locker_busy`: one initiator at a time per locker |
| Revoking a person | Status change only | Their open requests are also ended |
| Dashboard OTP reveal (`demo-otp`) | Available in password-demo mode | Always `404` |
| Admin MFA | Keycloak policy | Set `REQUIRE_ADMIN_MFA=true` to require a Supabase MFA session (`aal2`) |
| Not yet ported | — | Creating or editing sites, lockers, users, enrollments and policies (the dashboard does not call them); `auth/logout` (the dashboard signs out with supabase-js) |

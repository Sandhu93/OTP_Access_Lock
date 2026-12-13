# Dashboard demo runbook

The dashboard signs in with Supabase Auth (email + password) and calls the Cloudflare Worker
with `Authorization: Bearer <access token>` and `X-Tenant-ID`. No cookies, no CSRF.
Demo admin: `admin@example.com` (owner of "Northstar Bank"); the password is not stored in the repo.

## Environment variables (all `NEXT_PUBLIC_*`, baked in at build time)

| Variable | Value |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | `https://ivtaaeamrnzxphftnpjy.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | the project's publishable key (public by design; never the secret/service_role key) |
| `NEXT_PUBLIC_API_BASE_URL` | the Worker origin, no trailing slash |

`dashboard/.env.local` (gitignored) already holds the first two. For `npm run dev` the API URL
defaults to `http://127.0.0.1:8787` when unset; a production build has no default, so set it.

## Local development

```powershell
# terminal 1: the Worker (needs worker/.dev.vars, see worker/README.md)
Set-Location 'D:\ProgramData\React_native\AccessControlLock\worker'
npx wrangler dev            # http://127.0.0.1:8787

# terminal 2: the dashboard
Set-Location 'D:\ProgramData\React_native\AccessControlLock\dashboard'
npm install                 # first time only
npm run dev                 # http://localhost:3000
```

Open http://localhost:3000 (or http://127.0.0.1:3000); both origins are already in the Worker's
`ALLOWED_ORIGINS` (worker/wrangler.jsonc). To use the deployed Worker instead, put its URL in
`.env.local` as `NEXT_PUBLIC_API_BASE_URL=https://<worker>.<account>.workers.dev` and restart `npm run dev`.

## Cloudflare Pages deploy (static export to `dashboard/out`)

Build locally with the variables set, then upload `out`:

```powershell
Set-Location 'D:\ProgramData\React_native\AccessControlLock\dashboard'
$env:NEXT_PUBLIC_API_BASE_URL = 'https://<worker>.<account>.workers.dev'
# NEXT_PUBLIC_SUPABASE_URL / _PUBLISHABLE_KEY come from .env.local, or set them the same way
npm run typecheck
npm run build
npx wrangler pages deploy out --project-name access-lock-dashboard
```

(If Pages builds from git instead, set the three variables under Settings > Variables and
Secrets > Build, build command `npm run build`, output directory `out`, root `dashboard`.)

Then add the Pages origin (e.g. `https://access-lock-dashboard.pages.dev`) to `ALLOWED_ORIGINS`
in worker/wrangler.jsonc (comma separated) and redeploy the Worker (`npx wrangler deploy`).
Without that the browser blocks every API call and the login page says the API is unreachable.

## Demo flow

1. Sign in. A wrong password, an unreachable API, and a non-admin account each show a distinct message.
2. People & devices: a phone that just enrolled shows as `pending`; click "Approve device"
   (reason prefilled "Approved for demo"). Phones must be approved before they can request or verify.
3. Access requests: the list polls every 3 s, so a new request appears on its own. Open it, keep
   or edit the decision note (3 to 500 characters), then Approve or Reject.
4. The dashboard never shows the OTP; the Worker delivers it to the second party's phone.

## Checks

```powershell
npm run typecheck
npm run check:api    # mock check: headers, refresh-on-401, error shapes (no network needed)
npm run build
```

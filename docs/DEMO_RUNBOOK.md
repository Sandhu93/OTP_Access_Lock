# Demo runbook (Cloudflare Worker + Supabase + EMQX Serverless)

Do the steps in order. Each step says what you should see and what to do if you do not.
Everything is PowerShell. Never paste a password or key into a chat; this runbook always uses
prompts that hide what you type.

Time needed: about 60 to 90 minutes the first time. Do all of it the day before.

Related files: `worker/README.md` (reference), `dashboard/DEMO.md` (dashboard), `docs/DEMO_FIRMWARE.md`
(lock firmware), `docs/DEVICE_MQTT_PROTOCOL.md` (message formats).

What is what:

| Piece | Where it runs | Job |
|---|---|---|
| Worker | Cloudflare | the API: approvals, OTP, signs the unlock grant |
| Hyperdrive | Cloudflare | lets the Worker reach the Supabase database |
| Supabase | Supabase | database and sign-in |
| EMQX Serverless | EMQX Cloud | MQTT broker between the Worker and the lock |
| Lock (ESP32) | on your desk | checks the signed grant, then opens |

Values you will collect on the way (write them in your password manager, not in the repo):

- Worker URL, for example `https://access-lock-api.<account>.workers.dev`
- EMQX REST API address, App ID and App Secret
- EMQX lock username and password (already in the firmware header if you set that up)
- `access_lock_api` database password

---

## 0. Before you start

```powershell
node --version        # v20 or newer
Set-Location 'D:\ProgramData\React_native\AccessControlLock\worker'   # note the capital D
npm install
npm run typecheck
```

Expected: `node` prints a version, `npm install` ends without errors, `typecheck` prints nothing after
`tsc --noEmit`.

If `node` is not found: install Node.js LTS from https://nodejs.org, then open a new PowerShell.
If your prompt shows a lowercase `d:`, close it and start again with a capital `D:`.

Also confirm the Supabase side is ready (done earlier in `supabase/README.md`): migrations applied,
`seed.sql` run, `alter role access_lock_api ... login password ...` done, and the three Supabase Auth
accounts (admin, Person A, Person B) linked. If you are not sure, open the Supabase SQL editor and run:

```sql
select employee_id, auth_user_id is not null as linked from access_lock.enrolled_users;
select role from access_lock.tenant_memberships;
```

Expected: `DEMO-A` and `DEMO-B` both `linked = true`, and one `owner` row.
If this fails: follow "Link sign-in accounts" in `supabase/README.md`.

## 1. Log in to Cloudflare

```powershell
npx wrangler login
npx wrangler whoami
```

Expected: a browser tab opens, you click Allow, and `whoami` lists your account.
If this fails: close all browser windows, run `npx wrangler logout`, then `npx wrangler login` again.

## 2. Hyperdrive (the Worker's database connection)

Hyperdrive connects to the Supabase **Session pooler** (port 5432). The database password is typed at a
hidden prompt.

2a. In Supabase open **Connect** and choose **Session pooler**. Copy the host
(like `aws-0-<region>.pooler.supabase.com`). Keep that window open.

2b. In Supabase open **Database -> Settings -> SSL Configuration -> Download certificate**. Save it as
`C:\keys\supabase-prod-ca.crt` (any folder outside the repo).

2c. Upload the certificate so Hyperdrive checks Supabase's identity:

```powershell
npx wrangler cert upload certificate-authority --ca-cert C:\keys\supabase-prod-ca.crt --name supabase-ca
```

Expected: it prints a certificate ID (a UUID). Copy it.

2d. Create the Hyperdrive config. Replace the two `<...>` values:

```powershell
$pooler = '<pooler-host>'
$caId   = '<certificate-id>'
$secure = Read-Host 'access_lock_api password' -AsSecureString
$pw = [System.Net.NetworkCredential]::new('', $secure).Password
npx wrangler hyperdrive create access-lock-db `
  --host $pooler --port 5432 --database postgres `
  --user access_lock_api.ivtaaeamrnzxphftnpjy --password $pw `
  --ca-certificate-id $caId --sslmode verify-full `
  --caching-disabled --binding HYPERDRIVE --update-config
Remove-Variable pw, secure
```

Expected: `Created new Hyperdrive config`, and `worker\wrangler.jsonc` now has a real `id` in place of
`00000000000000000000000000000000`.

If it says the host name does not match the certificate: run the same command again with
`--sslmode verify-ca` instead of `verify-full`. That still checks that Supabase issued the certificate.
Do not use `--sslmode require`; that does not check who you are talking to.
If it says the password or user is wrong: the user must be exactly
`access_lock_api.ivtaaeamrnzxphftnpjy` and the password is the one you set with
`alter role access_lock_api ... password`.
If the name `access-lock-db` already exists: run `npx wrangler hyperdrive list`, then
`npx wrangler hyperdrive delete <id>` and retry.
If a password with quote characters breaks the command: set a new simple password in Supabase
(letters and digits, 24 characters), then retry.

Check the config id was written:

```powershell
Select-String -Path wrangler.jsonc -Pattern '"id"'
```

Expected: a 32-character id that is not all zeros.

## 3. Deploy the Worker (secrets come next)

```powershell
npm run deploy
```

Expected: ends with `Deployed access-lock-api` and a URL like
`https://access-lock-api.<account>.workers.dev`. Save that URL:

```powershell
$api = 'https://access-lock-api.<account>.workers.dev'
```

Check it. Until the secrets exist, `503 not_configured` is the correct answer:

```powershell
try { Invoke-RestMethod "$api/healthz" } catch { $_.Exception.Response.StatusCode.value__ }
```

Expected now: `503`. After step 5 it will print `status: ok`.

If deploy says the Hyperdrive id is invalid: redo step 2 (the id in `wrangler.jsonc` must be real).
If it says you are not logged in: redo step 1.
If a workers.dev subdomain is requested: choose a name when asked, then rerun `npm run deploy`.

## 4. EMQX Serverless

Open the EMQX Cloud console and your Serverless deployment.

4a. **API key (for the Worker to publish).** On the deployment overview page find **Deployment API
Key** (sometimes "REST API") and click **New API Key**. Copy the **App ID** and **App Secret** now; the
secret is shown only once. Also copy the **REST API address** shown on that page. It looks like
`https://<host>:8443/api/v5`. Use it exactly as shown.

Test it from PowerShell. It publishes one message to a throwaway topic. The secret is typed at a hidden
prompt:

```powershell
$emqxApi = '<REST API address>'     # ends with /api/v5
$appId   = '<App ID>'
$sec     = Read-Host 'EMQX App Secret' -AsSecureString
$cred    = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${appId}:" + [System.Net.NetworkCredential]::new('', $sec).Password))
try {
  Invoke-WebRequest -Method Post "$emqxApi/publish" -Headers @{Authorization = "Basic $cred"} `
    -ContentType 'application/json' -Body '{"topic":"demo/ping","payload":"hello","qos":1,"retain":false}' -UseBasicParsing | Select-Object StatusCode
} catch { $_.Exception.Response.StatusCode.value__ }
Remove-Variable sec, cred
```

Expected: `200` or `202`. `202` only means nobody was subscribed to `demo/ping`, which is fine.
`401` means the App ID or secret is wrong. A connection error means the address is wrong; copy it again
from the overview page. If the page shows an address without `/api/v5`, add `/api/v5`.

4b. **Lock username and password.** In EMQX go to **Access Control -> Authentication**. The lock's
MQTT username and password must exist there and match `DEMO_MQTT_USERNAME` / `DEMO_MQTT_PASSWORD` in
`include/demo_device_config.h` (see `docs/DEMO_FIRMWARE.md`). Skip this if the firmware already connects.

4c. **Restrict who can read the lock's command topic.** The Worker treats a grant as delivered when at
least one client received it, and it trusts lock results because of the topic they arrive on. So only the
lock should be able to subscribe to its commands topic.

- Proper setup: **Access Control -> Authorization -> Add**: allow the lock user to subscribe to
  `locks/<tenant-id>/<locker-id>/commands` and to publish to `locks/<tenant-id>/<locker-id>/events` and
  `.../telemetry`; deny everything else. (The IDs are `DEMO_TENANT_ID` and `DEMO_LOCKER_ID` in the header.)
- **Demo shortcut: skip 4c.** The demo still works. The cost is that any client that has an EMQX user on
  this deployment could read grants or forge lock results. Only the lock has a user now, and a forged
  result can only mark a request opened or failed; it can never open the lock. If you skip it, tell the
  audience it is a known gap (it is listed in `docs/TODO_SECURITY_DEBT.md`).

4d. **Lock-result rule.** This tells the Worker whether the lock accepted the grant; without it the app
waits and then reports the request expired. Do this after step 5 (you need the secret), or paste the secret
at the end. First generate a secret and put it on the clipboard:

```powershell
$b = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
Set-Clipboard (($b | ForEach-Object { $_.ToString('x2') }) -join '')
Remove-Variable b
```

Leave the clipboard alone. Continue to step 5, where you store it in Cloudflare with `LOCK_EVENT_SECRET`,
and come back here to build the rule:

1. **Data Integration -> Connectors -> Create -> HTTP Server**. URL: your Worker URL (for example
   `https://access-lock-api.<account>.workers.dev`). Save.
2. **Data Integration -> Rules -> Create**. SQL:

   ```sql
   SELECT topic, payload FROM "locks/+/+/events"
   ```

3. Add an action: **HTTP Server** using that connector. Method `POST`, path
   `/api/v1/broker/lock-events`. Headers (add both):
   - `Content-Type`: `application/json`
   - `Authorization`: `Bearer ` followed by the secret (paste it; there is one space after `Bearer`)

   Body:

   ```text
   {"topic":"${topic}","payload":${payload}}
   ```

4. Save, and make sure the rule is switched on.

Expected: after a real unlock, the rule's metrics show matched and success counters going up.
Test the rule without the lock (after step 5) by running this and looking at the Worker's answer:

```powershell
# Pretend to be the rule. Unknown grants are accepted but not recorded, so this is safe.
$ls = Read-Host 'lock-event secret' -AsSecureString
$lockAuth = @{Authorization = 'Bearer ' + [System.Net.NetworkCredential]::new('', $ls).Password}
Remove-Variable ls
$body = '{"topic":"locks/28d603d7-2164-4ab3-adb6-0d53334e98e6/acba64a7-bbd9-46a8-afe2-0fe155d70ad3/events","payload":{"event_type":"unlock_grant_accepted","grant_id":"00000000-0000-4000-8000-000000000000"}}'
Invoke-RestMethod -Method Post "$api/api/v1/broker/lock-events" -Headers $lockAuth -ContentType 'application/json' -Body $body
```

Expected: `recorded: False` (that grant does not exist). `401` means the secret you typed is not the
one stored in Cloudflare; `503` means `LOCK_EVENT_SECRET` is not set yet.
If the rule never fires in the real run: check the lock is publishing to
`locks/<tenant>/<locker>/events` (the serial log shows it) and that the rule is enabled.

### Lock confirmation without an EMQX rule

If the rule in 4d fails inside EMQX (its HTTP action reports failures and nothing reaches the Worker),
skip it. With the three `MQTT_*` secrets from 4e set, the Worker asks the broker for the lock's result
itself: while a request is at "token issued", each status poll of the app (`GET .../unlock-requests/<id>`)
opens a short MQTT connection (client id `worker-events`, kept session, subscribed to
`locks/+/+/events`), records any waiting `unlock_grant_accepted` / `unlock_grant_rejected` exactly as the
rule would, and answers with the new status. Expect the phone to show "unlocked" (or the failure) within
one or two polls of the lock reporting.

- The Worker's broker user needs permission to **subscribe** to `locks/+/+/events` as well as publish to
  `locks/<tenant>/<locker>/commands`.
- The rule is optional and both can be on together; the result is recorded once either way.
- The broker session is created by the first poll at "token issued" and lives one hour. After a longer
  quiet spell the first unlock can stay "waiting for the locker" because its result was published before
  the subscription existed; run one rehearsal unlock before the demo to open the session.
- In the Worker logs, `lock_events.pull_failed` with `reason: broker_subscribe_refused` means the
  authorization rules block that subscription; `broker_auth` means the user or password is wrong.

## 4e. Grant delivery over MQTT (use this if the EMQX REST API answers 403)

If the test in 4a answers `403` (the REST API may not exist on a free Serverless deployment), skip the
`EMQX_API_*` secrets and let the Worker publish over MQTT with TLS instead. It connects to the broker's
`8883` listener the same way the lock does. Set three secrets in the `worker` folder; each is a hidden
prompt:

```powershell
npx wrangler secret put MQTT_BROKER_URL   # paste: mqtts://d9665f16.ala.asia-southeast1.emqxsl.com:8883
npx wrangler secret put MQTT_USERNAME
npx wrangler secret put MQTT_PASSWORD
```

- The user can be the one the lock uses (4b) or a new one under **Access Control -> Authentication**. A
  separate user is better: you can revoke it without touching the lock. If you add authorization rules
  (4c), allow it to publish to `locks/<tenant-id>/<locker-id>/commands` only.
- When all three exist, the MQTT publisher takes priority and any `EMQX_API_*` secrets are ignored. If
  one is missing the Worker uses the REST API if that is configured, else grant issuing fails closed.
- Then continue as normal: the lock-result rule (4d) and everything after it are unchanged.

## 5. Worker secrets

Run these from `worker\`. The first two make random keys and send them straight to Cloudflare without
showing them:

```powershell
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put OTP_HASH_PEPPER
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put OTP_ENCRYPTION_KEY
```

Expected: `Success! Uploaded secret ...` each time.

Then these four. Wrangler asks for each value (typing is hidden). Paste the EMQX values from step 4a, and for
`LOCK_EVENT_SECRET` paste from the clipboard (right-click in the window):

```powershell
npx wrangler secret put EMQX_API_URL
npx wrangler secret put EMQX_APP_ID
npx wrangler secret put EMQX_APP_SECRET
npx wrangler secret put LOCK_EVENT_SECRET
```

Afterwards clear the clipboard: `Set-Clipboard ' '`.

`GRANT_SIGNING_PRIVATE_KEY` is set by step 6, not by hand.

List what exists (names only):

```powershell
npx wrangler secret list
```

Expected names: `OTP_HASH_PEPPER`, `OTP_ENCRYPTION_KEY`, `EMQX_API_URL`, `EMQX_APP_ID`,
`EMQX_APP_SECRET`, `LOCK_EVENT_SECRET` (with step 4e, `MQTT_BROKER_URL`, `MQTT_USERNAME` and `MQTT_PASSWORD`
instead of the three `EMQX_API_*` names).

If `secret put` asks "There doesn't seem to be a Worker called ... create one?": you skipped step 3. Answer
no, run `npm run deploy`, then retry.

Now `healthz` should work:

```powershell
Invoke-RestMethod "$api/healthz"
```

Expected: `status: ok`, `service: access-lock-api`. If it is still `503`, run `npx wrangler tail`, call it
again, and read the line starting `config.invalid` (it names the setting that is wrong).

## 6. Grant signing key, then the lock firmware

The Worker signs unlock grants with a P-256 key. The lock holds the matching public key, so the firmware
must be rebuilt and flashed after this step. Running it again makes a new key and needs another flash.

```powershell
node scripts/setup-grant-key.mjs --probe
```

What it does: stores the private key in Cloudflare without showing it, writes the public key into
`include\demo_device_config.h`, then waits. Expected output:
`Signing key access-lock-worker-v1 stored in Cloudflare. Public key written to include/demo_device_config.h.`

Now build and flash the firmware as described in `docs/DEMO_FIRMWARE.md`. When the lock's serial log shows
the MQTT subscription is acknowledged (SUBACK), go back to the script window and press Enter. It asks for
the EMQX address, App ID and App Secret (hidden) and sends one test message that cannot open the lock.

Expected: `Probe delivered to a subscriber.` and the serial log shows `grant verification result=presence`.

- `The broker found no subscriber` (202): the lock is not connected or not subscribed to its commands topic.
  Check the lock's Wi-Fi and the EMQX username and password; look for the subscribe line in the serial log.
- `The broker refused the probe`: wrong EMQX address or key (see 4a).
- The lock logs `bad_signature` or `wrong_device`: the firmware was not rebuilt after this step, or the
  tenant or locker ID in the header differs from the database.
- The lock logs `expired`: the lock's clock is wrong. It needs NTP (Wi-Fi with internet).

## 7. Smoke test the Worker, database and admin sign-in

The sign-in call needs the project's public (publishable) key from `dashboard\.env.local`. It is read
without printing. The admin password is typed at a hidden prompt.

```powershell
$envLine = Get-Content 'D:\ProgramData\React_native\AccessControlLock\dashboard\.env.local' |
  Where-Object { $_ -match '^NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=' }
$pub = ($envLine -split '=', 2)[1].Trim()
$sb  = 'https://ivtaaeamrnzxphftnpjy.supabase.co'
$secure = Read-Host 'admin password' -AsSecureString
$pw = [System.Net.NetworkCredential]::new('', $secure).Password
$login = Invoke-RestMethod -Method Post "$sb/auth/v1/token?grant_type=password" -Headers @{apikey = $pub} `
  -ContentType 'application/json' -Body (@{email = 'admin@example.com'; password = $pw} | ConvertTo-Json)
Remove-Variable pw, secure
$h = @{Authorization = "Bearer $($login.access_token)"}
Invoke-RestMethod "$api/api/v1/auth/me" -Headers $h | ConvertTo-Json -Depth 4
```

Expected: `authenticated: true`, your admin email, and one membership with `role: owner` for the tenant.

```powershell
Invoke-RestMethod "$api/api/v1/admin/overview" -Headers $h | ConvertTo-Json -Depth 4
```

Expected: tenant "Northstar Bank" (or your demo tenant name) and locker counts. This one goes through
Hyperdrive to the database, so it proves the database path works.

- `Invalid login credentials`: wrong password or the admin does not exist in Supabase Authentication.
- `memberships` empty or `403`: link the admin (see `supabase/README.md`, "Dashboard admin").
- `500 internal_error` or `503`: run `npx wrangler tail`, repeat the call, and read the log line. A line
  mentioning a certificate or password means step 2 needs fixing.

Keep `$h` and `$api` in this window; the recovery commands below use them. The token lasts about an hour;
repeat this step to refresh it.

## 8. Build the phones and approve their devices

8a. Point the app at the Worker and build and install it on both phones. The app's API address is the
single line `MOBILE_PUBLIC_ORIGIN` in `mobile\src\config\localDemo.js`. If `mobile\scripts\build-demo-apk.ps1`
exists, use it:

```powershell
Set-Location 'D:\ProgramData\React_native\AccessControlLock\mobile'
.\scripts\build-demo-apk.ps1 -ApiUrl $api
```

If that script is not there, edit that line to your Worker URL (https only), then build the way
`docs/MOBILE_APP_TEST_PLAN.md` describes. Expected: the app's sign-in screen shows `Server: <your Worker URL>`.

8b. On phone 1 sign in as Person A, on phone 2 as Person B (Supabase accounts linked to `DEMO-A` and
`DEMO-B`). Each phone registers itself. Expected: each shows that its device is waiting for approval.

8c. Open the dashboard (below), go to **People & devices**, and click **Approve device** for both phones.

```powershell
Set-Location 'D:\ProgramData\React_native\AccessControlLock\dashboard'
$env:NEXT_PUBLIC_API_BASE_URL = $api
npm install        # first time only
npm run dev        # http://localhost:3000
```

Expected: you sign in as the admin at http://localhost:3000 and see both devices as `pending`, then `active`
after you approve. The dashboard at localhost:3000 is already allowed by the Worker's CORS setting; a
different address must be added to `ALLOWED_ORIGINS` in `worker\wrangler.jsonc` and the Worker redeployed.

If a phone says it cannot reach the server: open `<Worker URL>/healthz` in the phone's browser. If that
works, the app was built with the wrong URL. If the dashboard login says the API is unreachable, the
`NEXT_PUBLIC_API_BASE_URL` was not set in the window where you ran `npm run dev`; stop and run it again.
If a phone was approved on the wrong person by mistake: a different device for the same person cannot be
registered without the re-enrollment ceremony; revoke the device in the dashboard and ask for help rather
than editing the database.

Optional, check a phone's approval from PowerShell:

```powershell
Invoke-RestMethod "$api/api/v1/admin/devices" -Headers $h | Select-Object user_name, platform, status
```

## 9. The demo script

Before you start (2 minutes): lock powered, serial monitor open if you want to show it, both phones with
Bluetooth on and logged in, dashboard open on **Access requests**, and no request left over from
rehearsal (see section 11).

1. **Person A** (phone 1): open the app, tap **Start access request**. Scan, tap **Connect to locker**, then
   **Open secure BLE session**, then **Continue to request access**. Type a reason and submit.
   Expected: "Request submitted - waiting for security review". The request appears in the dashboard within
   about 3 seconds.
2. **Admin** (dashboard): open the request, keep or edit the decision note, click **Approve & notify**.
   Expected: status "Approved / waiting". The dashboard shows no OTP, on purpose.
3. **Person B** (phone 2): tap **Join an approved request**, scan, **Connect to locker**, **Open secure BLE
   session**, **Find approved request**, **Confirm presence** on the request.
   Expected: the one-time code screen appears (the code comes from the Worker, never from the dashboard).
4. **Person B** enters the code and confirms. Both phones now show "Verifying access"
   (Person A: connected, Person B: connected).
5. The Worker signs a grant and sends it through EMQX. Expected within a few seconds: the lock opens (LED or
   latch), both phones show **Locker unlocked**, and the dashboard shows the request as **Actuated**.
6. The lock relocks by itself after about 10 seconds.

Timing to keep in mind: the request stays open 10 minutes. After approval the code is valid 3 minutes
(`OTP_TTL_SECONDS` in `wrangler.jsonc`; the security rules say 1 minute, this is a demo-only setting).
Both phones must keep the app open and in the foreground because it sends a heartbeat every few seconds,
and a heartbeat older than 30 seconds no longer counts as present. After the code is verified the grant is
valid for 45 seconds. If a step takes longer than that, the safe result is "expired"; start again.

Things you can show: wrong code twice makes the request `OTP locked out` and raises an alert in the
dashboard's Audit & security view; the dashboard's audit list shows each step (no OTP or grant values).

If something goes wrong during the live demo, the fix is almost always section 11.

## 10. If the unlock does not happen

Work from the top; stop at the first problem.

| Symptom | Likely cause | What to do |
|---|---|---|
| App says `grant_provider_unavailable` | signing key or EMQX secrets missing | `npx wrangler secret list` must include `GRANT_SIGNING_PRIVATE_KEY` and the four EMQX/lock names; redo step 5 or 6 |
| App says the grant could not be delivered (`grant_delivery_failed`) | lock not subscribed, or wrong EMQX key or address | check the lock's serial log for the subscribe acknowledgement; rerun the test in 4a. Person B can resubmit the same code to retry; it does not use an attempt |
| Phones show "Waiting for the locker" then expired | the lock-result rule (4d) is missing or off | the lock may have opened but the Worker was not told; fix the rule |
| Lock logs `bad_signature` | firmware does not hold the current public key | rebuild and flash after step 6 |
| Lock logs `expired` | lock's clock is wrong | check Wi-Fi/NTP |
| Lock logs `presence` | the lock does not hold both BLE sessions | both phones must still be connected to the lock by Bluetooth |
| Lock logs `wrong_device` | tenant or locker ID in firmware differs from the database | compare the header with the Supabase `lockers` row |
| `locker_busy` | an earlier request is still open | section 11 |
| Everything returns 503 | a secret is missing or Hyperdrive is wrong | `npx wrangler tail` while repeating; read `config.invalid` or `request.failed` |

Live log of the Worker: `npx wrangler tail` (from `worker\`). It never prints OTPs, grants or keys.

## 11. Reset between runs (clear a stuck request)

A request that nobody finishes ends by itself: while waiting for review, 10 minutes after it was created;
after approval, when its code expires (3 minutes); after a grant was sent, about 1 minute. To end it
right away, as the admin, in the window from step 7 (`$api` and `$h` set):

```powershell
$open = Invoke-RestMethod "$api/api/v1/admin/unlock-requests" -Headers $h |
  Where-Object { $_.status -in 'pending_review', 'approved_waiting_second_party', 'presence_verifying' }
$open | Select-Object id, status, requester_name, second_party_name
foreach ($r in $open) {
  Invoke-RestMethod -Method Post "$api/api/v1/admin/unlock-requests/$($r.id)/reject" -Headers $h `
    -ContentType 'application/json' -Body '{"reason":"Demo reset"}' | Select-Object id, status
}
```

Expected: each one becomes `rejected` (it was waiting for review) or `aborted` (it was already approved).
Then the locker accepts a new request. The dashboard's Reject button only works on requests still waiting
for review, so use this snippet for the other cases.

A request whose grant was already sent (`token_issued`) cannot be cancelled; it closes by itself about 1
minute after the grant expires (45 s + 15 s) if the lock never reports. Wait it out.

If your admin token expired (`401`), repeat step 7 to get a new `$h`.

## 12. Fallback: run the Worker on your own PC (if Cloudflare deploy or Hyperdrive fails)

The Worker runs locally and a free Cloudflare quick tunnel gives it a public https address. Phones and
EMQX can then reach it. The tunnel address changes every run, so the app must be rebuilt with it, and the
EMQX rule's connector URL must be updated.

12a. Install the tunnel tool once, then open a new PowerShell:

```powershell
winget install --id Cloudflare.cloudflared
cloudflared --version
```

If winget is missing: download `cloudflared-windows-amd64.exe` from
https://github.com/cloudflare/cloudflared/releases, rename it `cloudflared.exe`, and put it in a folder on
your PATH (or run it by full path).

12b. Local secrets. `worker\.dev.vars` already has `OTP_HASH_PEPPER` and `OTP_ENCRYPTION_KEY`. Add the
EMQX values and a lock-event secret by opening `worker\.dev.vars` in an editor and adding these lines (it is
gitignored; never commit it):

```text
EMQX_API_URL=<REST API address from step 4a>
EMQX_APP_ID=<App ID>
EMQX_APP_SECRET=<App Secret>
LOCK_EVENT_SECRET=<the same secret you put in the EMQX rule, 32+ characters>
```

Then make a local grant key and put it in `.dev.vars` instead of Cloudflare (this also rewrites the
firmware header, so rebuild and flash the lock afterwards):

```powershell
Set-Location 'D:\ProgramData\React_native\AccessControlLock\worker'
node scripts/setup-grant-key.mjs --local
```

12c. Start the Worker. The connection string has the database password, so it is read from a hidden prompt
and URL-encoded. Use the Supabase **Session pooler** host (step 2a):

```powershell
$secure = Read-Host 'access_lock_api password' -AsSecureString
$pw = [Uri]::EscapeDataString([System.Net.NetworkCredential]::new('', $secure).Password)
$env:CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
  "postgres://access_lock_api.ivtaaeamrnzxphftnpjy:$pw@<pooler-host>:5432/postgres?sslmode=require"
Remove-Variable pw, secure
npm run dev
```

Expected: `Ready on http://127.0.0.1:8787`. In another window:

```powershell
Invoke-RestMethod http://127.0.0.1:8787/healthz
```

Expected: `status: ok`. If the local runtime refuses Supabase's certificate, stop it and run
`npx wrangler dev --remote` instead (it runs on Cloudflare with the real Hyperdrive config; needs steps 1 to
3 done).

12d. Start the tunnel in a third window:

```powershell
cloudflared tunnel --url http://localhost:8787
```

Expected: it prints a line with `https://<random-words>.trycloudflare.com`. Test it:

```powershell
$api = 'https://<random-words>.trycloudflare.com'
Invoke-RestMethod "$api/healthz"
```

12e. Use that address everywhere you used the Worker URL:

- Rebuild the phones' app with `-ApiUrl $api` (step 8a).
- Dashboard: set `$env:NEXT_PUBLIC_API_BASE_URL = $api` (or leave it at `http://127.0.0.1:8787` when the
  dashboard runs on the same PC).
- EMQX: edit the HTTP connector from step 4d and put the tunnel address as its URL.

If you close the tunnel window, the address dies; a new run gives a new address and you repeat 12e. Keep
all three windows (Worker, tunnel, spare) open during the demo and the PC awake (Settings -> System ->
Power: Screen and sleep -> Never).

---

## One-page checklist for the morning of the demo

```text
[ ] Charge both phones, the lock is powered, Wi-Fi/hotspot for the lock is up
[ ] Invoke-RestMethod <Worker URL>/healthz   -> status ok
[ ] Admin sign-in + auth/me + admin/overview (step 7) work
[ ] Lock serial log: MQTT connected, subscription acknowledged
[ ] Both phones signed in, devices active, "Server:" line shows the right URL
[ ] No open request (section 11 snippet prints nothing)
[ ] EMQX lock-result rule is enabled
[ ] One full rehearsal done, then section 11 again
```

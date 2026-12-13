# Demo guide

Two phones run the same app and both connect over BLE to the lock (`LOCK-TEST-01`). Either person can start
a request; only one request per locker is active at a time.

1. Phone 1 (the initiator): connect to the lock, open the BLE session, submit a request.
2. The admin approves the request on the dashboard.
3. Phone 2: connect to the lock, open the BLE session, "Join an approved request". The one-time code loads
   automatically; tap "Confirm presence". The lock opens only after it confirms the signed grant.

## Build with the real API URL

Needs Node 18+, a JDK 17-21 and the Android SDK (the script finds them; it installs nothing).

```powershell
powershell -ExecutionPolicy Bypass -File mobile\scripts\build-demo-apk.ps1 -ApiUrl https://access-lock-api.<account>.workers.dev
```

The script sets `MOBILE_PUBLIC_ORIGIN` in `mobile/src/config/localDemo.js`, runs the JS tests, builds the release
APK and prints its path:

`mobile\android\app\build\outputs\apk\release\app-release.apk`

Use an `https://` URL with no trailing path. Use `-SkipTests` to skip the tests. The first build downloads Gradle
dependencies (a few minutes); later builds are faster.

The release APK is signed with the project's debug keystore. Keep using the same keystore so that installs upgrade
in place and keep their data.

## Install on two phones

Enable Developer options and USB debugging, connect the phone, then:

```powershell
adb devices                       # the phone must show as "device"
adb install -r mobile\android\app\build\outputs\apk\release\app-release.apk
```

Repeat for the second phone (`adb -s <serial> install -r ...` when both are connected). Without a cable, copy the
APK to the phone (USB, Drive, chat) and open it; allow "install unknown apps" for the app you opened it from.

Do not uninstall the app between rehearsals. Reinstalling with `-r` keeps the phone's device identity; an
uninstall creates a new one, and the Worker then refuses it until the admin removes the old device entry.

## Permissions

On first launch Android asks for:

- Nearby devices (Bluetooth scan and connect), Android 12 and newer. Allow.
- Location, needed for BLE scanning on Android 11 and older (also asked on 12+). Allow.

Also turn Bluetooth on. If you tapped "Don't allow", open Settings > Apps > Access Lock > Permissions.

## First run (each phone)

1. Open the app and sign in with the demo email and password (`person-a@example.com`, `person-b@example.com`).
   Tick "Remember credentials" to skip typing it again.
2. The app registers the phone and shows "Waiting for administrator approval". On the dashboard, approve that phone's
   device enrollment. The screen moves on by itself within a few seconds.
3. Do the first approval for both phones before the demo starts. Request creation needs the other person's phone
   to be approved too.

## Troubleshooting

- **Sign in says "Incorrect email or password."** Check the account in Supabase Auth. "Could not reach the sign-in
  service" means the phone has no internet.
- **"Could not reach Access Lock" or the screen stays on "Registering this phone".** Wrong or unreachable API URL, or
  the Worker is down. Open `<API URL>/healthz` in the phone browser (it should show `status: ok`), then rebuild with the right
  `-ApiUrl`. The URL shown at the bottom of the sign-in screen is the one compiled in.
- **401 or "You are not signed in".** Sign out and sign in again. A very wrong phone clock can also break tokens.
- **403 "device not approved" / stuck on "Waiting for administrator approval".** The admin has not approved this phone
  on the dashboard yet.
- **403 "account is not enrolled".** The Supabase user is not linked to an enrolled person (`auth_user_id`) in the
  database.
- **"A different phone is already enrolled for this account".** The account is registered to another phone (or the
  app was uninstalled and reinstalled). Ask the admin to remove the old device entry, or sign in on the original phone.
- **`locker_busy` ("Another unlock request is already in progress").** Someone already has an open request for this
  locker. Let it finish, or have the admin reject it. A request that nobody completes expires after 10 minutes.
  The app has no cancel button that frees the locker.
- **"No eligible second person".** The other person must be enrolled for the locker and their phone must be approved.
- **Lock not found / BLE will not connect.** Bluetooth on, nearby-devices permission granted, phone within a few
  metres, and the lock powered. Only one phone can hold some BLE connections on weaker locks: force-close the app
  on the other phone and scan again. The lock's name must be `LOCK-TEST-01`.
- **The code does not load ("Waiting for both people's locker presence").** Both phones must stay connected to the
  lock with the BLE session open. Both send a heartbeat every 5 seconds and the Worker treats 30 seconds without
  one as absent. Keep the app in the foreground.
- **"The one-time code has expired".** The code lives about 3 minutes after approval. The initiator submits a new
  request. Two wrong codes lock the request.
- **"The unlock command could not be delivered to the locker".** The Worker could not reach the lock over MQTT. Check
  the lock is online, then tap "Confirm presence" again with the same code.
- **The app never shows "unlocked".** By design it only shows success after the lock confirms the signed grant. If the
  lock does not report back, the request ends as "Locker did not confirm". Treat the lock as locked and check it.

# Demo firmware: key, build, flash, verify

Commands for the ESP32-S3 lock. Run them from the repo root unless a `cd` is shown. PlatformIO is
not on `PATH` on this machine; either use the full path below or add it for the session:

```powershell
$env:Path = "$env:USERPROFILE\.platformio\penv\Scripts;$env:Path"   # then `pio` works
```

## 0. Before the venue: Wi-Fi

The lock joins the network named in `include/demo_device_config.h` (git-ignored):

```c
#define DEMO_WIFI_SSID "..."
#define DEMO_WIFI_PASSWORD "..."
```

- Edit those two lines, then rebuild and flash (steps b and c). The header wins over whatever the
  lock stored earlier, so no flash erase is needed (this changed; older images kept the first
  network forever).
- The ESP32-S3 is 2.4 GHz only, WPA2-PSK (or WPA2/WPA3 mixed) with a password of 8 or more
  characters. No open networks, no 802.1X, no captive-portal Wi-Fi.
- A phone hotspot works. iPhone: Settings > Personal Hotspot > turn on "Maximize Compatibility".
  Android: set the hotspot band to 2.4 GHz. Keep the hotspot screen open while the lock connects.
- The venue network must allow outbound UDP 123 (NTP, to `162.159.200.1`) and TCP 8883 (MQTT TLS).
  The lock never opens without a synchronized clock.

## a. Create the signing key (once, or whenever you want a new key)

Needs your Cloudflare login. It stores the private key as a Worker secret and writes the public key
and key ID (`access-lock-worker-v1`) into `include/demo_device_config.h`.

```powershell
cd worker
node scripts/setup-grant-key.mjs            # key only
node scripts/setup-grant-key.mjs --probe    # key, then waits so you can flash, then sends a test grant
cd ..
```

Running it again replaces the key; the lock must be rebuilt and flashed again. A lock built before
the script ran still trusts the old key and will answer `bad_signature` or `wrong_device`.

## b. Rebuild

```powershell
& "$env:USERPROFILE\.platformio\penv\Scripts\pio.exe" run -e esp32-s3-devkitc-1
```

Expect `[SUCCESS]`. Optional host tests (no hardware): `pio test -e native` and
`pio test -e native_grant` (the second checks a Worker-signed envelope against the real verifier).

## c. Flash

Find the port (the board shows up only while plugged in; use the UART/USB-serial one if there are
two):

```powershell
& "$env:USERPROFILE\.platformio\penv\Scripts\pio.exe" device list
& "$env:USERPROFILE\.platformio\penv\Scripts\pio.exe" run -e esp32-s3-devkitc-1 -t upload --upload-port COMx
```

If it cannot connect: hold BOOT, tap RESET, release BOOT, run the upload again.

## d. Serial monitor and success lines

```powershell
& "$env:USERPROFILE\.platformio\penv\Scripts\pio.exe" device monitor -p COMx -b 115200
```

Press RESET once. In order:

```
DEVICE_GATEWAY: Wi-Fi settings: ssid="<your network>" (...)
DEVICE_GATEWAY: Wi-Fi connected: got IP address
DEVICE_GATEWAY: Clock synchronized: epoch=17...
DEVICE_GATEWAY: MQTT subscribe requested: topic=locks/28d603d7-.../acba64a7-.../commands qos=1 ...
DEVICE_GATEWAY: MQTT connected; command delivery is not ready until SUBACK succeeds
DEVICE_GATEWAY: MQTT command subscription acknowledged: ... granted_qos=1     <- the lock is reachable
```

After the key probe (`--probe`) the lock must print `GRANT_VERIFY: grant verification result=presence`.
That proves the key and the signature format match; presence fails only because the probe names
BLE sessions that do not exist.

A real unlock (both phones have opened their BLE session, OTP entered):

```
DEVICE_GATEWAY: MQTT command received: topic=locks/.../commands bytes=5xx qos=1
GRANT_VERIFY:   grant verification result=accepted
DEVICE_GATEWAY: MQTT unlock grant verified; invoking actuator callback
LOCK_MAIN:      Verified development grant accepted; de-energizing active-low GPIO5 relay for 10000 ms to unlock
   ... 10 s later ...
LOCK_MAIN:      Unlock window complete: GPIO5 relay energized; lock relocked
```

The relay (GPIO5, active low) is energized while locked and released for 10 s to unlock.

Two phones need two different roles: one opens its BLE session as A (requester), the other as B
(approver). Two phones with the same role get `SESSION_CONFLICT`.

## e. Failures

| Log line | Cause | Fix |
|---|---|---|
| `Wi-Fi disconnected: reason=201` (repeating) | SSID not found: wrong name, 5 GHz only, out of range | Fix `DEMO_WIFI_SSID`, use a 2.4 GHz network, rebuild and flash |
| `Wi-Fi disconnected: reason=15` / `204` / `2` | Wrong password or unsupported security | Fix `DEMO_WIFI_PASSWORD`; WPA2-PSK, 8+ chars |
| `Wi-Fi preferences are unavailable` | SSID or password empty in the header and nothing stored | Fill both in `demo_device_config.h`, rebuild and flash |
| `Still waiting for NTP time` (repeating) | UDP 123 blocked by the network | Use a phone hotspot or another network |
| `MQTT error: type=1 ... tls_esp_err=0x...` | TLS failed (no route, DNS, or wrong clock) or port 8883 blocked | Check internet and that the clock line printed; try another network |
| `MQTT error: type=2 connect_return_code=4` or `5` | EMQX username or password rejected | Fix `DEMO_MQTT_USERNAME`/`DEMO_MQTT_PASSWORD`, rebuild and flash |
| `MQTT disconnected` again and again, seconds apart | Another client uses the same client ID `lock-demo` and keeps taking over | Stop the other client (old Cloud Run or Django MQTT worker, MQTTX) or change `DEMO_MQTT_CLIENT_ID` |
| `MQTT command subscription rejected` | Broker ACL does not let the user subscribe to the commands topic | Allow subscribe on `locks/<tenant>/<locker>/commands` in EMQX |
| No `subscription acknowledged` line; Worker says `no_subscriber` / `grant_delivery_failed` | Lock offline or not subscribed | Fix the lines above; the lock must show the acknowledged line before you request an unlock |
| `result=wrong_device` | Key ID, tenant or locker differs: the image predates the key script, or `GRANT_SIGNING_KEY_ID` is not `access-lock-worker-v1` | Re-run step a if needed, then rebuild and flash |
| `result=bad_signature` | Lock holds a different public key than the Worker's secret | Run step a again, rebuild, flash |
| `result=expired` plus `grant time window rejected: now=... issued_at=... expires_at=...` | Grant older than 45 s when it arrived, or the lock clock is off by more than 30 s | Retry the request; if `now` is far from `issued_at`, check the NTP lines |
| `result=presence` on a real request | Both phones must hold an open BLE session on this lock, and the session IDs sent to the Worker must be those same IDs | Reopen the BLE session on both phones (A and B), then submit again |
| `result=replay` | Same grant delivered twice | Harmless; the first delivery already acted |
| `result=bad_payload` | Payload is not a grant envelope | Check the Worker publishes `{"grant":...,"signature":...,"algorithm":"ES256"}` |
| `Cannot report ...: MQTT is disconnected` | Result event could not be sent; the relay still acted | Request status in the app may stay pending until MQTT is back |
| `accepted` printed but the lock does not move | Relay wiring or supply, not software | Check GPIO5 to the relay input and the relay supply; `hardware_tests/relay_gpio5_blink` exercises GPIO5 alone |
| BLE command answered `0x89` (`SESSION_CONFLICT`) | Both phones chose the same role, or a stale session is held | Use A on one phone and B on the other; reconnect the phone that is stuck |

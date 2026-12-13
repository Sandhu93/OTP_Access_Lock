# Device MQTT Protocol

Status: **ESP32 telemetry and the hosted-demo Cloud Run MQTT worker support EMQX TLS username/password;
per-lock production certificate provisioning remains open**.

MQTT is transport only. A lock must verify the backend-issued signed grant locally before it
actuates. MQTT connection state, topic delivery, RSSI, or a dashboard action is never sufficient.

## Identity and topics

For production, each lock receives a unique device certificate and private key during secure
provisioning. The broker ACL limits the device to its own namespace. The hosted demo currently uses
EMQX TLS plus username/password and must be treated as demo-grade until per-lock credentials and
ACLs are provisioned. The tracked ACL is only a startup fallback;
`scripts/prepare-esp32-demo.ps1` generates an ignored exact tenant/locker ACL before a physical
local demonstration:

The demo firmware seeds the Wi-Fi SSID/password from its ignored provisioning header into the
ESP-IDF NVS `wifi_cfg` namespace on first boot, then loads them from NVS on later boots. NVS
encryption is not enabled in this demo, so physical flash access can expose the stored network
credentials; do not treat this storage mode as production credential protection.

```text
locks/{tenant_id}/{locker_id}/telemetry
locks/{tenant_id}/{locker_id}/presence
locks/{tenant_id}/{locker_id}/commands
locks/{tenant_id}/{locker_id}/events
```

The backend publishes commands; the lock publishes telemetry/events. Certificates must be rotated
and revocable. Recreate Mosquitto after preparing the demo lock so it loads the generated ACL.

## Delivery rules

- TLS with certificate verification is mandatory.
- Device identity is mutual TLS identity, not a topic string supplied by the device.
- QoS 1 is suitable for state-changing messages; command IDs make retries idempotent.
- Commands carry an expiry and transaction/request ID.
- Retained messages must never contain an unlock grant.
- Offline/last-will state is telemetry only and cannot authorize access.
- Raw OTPs and private keys are never published.

## Signed unlock grant payload

The local demonstration uses an ES256 envelope. The backend signs the compact JSON serialization
of the `grant` object and publishes the following MQTT payload:

```json
{
  "grant": {
    "grant_id": "...",
    "request_id": "...",
    "tenant_id": "...",
    "locker_id": "...",
    "required_presence_ids": ["0011223344556677", "8899aabbccddeeff"],
    "issued_at": 1710000000,
    "expires_at": 1710000045,
    "key_id": "local-demo",
    "nonce": "..."
  },
  "signature": "base64url-raw-ECDSA-R||S-signature",
  "algorithm": "ES256"
}
```

`required_presence_ids` are the active BLE session identifiers, encoded as sixteen hexadecimal
characters. The ESP32 checks that each identifier is currently held by an active BLE session.
The signed claims bind at least:

```text
grant_id, request_id, tenant_id, locker_id, nonce,
issued_at, expires_at, required_presence_ids, key_id
```

The lock checks the key ID and tenant/locker binding, then verifies the signature before it
evaluates any other claim. Only after the signature is valid does it check expiry, nonce freshness,
request ID presence, and every required BLE session identifier before actuation.

Clock handling: the lock accepts `issued_at` up to 30 seconds ahead of its own clock, because the
lock and backend use different NTP sources and whole-second timestamps. Expiry is never extended:
the lock rejects a grant once `now >= expires_at`, and it rejects any grant whose lifetime
(`expires_at - issued_at`) exceeds 120 seconds. `GRANT_TTL_SECONDS` on the backend must therefore
stay at or below 120.

### Delivery confirmation

The Worker publishes each grant through the EMQX HTTP API with QoS 1, never retained. The grant
counts as issued only on HTTP 200 (at least one subscriber received it). HTTP 202 (no subscriber),
any other status, or no answer within 5 seconds returns `grant_delivery_failed`. Broker
authorization rules must let only the lock subscribe to its command topic.

The Django backend publishes each grant with QoS 1 from a short-lived MQTT client that uses a unique
client ID (`{MQTT_CLIENT_ID}-grant-{random}`), so it never takes over the telemetry consumer's
session. It treats the grant as issued only when the broker accepts the connection and returns a
successful PUBACK. A missing CONNACK or PUBACK, a refused connection, a failing PUBACK reason (for
example an ACL denial, `0x87`), or `0x10 No matching subscribers` (the lock is not connected) leaves
the request un-issued and returns `grant_delivery_failed` to the mobile client.

### Grant result events

After each grant command, the lock publishes a QoS 1 event on `locks/{tenant_id}/{locker_id}/events`:

```json
{"event_type": "unlock_grant_accepted", "reason": "signature_and_claims_valid",
 "grant_id": "...", "request_id": "..."}
{"event_type": "unlock_grant_rejected", "reason": "expired|replay|presence|...",
 "grant_id": "...", "request_id": "..."}
```

`grant_id` and `request_id` are included only when the grant's signature verified, so a forged
payload cannot make the lock report a result for a real grant. Rejections before signature
verification (`bad_payload`, `wrong_device`, `bad_signature`) omit both fields. The lock actuates
before it publishes the accepted event.

The Worker receives these events from an EMQX rule at `POST /api/v1/broker/lock-events`,
authenticated by a shared secret; the Django backend uses its MQTT consumer. Either one moves the
matching `token_issued` request to `actuated` on acceptance, or
`aborted` on rejection. A `replay` rejection never aborts a request, because QoS 1 can redeliver an
already-accepted grant. These events are status reporting only: they are not authenticated beyond
the shared demo broker credentials and never authorize anything. A successful nonce is
remembered until reboot in the local demo; production needs a durable replay-protection strategy.
The LED actuator is invoked only from this verified MQTT path. BLE bench token writes are logged
and ignored for actuation.

For the local demo, `scripts/generate-dev-signing-key.ps1` creates an ignored P-256 keypair. The
private key is mounted only into Django; `scripts/prepare-esp32-demo.ps1` embeds the public point,
CA certificate, and per-lock certificate/key into an ignored firmware header. This is explicitly
development-only and is not cloud KMS/HSM signing.

/** Pure helpers for scripts/rehearsal.mjs: nothing here touches the network or the terminal, so
 * scripts/rehearsal-selftest.mjs can test it without a Worker, a broker or a lock.
 *
 * LockVerifier ports src/grant_verifier.c step for step (same checks, same order, same result
 * names), and grantEventPayload() ports publish_grant_event() in src/device_gateway.c. Keep them in
 * step with the firmware: a rehearsal that is more lenient than the lock proves nothing. */
import {createHash, createPublicKey, verify as cryptoVerify} from 'node:crypto';

// --- Firmware constants (src/grant_verifier.c, include/lock_logic.h, src/device_gateway.c) ------

export const GRANT_CLOCK_SKEW_SECONDS = 30;
export const GRANT_MAX_LIFETIME_SECONDS = 120;
export const LOCK_LOGIC_MAX_SESSIONS = 3;
export const COMMAND_BUFFER_SIZE = 4096;
export const ID_MAX_LEN = 64; // GRANT_VERIFIER_ID_MAX_LEN: copy_identifier needs len < 64
export const TELEMETRY_INTERVAL_MS = 30_000;

// --- include/demo_device_config.h ---------------------------------------------------------------

/** Value of `#define NAME "value"`, or null. Only ever called for the non-secret defines this
 * script needs, so the Wi-Fi and MQTT passwords in the same file are never read. */
export function headerString(text, name) {
  const match = new RegExp(`^#define ${name}[ \\t]+"([^"\\r\\n]*)"`, 'm').exec(text);
  return match ? match[1] : null;
}

/** The C string literals of a (possibly multi-line, backslash-continued) macro, concatenated and
 * unescaped, which is how the compiler reads DEMO_SIGNING_PUBLIC_KEY_PEM. */
export function headerMultilineString(text, name) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => new RegExp(`^#define ${name}\\b`).test(line));
  if (start < 0) return null;
  let body = '';
  for (let i = start; i < lines.length; i += 1) {
    body += `${lines[i]}\n`;
    if (!lines[i].trimEnd().endsWith('\\')) break;
  }
  const literals = [...body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => match[1]);
  if (literals.length === 0) return null;
  return literals.join('').replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : c));
}

/** DEMO_SIGNING_PUBLIC_KEY[] = { 0x04, ... } as bytes, or null. */
export function headerPublicPoint(text) {
  const match = /DEMO_SIGNING_PUBLIC_KEY\[\]\s*=\s*\{([^}]*)\}/.exec(text);
  if (!match) return null;
  const bytes = [...match[1].matchAll(/0x([0-9a-fA-F]{1,2})/g)].map(m => parseInt(m[1], 16));
  return bytes.length > 0 ? Buffer.from(bytes) : null;
}

export function publicKeyFromPem(pem) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('the signing public key is not a P-256 key');
  }
  return key;
}

/** The firmware imports this uncompressed point (not the PEM) into PSA. */
export function publicKeyFromPoint(point) {
  if (point.length !== 65 || point[0] !== 0x04) throw new Error('expected a 65-byte uncompressed P-256 point');
  return createPublicKey({
    key: {kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33, 65).toString('base64url')},
    format: 'jwk',
  });
}

export function sameKey(a, b) {
  return Buffer.compare(a.export({type: 'spki', format: 'der'}), b.export({type: 'spki', format: 'der'})) === 0;
}

/** Short public fingerprint for display (the key is public; this only helps eyeball a mismatch). */
export function keyFingerprint(key) {
  return createHash('sha256').update(key.export({type: 'spki', format: 'der'})).digest('hex').slice(0, 16);
}

/** Everything the simulated lock needs from the firmware header. `warnings` are inconsistencies
 * inside the header itself. */
export function parseDeviceHeader(text) {
  const tenantId = headerString(text, 'DEMO_TENANT_ID');
  const lockerId = headerString(text, 'DEMO_LOCKER_ID');
  const keyId = headerString(text, 'DEMO_SIGNING_KEY_ID');
  for (const [name, value] of [['DEMO_TENANT_ID', tenantId], ['DEMO_LOCKER_ID', lockerId], ['DEMO_SIGNING_KEY_ID', keyId]]) {
    if (!value) throw new Error(`demo_device_config.h does not define ${name}`);
  }
  const warnings = [];
  const pem = headerMultilineString(text, 'DEMO_SIGNING_PUBLIC_KEY_PEM');
  const point = headerPublicPoint(text);
  if (!pem && !point) throw new Error('demo_device_config.h has neither DEMO_SIGNING_PUBLIC_KEY_PEM nor DEMO_SIGNING_PUBLIC_KEY');
  const pemKey = pem ? publicKeyFromPem(pem) : null;
  const pointKey = point ? publicKeyFromPoint(point) : null;
  if (pemKey && pointKey && !sameKey(pemKey, pointKey)) {
    warnings.push('DEMO_SIGNING_PUBLIC_KEY (bytes, used by the firmware) and DEMO_SIGNING_PUBLIC_KEY_PEM differ; using the bytes');
  }
  return {
    tenantId,
    lockerId,
    keyId,
    mqttUri: headerString(text, 'DEMO_MQTT_URI'),
    mqttUsername: headerString(text, 'DEMO_MQTT_USERNAME'),
    publicKey: pointKey ?? pemKey,
    warnings,
  };
}

export function lockTopics(tenantId, lockerId) {
  const base = `locks/${tenantId}/${lockerId}`;
  return {commands: `${base}/commands`, events: `${base}/events`, telemetry: `${base}/telemetry`};
}

// --- Grant verification, ported from src/grant_verifier.c ---------------------------------------

/** Port of base64url_decode(): returns the decoded bytes, or an empty buffer when invalid. */
export function firmwareBase64urlDecode(input, outputLen = 128) {
  if (typeof input !== 'string') return Buffer.alloc(0);
  const inputLen = Buffer.byteLength(input);
  if (inputLen === 0 || inputLen > 256 || inputLen % 4 === 1) return Buffer.alloc(0);
  let normalized = input.replaceAll('-', '+').replaceAll('_', '/');
  while (normalized.length % 4 !== 0) normalized += '=';
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out = [];
  for (let i = 0; i < normalized.length; i += 4) {
    const v = [];
    for (let j = 0; j < 4; j += 1) {
      const c = normalized[i + j];
      const value = c === '=' ? 0 : alphabet.indexOf(c);
      if (value < 0) return Buffer.alloc(0);
      v.push(value);
    }
    if (out.length >= outputLen) return Buffer.alloc(0);
    out.push(((v[0] << 2) | (v[1] >> 4)) & 0xff);
    if (normalized[i + 2] !== '=') {
      if (out.length >= outputLen) return Buffer.alloc(0);
      out.push(((v[1] << 4) | (v[2] >> 2)) & 0xff);
    }
    if (normalized[i + 3] !== '=') {
      if (out.length >= outputLen) return Buffer.alloc(0);
      out.push(((v[2] << 6) | v[3]) & 0xff);
    }
  }
  return Buffer.from(out);
}

const isString = value => typeof value === 'string';
const stringEquals = (object, name, expected) => isString(object[name]) && object[name] === expected;
/** copy_identifier(): ASCII letters, digits and '-', 1..63 bytes. */
const isEchoableIdentifier = value => isString(value) && value.length > 0 && value.length < ID_MAX_LEN && /^[0-9A-Za-z-]+$/.test(value);

/** The lock's grant check. `sessions` are the BLE session IDs (16 hex characters) the lock
 * currently holds. A fresh instance remembers no nonce, like a freshly booted lock. */
export class LockVerifier {
  constructor({tenantId, lockerId, keyId, publicKey, sessions = []}) {
    this.tenantId = tenantId;
    this.lockerId = lockerId;
    this.keyId = keyId;
    this.publicKey = publicKey;
    this.sessions = new Set(sessions.map(id => id.toLowerCase()));
    this.lastNonce = '';
  }

  holdsSession(identifier) {
    return isString(identifier) && /^[0-9a-fA-F]{16}$/.test(identifier) && this.sessions.has(identifier.toLowerCase());
  }

  /** Returns {result, details, claims}: result is a grant_verify_result_name() string; details has
   * grant_id/request_id only when the signature verified; claims is the parsed grant on acceptance. */
  verify(payload, nowEpoch) {
    const none = result => ({result, details: {authenticated: false}, claims: null});
    const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
    if (bytes.length === 0 || bytes.length > COMMAND_BUFFER_SIZE) return none('bad_payload');
    let envelope;
    try {
      envelope = JSON.parse(bytes.toString('utf8'));
    } catch {
      return none('bad_payload');
    }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return none('bad_payload');
    const grant = envelope.grant;
    const signature = envelope.signature;
    if (!grant || typeof grant !== 'object' || Array.isArray(grant) || !stringEquals(envelope, 'algorithm', 'ES256') || !isString(signature)) {
      return none('bad_payload');
    }
    if (!stringEquals(grant, 'key_id', this.keyId) || !stringEquals(grant, 'tenant_id', this.tenantId) ||
        !stringEquals(grant, 'locker_id', this.lockerId)) {
      return none('wrong_device');
    }
    const {grant_id: grantId, request_id: requestId, nonce, issued_at: issuedAt, expires_at: expiresAt} = grant;
    if (!isString(grantId) || !isString(requestId) || !isString(nonce) || grantId === '' || requestId === '' || nonce === '' ||
        !Number.isInteger(issuedAt) || !Number.isInteger(expiresAt)) {
      return none('bad_payload');
    }

    // The lock prints the parsed object back with cJSON_PrintUnformatted (keys in received order,
    // no whitespace) and verifies the signature over those bytes.
    const claims = JSON.stringify(grant);
    if (!this.#signatureMatches(claims, signature)) return none('bad_signature');
    const authenticated = isEchoableIdentifier(grantId) && isEchoableIdentifier(requestId);
    const details = authenticated ? {authenticated, grant_id: grantId, request_id: requestId} : {authenticated: false};
    const reject = result => ({result, details, claims: null});

    if (expiresAt <= issuedAt || expiresAt - issuedAt > GRANT_MAX_LIFETIME_SECONDS ||
        issuedAt > nowEpoch + GRANT_CLOCK_SKEW_SECONDS || nowEpoch >= expiresAt) {
      return reject('expired');
    }
    if (nonce === this.lastNonce) return reject('replay');
    const presence = grant.required_presence_ids;
    if (!Array.isArray(presence) || presence.length < 2 || presence.length > LOCK_LOGIC_MAX_SESSIONS) return reject('presence');
    for (const id of presence) {
      if (!this.holdsSession(id)) return reject('presence');
    }
    this.lastNonce = nonce.slice(0, 95);
    return {result: 'accepted', details, claims: grant};
  }

  #signatureMatches(claims, signature) {
    const raw = firmwareBase64urlDecode(signature);
    if (raw.length === 0) return false;
    try {
      // psa_verify_hash takes the raw r||s form, which is IEEE P1363 in Node's terms.
      return cryptoVerify('sha256', Buffer.from(claims), {key: this.publicKey, dsaEncoding: 'ieee-p1363'}, raw);
    } catch {
      return false;
    }
  }
}

/** Port of publish_grant_event(): the exact bytes the lock publishes on its events topic. */
export function grantEventPayload(eventType, reason, details) {
  const r = reason ?? '';
  if (details?.authenticated) {
    return `{"event_type":"${eventType}","reason":"${r}","grant_id":"${details.grant_id}","request_id":"${details.request_id}"}`;
  }
  return `{"event_type":"${eventType}","reason":"${r}"}`;
}

/** What the lock publishes after verifying `outcome` (an object from LockVerifier.verify). */
export function eventForOutcome(outcome) {
  return outcome.result === 'accepted'
    ? grantEventPayload('unlock_grant_accepted', 'signature_and_claims_valid', outcome.details)
    : grantEventPayload('unlock_grant_rejected', outcome.result, outcome.details);
}

/** Why the simulated lock rejected a grant, in terms of what to fix. */
export const REJECTION_HINTS = {
  bad_payload: 'The envelope is malformed. The Worker is publishing something other than {"grant":{...},"signature":"...","algorithm":"ES256"}.',
  wrong_device: 'key_id, tenant_id or locker_id does not match include/demo_device_config.h. Most likely the Worker\'s GRANT_SIGNING_KEY_ID (wrangler.jsonc) differs from DEMO_SIGNING_KEY_ID in the header; run node scripts/setup-grant-key.mjs so both are rewritten together.',
  bad_signature: 'The signature does not verify with the public key in include/demo_device_config.h. The Worker\'s GRANT_SIGNING_PRIVATE_KEY secret is not the pair of that public key (a stale key, or the firmware header was regenerated after the secret was set). Re-run node scripts/setup-grant-key.mjs, then rebuild and flash the lock.',
  expired: 'The grant is outside the lock\'s time window (issued_at at most 30 s ahead, lifetime at most 120 s, not yet expired). Check this PC\'s clock and GRANT_TTL_SECONDS (must be <= 120).',
  replay: 'The nonce repeated. The same grant was delivered twice (QoS 1 redelivery) or the Worker reused a nonce.',
  presence: 'required_presence_ids are not held by the lock. The Worker built the grant from BLE session IDs other than the two this rehearsal opened (stale presence rows from an earlier run?).',
};

// --- Misc ----------------------------------------------------------------------------------------

/** KEY=value lines (quotes stripped). Used for dashboard/.env.local; never prints anything. */
export function parseDotEnv(text) {
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    let value = line.slice(eq + 1).trim();
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    values[line.slice(0, eq).trim()] = value;
  }
  return values;
}

/** The Worker's GRANT_SIGNING_KEY_ID from wrangler.jsonc, for a pre-flight comparison. */
export function wranglerVar(text, name) {
  const match = new RegExp(`"${name}"\\s*:\\s*"([^"]*)"`).exec(text);
  return match ? match[1] : null;
}

/** A stable per-account fingerprint, so re-running the rehearsal reuses the device it enrolled. */
export function deviceFingerprint(email) {
  return createHash('sha256').update(`access-lock-rehearsal-device:${email.toLowerCase()}`).digest('hex');
}

export function wrongOtp(realOtp, random = Math.random) {
  for (;;) {
    const candidate = String(Math.floor(random() * 1_000_000)).padStart(6, '0');
    if (candidate !== realOtp) return candidate;
  }
}

/** Host and port of a broker URL without any user:password part. */
export function describeUrl(value) {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '(invalid URL)';
  }
}

/** Generic first-guess cause for a failed Worker call. `step` tailors it to the call. */
export function explainHttpFailure({status, code, detail}, step = '') {
  const text = `${code ?? ''} ${detail ?? ''}`.toLowerCase();
  if (status === 0) {
    return 'No HTTP answer. Check WORKER_URL (spelling, https://), your internet connection, and that the Worker is deployed (npx wrangler deployments list).';
  }
  switch (code) {
    case 'not_authenticated':
    case 'session_expired':
      return 'The Worker rejected the Supabase token. Its SUPABASE_URL var (wrangler.jsonc) must be the same project as this script\'s SUPABASE_URL, and the project must sign tokens with an asymmetric key (JWKS).';
    case 'identity_not_enrolled':
      return 'This login is not an active enrolled user (access_lock.enrolled_users) in an active tenant. Check the seed/demo data and that the auth user is linked to the enrolled user.';
    case 'device_not_active':
      return 'The device is not active for this user: it is still pending admin approval, was revoked, or X-Device-ID belongs to someone else.';
    case 'mfa_required':
      return 'The Worker has REQUIRE_ADMIN_MFA=true. A password sign-in is aal1 and cannot call admin routes; set REQUIRE_ADMIN_MFA=false in wrangler.jsonc and redeploy, or use an MFA-enrolled admin.';
    case 'tenant_required':
      return 'The admin has no membership in the tenant from include/demo_device_config.h (or several and none matched). Check access_lock tenant memberships for this admin.';
    case 'role_not_allowed':
      return 'The admin\'s role cannot review requests or devices; it must be owner or admin.';
    case 'locker_busy':
      return 'Another request is still active for this locker (they last up to 10 minutes). Wait for it to expire or finish it.';
    case 'second_party_selection_required':
    case 'eligible_second_party_required':
      return 'No single eligible second party: Person B must be enrolled on the locker and have an active device (and, with several candidates, the request must name B).';
    case 'second_party_not_eligible':
      return 'Person B is not enrolled on this locker (access_lock.locker_enrollments) or has no active device.';
    case 'presence_required':
      return 'Both people need a fresh (under 30 s) presence heartbeat. The heartbeat call did not reach the database, or the run was paused too long.';
    case 'request_not_approved':
      return 'The request is no longer awaiting the second party (expired, rejected or already used).';
    case 'request_expired':
    case 'challenge_expired':
      return 'The request or OTP expired (OTP lasts OTP_TTL_SECONDS, default 180 s; the request 10 min). Re-run the rehearsal.';
    case 'otp_locked_out':
      return 'Too many wrong codes (2 attempts per challenge): the request is locked out. Re-run for a fresh request.';
    case 'grant_provider_unavailable':
      return 'The Worker cannot sign or publish grants: GRANT_SIGNING_PRIVATE_KEY, GRANT_SIGNING_KEY_ID, EMQX_API_URL, EMQX_APP_ID or EMQX_APP_SECRET is missing or invalid (npx wrangler secret list; npx wrangler tail shows grant_providers.not_configured / invalid).';
    case 'grant_delivery_failed':
      return 'The Worker signed the grant but EMQX\'s REST publish did not return 200. In npx wrangler tail, unlock_grant.delivery_failed gives the reason: no_subscriber (nobody subscribed to the commands topic, ACL denies the subscribe), broker_auth (EMQX_APP_ID/SECRET wrong), broker_unreachable (EMQX_API_URL wrong or not https), broker_http_NNN.';
    case 'not_configured':
      return 'The Worker has no database or settings: the HYPERDRIVE binding (wrangler.jsonc), SUPABASE_URL, OTP_HASH_PEPPER or OTP_ENCRYPTION_KEY is missing. npx wrangler tail shows config.missing / config.invalid.';
    case 'internal_error':
      return 'Unhandled Worker error, most often the database: Hyperdrive config/password, the access_lock_api role, or the migrations not applied. npx wrangler tail shows request.failed with the cause.';
    default:
  }
  if (text.includes('challenge envelope is unavailable')) {
    return 'The OTP could not be decrypted: OTP_ENCRYPTION_KEY changed after the request was approved, or is invalid.';
  }
  if (status === 401) return 'Not signed in or the token was refused.';
  if (status === 403) return `Access denied${step ? ` for "${step}"` : ''}: check enrollment, device approval and admin role for this account.`;
  if (status === 404) return 'Not found. Wrong WORKER_URL path/version, a route that is not deployed, or an ID that does not exist.';
  if (status >= 500) return 'Worker or upstream failure. npx wrangler tail shows the cause (Hyperdrive/Supabase connection, missing secrets).';
  return 'Unexpected response; compare with docs/API_CONTRACT.md.';
}

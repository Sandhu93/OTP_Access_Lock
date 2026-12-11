/** Signed unlock grants: the only thing that makes the lock actuate.
 *
 * The lock re-serializes the received `grant` object with cJSON and verifies the ES256 signature
 * over those bytes, so the claims are signed exactly as they appear in the envelope: compact JSON,
 * keys in this order, ASCII only (docs/DEVICE_MQTT_PROTOCOL.md).
 */
import {toBase64Url, utf8} from './encoding.ts';

export interface GrantClaims {
  grant_id: string;
  request_id: string;
  tenant_id: string;
  locker_id: string;
  required_presence_ids: string[];
  issued_at: number;
  expires_at: number;
  key_id: string;
  nonce: string;
}

export function canonicalClaims(claims: GrantClaims): Uint8Array {
  const ordered: GrantClaims = {
    grant_id: claims.grant_id,
    request_id: claims.request_id,
    tenant_id: claims.tenant_id,
    locker_id: claims.locker_id,
    required_presence_ids: [...claims.required_presence_ids],
    issued_at: claims.issued_at,
    expires_at: claims.expires_at,
    key_id: claims.key_id,
    nonce: claims.nonce,
  };
  const text = JSON.stringify(ordered);
  if (!/^[\x20-\x7e]*$/.test(text)) throw new Error('grant claims must be printable ASCII');
  return utf8(text);
}

export function buildEnvelope(claims: GrantClaims, signature: Uint8Array): string {
  const grant = new TextDecoder().decode(canonicalClaims(claims));
  return `{"grant":${grant},"signature":"${toBase64Url(signature)}","algorithm":"ES256"}`;
}

/** Signs grant bytes with ES256 and returns the raw 64-byte r||s signature. */
export interface GrantSigner {
  readonly keyId: string;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

/** Delivers a signed grant to the lock's command topic. Resolves only when the broker confirms
 * delivery to a connected subscriber; otherwise throws GrantDeliveryFailed. */
export interface GrantPublisher {
  publish(tenantId: string, lockerId: string, grantId: string, payload: string): Promise<void>;
}

/** Signing or delivery is not configured: fail closed, nothing was sent. */
export class GrantProviderUnavailable extends Error {}

/** The broker did not confirm delivery. `reason` is a short code safe to store and log. */
export class GrantDeliveryFailed extends Error {
  constructor(readonly reason: string, message: string) {
    super(message);
  }
}

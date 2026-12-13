/** The real grant signer (ES256 key held as a Worker secret) and publisher (EMQX HTTP API).
 *
 * Both are null unless fully configured, so issuing a grant fails closed. Nothing here logs a key,
 * a credential, a grant payload or a broker response body. */
import {fromBase64, toBase64, utf8} from './encoding.ts';
import type {Env} from './env.ts';
import {GrantDeliveryFailed, type GrantPublisher, type GrantSigner} from './grants.ts';
import {isUuid} from './http.ts';

const ECDSA_P256 = {name: 'ECDSA', namedCurve: 'P-256'} as const;
/** The lock's DEMO_SIGNING_KEY_ID must be identical, and it is part of the signed claims. */
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const PUBLISH_TIMEOUT_MS = 5000;

/** `privateKey` is base64 PKCS#8 DER. WebCrypto returns raw 64-byte r||s signatures, which is the
 * form the lock's PSA verifier takes. */
export async function es256Signer(privateKey: string, keyId: string): Promise<GrantSigner> {
  if (!KEY_ID.test(keyId)) throw new Error('GRANT_SIGNING_KEY_ID has an invalid format');
  const key = await crypto.subtle.importKey('pkcs8', fromBase64(privateKey), ECDSA_P256, false, ['sign']);
  return {
    keyId,
    async sign(message) {
      return new Uint8Array(await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, key, message));
    },
  };
}

export interface EmqxOptions {
  /** The deployment's API base, e.g. https://<host>:8443/api/v5. */
  apiUrl: string;
  appId: string;
  appSecret: string;
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

/** Publishes to the lock's command topic with QoS 1, never retained.
 *
 * EMQX answers 200 when the message reached at least one subscriber and 202 when there was none.
 * Only 200 counts as delivered. Any subscriber counts, so the broker's authorization rules must
 * let nobody but the lock subscribe to its command topic. */
export function emqxPublisher(options: EmqxOptions): GrantPublisher {
  const base = options.apiUrl.trim().replace(/\/+$/, '');
  if (!base.startsWith('https://')) throw new Error('EMQX_API_URL must use https://');
  const authorization = `Basic ${toBase64(utf8(`${options.appId}:${options.appSecret}`))}`;
  const send = options.fetchImpl ?? ((input: string, init: RequestInit) => fetch(input, init));

  return {
    async publish(tenantId, lockerId, _grantId, payload) {
      if (!isUuid(tenantId) || !isUuid(lockerId)) {
        throw new GrantDeliveryFailed('invalid_topic', 'tenant or locker ID is not a UUID');
      }
      let status: number;
      try {
        const response = await send(`${base}/publish`, {
          method: 'POST',
          headers: {Authorization: authorization, 'Content-Type': 'application/json'},
          body: JSON.stringify({topic: `locks/${tenantId}/${lockerId}/commands`, payload, qos: 1, retain: false}),
          // A redirect must not carry the credentials anywhere else.
          redirect: 'manual',
          signal: AbortSignal.timeout(options.timeoutMs ?? PUBLISH_TIMEOUT_MS),
        });
        status = response.status;
        await response.body?.cancel();
      } catch {
        throw new GrantDeliveryFailed('broker_unreachable', 'the broker did not answer');
      }
      if (status === 200) return;
      if (status === 202) throw new GrantDeliveryFailed('no_subscriber', 'the lock is not subscribed');
      if (status === 401 || status === 403) throw new GrantDeliveryFailed('broker_auth', 'the broker refused the API key');
      throw new GrantDeliveryFailed(`broker_http_${status}`, 'the broker did not accept the grant');
    },
  };
}

export interface GrantProviders {
  signer: GrantSigner | null;
  publisher: GrantPublisher | null;
}

let cache: {fingerprint: string; providers: Promise<GrantProviders>} | null = null;

/** Builds both providers from the Worker's settings, reusing them while the settings are unchanged. */
export function grantProviders(env: Env): Promise<GrantProviders> {
  const fingerprint = JSON.stringify([
    env.GRANT_SIGNING_PRIVATE_KEY, env.GRANT_SIGNING_KEY_ID, env.EMQX_API_URL, env.EMQX_APP_ID, env.EMQX_APP_SECRET,
  ]);
  if (cache?.fingerprint !== fingerprint) cache = {fingerprint, providers: build(env)};
  return cache.providers;
}

async function build(env: Env): Promise<GrantProviders> {
  const missing = (['GRANT_SIGNING_PRIVATE_KEY', 'GRANT_SIGNING_KEY_ID', 'EMQX_API_URL', 'EMQX_APP_ID', 'EMQX_APP_SECRET'] as const)
    .filter(name => !env[name]);
  if (missing.length > 0) {
    console.warn(JSON.stringify({event: 'grant_providers.not_configured', missing}));
    return {signer: null, publisher: null};
  }
  try {
    return {
      signer: await es256Signer(env.GRANT_SIGNING_PRIVATE_KEY!, env.GRANT_SIGNING_KEY_ID!),
      publisher: emqxPublisher({apiUrl: env.EMQX_API_URL!, appId: env.EMQX_APP_ID!, appSecret: env.EMQX_APP_SECRET!}),
    };
  } catch (error) {
    // The error name only: key import messages are not worth the risk of echoing input.
    console.error(JSON.stringify({event: 'grant_providers.invalid', error: error instanceof Error ? error.name : 'unknown'}));
    return {signer: null, publisher: null};
  }
}

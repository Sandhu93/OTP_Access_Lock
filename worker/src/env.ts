/** Worker bindings, variables and secrets. Secrets are set with `wrangler secret put` (production)
 * or in the gitignored `.dev.vars` file (local); see worker/README.md. */
export interface Env {
  /** Hyperdrive binding to Supabase Postgres, connecting as access_lock_api. */
  HYPERDRIVE?: Hyperdrive;
  /** Direct connection string, used only when there is no Hyperdrive binding (tests). */
  DATABASE_URL?: string;
  /** https://<project-ref>.supabase.co, used to verify Supabase Auth access tokens. */
  SUPABASE_URL: string;
  /** Comma-separated dashboard origins allowed by CORS. */
  ALLOWED_ORIGINS?: string;
  /** Secret: base64 key (>= 32 bytes) mixed into OTP hashes, so a database copy alone cannot
   * be used to brute-force OTPs. */
  OTP_HASH_PEPPER?: string;
  /** Secret: base64 AES-256 key for the OTP envelope the second party's app retrieves. */
  OTP_ENCRYPTION_KEY?: string;
  /** Secret: base64 PKCS#8 P-256 private key that signs unlock grants. */
  GRANT_SIGNING_PRIVATE_KEY?: string;
  /** Key ID in each grant; must equal the lock firmware's DEMO_SIGNING_KEY_ID. */
  GRANT_SIGNING_KEY_ID?: string;
  /** EMQX deployment API base (https://<host>:8443/api/v5) and its API key. */
  EMQX_API_URL?: string;
  EMQX_APP_ID?: string;
  EMQX_APP_SECRET?: string;
  /** Grant delivery straight over MQTT 5 + TLS (preferred when all three are set):
   * mqtts://<host>:8883 and the broker user the Worker publishes as. */
  MQTT_BROKER_URL?: string;
  MQTT_USERNAME?: string;
  MQTT_PASSWORD?: string;
  /** Secret (>= 32 characters) the EMQX rule sends when it forwards lock events. */
  LOCK_EVENT_SECRET?: string;
  OTP_TTL_SECONDS?: string;
  GRANT_TTL_SECONDS?: string;
  /** "true" only for a local demo: new phones are activated without admin review. */
  AUTO_APPROVE_DEVICES?: string;
  /** "true" to require a Supabase MFA session (aal2) for dashboard admin routes. */
  REQUIRE_ADMIN_MFA?: string;
}

export interface Config {
  supabaseUrl: string;
  allowedOrigins: string[];
  otpTtlSeconds: number;
  grantTtlSeconds: number;
  autoApproveDevices: boolean;
  requireAdminMfa: boolean;
  /** Null (lock events refused) unless a long enough secret is set. */
  lockEventSecret: string | null;
}

/** Bounds mirror the database checks: OTPs live at most 10 minutes, and grants at most
 * 120 seconds, the lock firmware's lifetime cap. */
export function loadConfig(env: Env): Config {
  if (!env.SUPABASE_URL || !/^https?:\/\/[^/]+$/.test(env.SUPABASE_URL.replace(/\/$/, ''))) {
    throw new Error('SUPABASE_URL must be the project URL, e.g. https://<ref>.supabase.co');
  }
  return {
    supabaseUrl: env.SUPABASE_URL.replace(/\/$/, ''),
    allowedOrigins: (env.ALLOWED_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean),
    otpTtlSeconds: boundedInt(env.OTP_TTL_SECONDS, 180, 30, 600),
    grantTtlSeconds: boundedInt(env.GRANT_TTL_SECONDS, 45, 10, 120),
    autoApproveDevices: env.AUTO_APPROVE_DEVICES === 'true',
    requireAdminMfa: env.REQUIRE_ADMIN_MFA === 'true',
    lockEventSecret: (env.LOCK_EVENT_SECRET?.length ?? 0) >= 32 ? env.LOCK_EVENT_SECRET! : null,
  };
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}

/** Cloudflare Worker entry point for the Access Lock API. */
import {supabaseTokenVerifier} from './auth.ts';
import {handleRequest} from './app.ts';
import {connect} from './db.ts';
import {loadConfig, type Env} from './env.ts';
import {lockEventPuller} from './lock-events.ts';
import {OtpCrypto} from './otp.ts';
import {grantProviders} from './providers.ts';

let otpCache: {pepper: string; key: string; crypto: Promise<OtpCrypto>} | null = null;

function otpCrypto(env: Env): Promise<OtpCrypto> {
  const pepper = env.OTP_HASH_PEPPER ?? '';
  const key = env.OTP_ENCRYPTION_KEY ?? '';
  if (!otpCache || otpCache.pepper !== pepper || otpCache.key !== key) {
    otpCache = {pepper, key, crypto: OtpCrypto.create(pepper, key)};
  }
  return otpCache.crypto;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const connectionString = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
    if (!connectionString) {
      console.error(JSON.stringify({event: 'config.missing', setting: 'HYPERDRIVE or DATABASE_URL'}));
      return Response.json({detail: 'The service is not configured.', error_code: 'not_configured'}, {status: 503});
    }
    let config;
    let otp;
    try {
      config = loadConfig(env);
      otp = await otpCrypto(env);
    } catch (error) {
      console.error(JSON.stringify({event: 'config.invalid', error: error instanceof Error ? error.message : 'unknown'}));
      return Response.json({detail: 'The service is not configured.', error_code: 'not_configured'}, {status: 503});
    }
    const sql = connect(connectionString);
    try {
      return await handleRequest(request, {
        sql,
        config,
        otp,
        verifyToken: supabaseTokenVerifier(config.supabaseUrl),
        // Both are null until configured: grant issuance then fails closed with a 503.
        ...await grantProviders(env),
        // Null unless the MQTT settings exist; the app's status poll then pulls lock results.
        lockEvents: lockEventPuller(env),
      });
    } finally {
      ctx.waitUntil(sql.end({timeout: 5}));
    }
  },
} satisfies ExportedHandler<Env>;

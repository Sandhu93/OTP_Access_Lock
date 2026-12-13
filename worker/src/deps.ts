import type {TokenVerifier} from './auth.ts';
import type {Sql} from './db.ts';
import type {Config} from './env.ts';
import type {GrantPublisher, GrantSigner} from './grants.ts';
import type {LockEventPuller} from './lock-events.ts';
import type {OtpCrypto} from './otp.ts';

/** Everything a request handler needs, built once per request in index.ts (or by the tests). */
export interface Deps {
  sql: Sql;
  config: Config;
  verifyToken: TokenVerifier;
  otp: OtpCrypto;
  /** Null until grant signing and delivery are configured: issuing a grant then fails closed. */
  signer: GrantSigner | null;
  publisher: GrantPublisher | null;
  /** Pulls lock results straight from the broker; absent or null when MQTT is not configured. */
  lockEvents?: LockEventPuller | null;
}

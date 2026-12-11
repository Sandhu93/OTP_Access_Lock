/** Supabase Auth access-token verification.
 *
 * Tokens are verified locally against the project's published signing keys (JWKS), so no call to
 * Supabase is needed per request. Only asymmetric keys are accepted: a project still on the legacy
 * shared HS256 secret has an empty key set and every request fails closed.
 */
import {createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey} from 'jose';
import {ApiError, isUuid} from './http.ts';

export interface Principal {
  /** Supabase Auth user ID (auth.users.id). */
  userId: string;
  email: string;
  name: string;
  /** Authenticator assurance level: aal2 after an MFA challenge. */
  aal: string;
}

export type TokenVerifier = (token: string) => Promise<Principal>;

const keySets = new Map<string, JWTVerifyGetKey>();

export function supabaseTokenVerifier(supabaseUrl: string): TokenVerifier {
  let keySet = keySets.get(supabaseUrl);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`), {
      cacheMaxAge: 10 * 60 * 1000,
      cooldownDuration: 30 * 1000,
    });
    keySets.set(supabaseUrl, keySet);
  }
  return tokenVerifier(keySet, `${supabaseUrl}/auth/v1`);
}

export function tokenVerifier(keySet: JWTVerifyGetKey, issuer: string): TokenVerifier {
  return async token => {
    try {
      const {payload} = await jwtVerify(token, keySet, {
        issuer,
        audience: 'authenticated',
        algorithms: ['ES256', 'RS256'],
        requiredClaims: ['sub', 'exp'],
      });
      if (payload.role !== 'authenticated' || !isUuid(payload.sub)) {
        throw new ApiError(401, 'a signed-in user session is required', 'not_authenticated');
      }
      const metadata = (payload.user_metadata ?? {}) as Record<string, unknown>;
      const email = typeof payload.email === 'string' ? payload.email : '';
      const name = [metadata.full_name, metadata.name].find(value => typeof value === 'string') as string | undefined;
      return {
        userId: payload.sub.toLowerCase(),
        email,
        name: name ?? email,
        aal: typeof payload.aal === 'string' ? payload.aal : 'aal1',
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const expired = error instanceof errors.JWTExpired;
      throw new ApiError(401, expired ? 'session has expired; sign in again' : 'invalid session token', expired ? 'session_expired' : 'not_authenticated');
    }
  };
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

export async function requirePrincipal(request: Request, verify: TokenVerifier): Promise<Principal> {
  const token = bearerToken(request);
  if (!token) throw new ApiError(401, 'a signed-in user session is required', 'not_authenticated');
  return verify(token);
}

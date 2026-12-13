/** Supabase Auth session for the dashboard (demo grade).
 *
 * Plain fetch against the GoTrue REST API; no supabase-js. The access and refresh tokens live in
 * sessionStorage, so they vanish when the tab closes. The publishable key is public by design.
 */
const SUPABASE_URL = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || '';
const STORAGE_KEY = 'acl.dashboard.session';
/** Refresh this many seconds before the access token expires. */
const REFRESH_MARGIN_SECONDS = 60;

export type AuthErrorCode = 'not_configured' | 'unreachable' | 'invalid_credentials' | 'no_session' | 'session_expired' | 'failed';

/** A sign-in or session problem, with a code the UI can branch on. */
export class AuthError extends Error {
  readonly code: AuthErrorCode;
  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

export type StoredSession = {accessToken: string; refreshToken: string; expiresAt: number; email: string};

type TokenResponse = {
  access_token?: string; refresh_token?: string; expires_in?: number; expires_at?: number;
  user?: {email?: string};
  error_description?: string; msg?: string; message?: string; error_code?: string;
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

function storage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; }
}

export function readSession(): StoredSession | null {
  const raw = storage()?.getItem(STORAGE_KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<StoredSession>;
    if (typeof value.accessToken === 'string' && typeof value.refreshToken === 'string' && typeof value.expiresAt === 'number') {
      return {accessToken: value.accessToken, refreshToken: value.refreshToken, expiresAt: value.expiresAt, email: value.email ?? ''};
    }
  } catch { /* fall through */ }
  return null;
}

export function clearSession(): void {
  storage()?.removeItem(STORAGE_KEY);
}

function saveSession(body: TokenResponse, fallbackEmail: string): StoredSession {
  if (!body.access_token || !body.refresh_token) throw new AuthError('failed', 'The sign-in service returned an unexpected response.');
  const session: StoredSession = {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: typeof body.expires_at === 'number' ? body.expires_at : nowSeconds() + (body.expires_in ?? 3600),
    email: body.user?.email ?? fallbackEmail,
  };
  storage()?.setItem(STORAGE_KEY, JSON.stringify(session));
  return session;
}

function requireConfig(): void {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    throw new AuthError('not_configured', 'Sign-in is not configured: NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY must be set when the dashboard is built.');
  }
}

async function tokenRequest(grantType: 'password' | 'refresh_token', payload: Record<string, string>): Promise<{status: number; body: TokenResponse}> {
  requireConfig();
  let response: Response;
  try {
    response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=${grantType}`, {
      method: 'POST',
      headers: {apikey: SUPABASE_KEY, 'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
  } catch {
    throw new AuthError('unreachable', 'Could not reach the Supabase sign-in service. Check your network connection.');
  }
  const body = await response.json().catch(() => ({})) as TokenResponse;
  return {status: response.status, body};
}

export async function signIn(email: string, password: string): Promise<StoredSession> {
  const {status, body} = await tokenRequest('password', {email, password});
  if (status >= 200 && status < 300) return saveSession(body, email);
  if (status === 400 || status === 401 || status === 422) {
    throw new AuthError('invalid_credentials', 'Wrong email or password.');
  }
  throw new AuthError('failed', `Sign-in failed (${status}): ${(body.msg || body.message || body.error_description || 'unknown error').slice(0, 160)}`);
}

let refreshing: Promise<StoredSession> | null = null;

/** Exchanges the refresh token for a new session. Concurrent callers share one request. */
export function refreshSession(): Promise<StoredSession> {
  if (refreshing) return refreshing;
  const current = readSession();
  if (!current) return Promise.reject(new AuthError('no_session', 'You are not signed in.'));
  refreshing = (async () => {
    const {status, body} = await tokenRequest('refresh_token', {refresh_token: current.refreshToken});
    if (status >= 200 && status < 300) return saveSession(body, current.email);
    clearSession();
    throw new AuthError('session_expired', 'Your session has expired. Sign in again.');
  })().finally(() => { refreshing = null; });
  return refreshing;
}

/** A valid access token, refreshing it first when it is about to expire. */
export async function getAccessToken(): Promise<string> {
  const session = readSession();
  if (!session) throw new AuthError('no_session', 'You are not signed in.');
  if (session.expiresAt - nowSeconds() > REFRESH_MARGIN_SECONDS) return session.accessToken;
  return (await refreshSession()).accessToken;
}

export async function signOut(): Promise<void> {
  const session = readSession();
  clearSession();
  if (!session || !SUPABASE_URL || !SUPABASE_KEY) return;
  try {
    await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
      method: 'POST',
      headers: {apikey: SUPABASE_KEY, Authorization: `Bearer ${session.accessToken}`},
    });
  } catch { /* the local session is already gone; revoking the refresh token is best effort */ }
}

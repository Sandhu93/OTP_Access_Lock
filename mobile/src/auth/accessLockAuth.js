import {useCallback, useEffect, useRef, useState} from 'react';
import {NativeModules} from 'react-native';
import {MOBILE_PUBLIC_ORIGIN, SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL} from '../config/localDemo';
import {expiresSoon, refreshSession, signInWithPassword} from './supabaseAuth';

// Kept for call sites that need the Worker base URL.
export const MOBILE_API_BASE_URL = MOBILE_PUBLIC_ORIGIN;

const SESSION_KEY = 'access_lock_supabase_session';
// Sessions written by the old Django/OIDC builds are not valid against the Worker; drop them.
const OLD_SESSION_KEYS = ['access_lock_auth_session', 'oidc_session', 'oidc_pending'];
const secureStore = NativeModules.AccessLockSecureStore;
const supabaseConfig = {supabaseUrl: SUPABASE_URL, publishableKey: SUPABASE_PUBLISHABLE_KEY};

async function readSession() {
  const value = await secureStore.getItem(SESSION_KEY);
  return value ? JSON.parse(value) : null;
}

async function writeSession(session) {
  await secureStore.setItem(SESSION_KEY, JSON.stringify(session));
}

export function useAccessLockAuth() {
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const refreshing = useRef(null);

  useEffect(() => {
    let active = true;
    (async () => {
      await Promise.all(OLD_SESSION_KEYS.map(key => secureStore.removeItem(key).catch(() => {})));
      return readSession();
    })()
      .then(stored => { if (active) setSession(stored); })
      .catch(nextError => { if (active) setError(nextError?.message || 'Unable to read the saved session.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const signIn = useCallback(async ({email, password} = {}) => {
    try {
      const next = await signInWithPassword({...supabaseConfig, email, password});
      await writeSession(next);
      setSession(next);
      setError('');
    } catch (nextError) {
      setError(nextError?.message || 'Unable to sign in');
      throw nextError;
    }
  }, []);

  const clearSession = useCallback(async () => {
    await secureStore.removeItem(SESSION_KEY);
    setSession(null);
  }, []);

  // Returns a valid access token, refreshing it with the stored refresh token when it is about to
  // expire (or when forceRefresh is set after the Worker rejected it). Returns '' when signed out.
  const getAccessToken = useCallback(async (forceRefresh = false) => {
    const current = await readSession();
    if (!current) return '';
    if (!forceRefresh && !expiresSoon(current)) return current.accessToken;
    if (!current.refreshToken) {
      if (expiresSoon(current, Date.now(), 0)) { await clearSession(); return ''; }
      return current.accessToken;
    }
    // Refresh tokens rotate, so concurrent callers must share one refresh.
    if (!refreshing.current) {
      refreshing.current = refreshSession({...supabaseConfig, session: current})
        .then(async next => { await writeSession(next); setSession(next); return next; })
        .finally(() => { refreshing.current = null; });
    }
    try {
      return (await refreshing.current).accessToken;
    } catch (refreshError) {
      // An explicit rejection (revoked or reused refresh token) ends the session; a network error keeps it.
      if (refreshError?.status >= 400 && refreshError?.status < 500) {
        await clearSession();
        setError('Your session has expired. Sign in again.');
        return '';
      }
      if (!expiresSoon(current, Date.now(), 0)) return current.accessToken;
      throw refreshError;
    }
  }, [clearSession]);

  const signOut = useCallback(async () => {
    await clearSession();
    setError('');
  }, [clearSession]);

  return {session, loading, error, isSignedIn: Boolean(session?.accessToken), signIn, signOut, getAccessToken};
}

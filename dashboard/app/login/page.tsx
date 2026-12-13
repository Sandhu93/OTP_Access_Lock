'use client';

import Image from 'next/image';
import {FormEvent, useEffect, useState} from 'react';
import {ApiError, apiBaseUrl, dashboardApi} from '@/lib/api';
import {AuthError, readSession, signIn} from '@/lib/session';

type ApiState = 'checking' | 'ok' | 'unreachable';

function signInMessage(error: unknown): string {
  if (error instanceof AuthError) return error.message;
  if (error instanceof ApiError) {
    if (error.code === 'unreachable') return error.message;
    if (error.status === 403) return 'This account is signed in but is not an administrator of any organization.';
    return `The API rejected the sign-in (${error.status}): ${error.message}`;
  }
  return error instanceof Error ? error.message : 'Sign-in failed.';
}

export default function LoginPage() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [apiState, setApiState] = useState<ApiState>('checking');

  useEffect(() => {
    let active = true;
    if (new URLSearchParams(window.location.search).get('reason') === 'expired') setNotice('Your session expired. Sign in again.');
    // Already signed in with a still-usable session: go straight to the dashboard.
    if (readSession()) window.location.replace('/');
    dashboardApi.getAuthConfig()
      .then(() => { if (active) setApiState('ok'); })
      .catch(() => { if (active) setApiState('unreachable'); });
    return () => { active = false; };
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await signIn(email.trim(), password);
      // Only tenant members may use the dashboard; check before leaving the sign-in page.
      const me = await dashboardApi.getAuthMe();
      if (!me.authenticated || !me.memberships?.length) {
        await dashboardApi.signOut();
        setError(`${email.trim()} signed in, but it is not an administrator of any organization.`);
        setBusy(false);
        return;
      }
      window.location.assign('/');
    } catch (loginError) {
      if (!(loginError instanceof AuthError && loginError.code === 'invalid_credentials')) await dashboardApi.signOut();
      setError(signInMessage(loginError));
      setBusy(false);
    }
  };

  return (
    <main className="login-shell">
      <section className="login-card" aria-labelledby="login-title">
        <Image className="login-brand-logo" src="/muthoot-finance-logo.png" alt="Muthoot Finance" width={240} height={78} priority />
        <p className="topbar-kicker">SECURE ACCESS CONTROL</p>
        <h1 id="login-title">Sign in to the control center</h1>
        <p className="login-copy">Sign in with your administrator email and password.</p>
        <form className="login-form" onSubmit={submit}>
          <label htmlFor="email">Email</label>
          <input id="email" type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required />
          <label htmlFor="password">Password</label>
          <input id="password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          {notice ? <p className="login-note" role="status">{notice}</p> : null}
          {error ? <p className="login-error" role="alert">{error}</p> : null}
          {apiState === 'unreachable' ? <p className="login-error" role="alert">The API at {apiBaseUrl || 'this origin'} is not reachable. Start the Worker or check NEXT_PUBLIC_API_BASE_URL.</p> : null}
          <button className="primary-button login-button" type="submit" disabled={busy || !email || !password}>
            {busy ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  );
}

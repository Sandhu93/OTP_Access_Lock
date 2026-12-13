// Supabase Auth (GoTrue) REST helpers: email + password sign-in and refresh-token exchange.
// Pure functions (config and fetch are injected) so they can be unit-tested with node --test.

function authUrl(supabaseUrl, grantType) {
  return `${String(supabaseUrl).replace(/\/$/, '')}/auth/v1/token?grant_type=${grantType}`;
}

function friendlyAuthError(status, body) {
  const code = body?.error_code || body?.error || '';
  if (code === 'invalid_credentials' || code === 'invalid_grant' || (status === 400 && /invalid login/i.test(body?.msg || body?.error_description || ''))) {
    return 'Incorrect email or password.';
  }
  if (code === 'email_not_confirmed') return 'This email address has not been confirmed yet. Ask the administrator.';
  if (code === 'over_request_rate_limit' || status === 429) return 'Too many sign-in attempts. Wait a minute and try again.';
  if (code === 'refresh_token_not_found' || code === 'refresh_token_already_used' || code === 'session_expired') {
    return 'Your session has expired. Sign in again.';
  }
  const detail = body?.msg || body?.error_description || body?.message;
  return detail ? `Sign-in failed: ${detail}` : `Sign-in failed (${status}).`;
}

async function postToken({supabaseUrl, publishableKey, fetchImpl, grantType, payload}) {
  let response;
  try {
    response = await fetchImpl(authUrl(supabaseUrl, grantType), {
      method: 'POST',
      headers: {apikey: publishableKey, 'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
  } catch (cause) {
    const error = new Error('Could not reach the sign-in service. Check the phone has internet access.');
    error.status = 0;
    error.cause = cause;
    throw error;
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(friendlyAuthError(response.status, body));
    error.status = response.status;
    error.errorCode = body?.error_code || body?.error || '';
    throw error;
  }
  if (!body.access_token) {
    const error = new Error('The sign-in service returned no access token.');
    error.status = response.status;
    throw error;
  }
  return body;
}

// Session shape stored in AccessLockSecureStore.
function toSession(body, previous, now = Date.now()) {
  const expiresAtMs = body.expires_at ? body.expires_at * 1000 : now + (body.expires_in || 3600) * 1000;
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token || previous?.refreshToken || '',
    accessTokenExpirationDate: new Date(expiresAtMs).toISOString(),
    email: body.user?.email || previous?.email || '',
  };
}

async function signInWithPassword({supabaseUrl, publishableKey, email, password, fetchImpl = fetch, now = Date.now()}) {
  const body = await postToken({
    supabaseUrl, publishableKey, fetchImpl, grantType: 'password',
    payload: {email: String(email).trim().toLowerCase(), password},
  });
  return toSession(body, null, now);
}

async function refreshSession({supabaseUrl, publishableKey, session, fetchImpl = fetch, now = Date.now()}) {
  const body = await postToken({
    supabaseUrl, publishableKey, fetchImpl, grantType: 'refresh_token',
    payload: {refresh_token: session.refreshToken},
  });
  return toSession(body, session, now);
}

function expiresSoon(session, now = Date.now(), marginMs = 60_000) {
  return !session?.accessToken || !session?.accessTokenExpirationDate || Date.parse(session.accessTokenExpirationDate) < now + marginMs;
}

module.exports = {expiresSoon, friendlyAuthError, refreshSession, signInWithPassword, toSession};

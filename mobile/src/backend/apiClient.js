// Backend client for the authenticated mobile flow (Cloudflare Worker, /api/v1/mobile/...).
// CommonJS and dependency-free so node --test can exercise it. The caller supplies the Supabase
// access token (getAccessToken) and the approved device id (getDeviceId).

const {friendlyApiMessage} = require('./apiErrors');

function createAccessLockApi({baseUrl, getAccessToken, getDeviceId = async () => '', fetchImpl = fetch, timeoutMs = 15000}) {
  async function send(path, init, forceRefresh) {
    const token = await getAccessToken(forceRefresh);
    const headers = {'Content-Type': 'application/json', ...(init.headers || {})};
    if (token) headers.Authorization = `Bearer ${token}`;
    const deviceId = await getDeviceId();
    if (deviceId) headers['X-Device-ID'] = deviceId;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    let timeoutId;
    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller?.abort();
        reject(new Error(`Access Lock request timed out (${init.method || 'GET'} ${path})`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([fetchImpl(`${baseUrl.replace(/\/$/, '')}${path}`, {...init, headers, ...(controller ? {signal: controller.signal} : {})}), timeout]);
    } catch (cause) {
      console.warn('[AccessLock] API request failed', {method: init.method || 'GET', path, timeout: timedOut});
      throw timedOut ? cause : new Error(`Could not reach Access Lock (${init.method || 'GET'} ${path}): ${cause?.message || 'network error'}`);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function request(path, init = {}) {
    let response = await send(path, init, false);
    // An access token can be rejected just after it expires (clock skew); refresh once and retry.
    if (response.status === 401) response = await send(path, init, true);
    if (!response.ok) {
      const contentType = response.headers.get('content-type') || '';
      const body = contentType.includes('application/json') ? await response.json().catch(() => null) : null;
      const error = new Error(friendlyApiMessage(body?.error_code, body?.detail, response.status));
      error.status = response.status;
      error.errorCode = body?.error_code || '';
      error.body = body;
      console.warn('[AccessLock] API returned an error', {method: init.method || 'GET', path, status: response.status, errorCode: error.errorCode});
      throw error;
    }
    if (response.status === 204) return null;
    return response.json();
  }

  return {
    registerDevice: payload => request('/api/v1/mobile/devices/register', {method: 'POST', body: JSON.stringify(payload)}),
    getDeviceEnrollmentStatus: deviceId => request(`/api/v1/mobile/devices/${deviceId}/enrollment-status`),
    listEligibleSecondParties: lockerId => request(`/api/v1/mobile/eligible-second-parties?locker_id=${encodeURIComponent(lockerId)}`),
    createUnlockRequest: payload => request('/api/v1/mobile/unlock-requests', {method: 'POST', body: JSON.stringify(payload)}),
    listUnlockRequests: () => request('/api/v1/mobile/unlock-requests'),
    createLockerPresenceSession: payload => request('/api/v1/mobile/locker-presence-sessions', {method: 'POST', body: JSON.stringify(payload)}),
    getUnlockRequest: requestId => request(`/api/v1/mobile/unlock-requests/${requestId}`),
    createPresenceSession: payload => request('/api/v1/mobile/presence-sessions', {method: 'POST', body: JSON.stringify(payload)}),
    heartbeatPresence: (sessionId, payload = {}) => request(`/api/v1/mobile/presence-sessions/${sessionId}/heartbeat`, {method: 'PATCH', body: JSON.stringify(payload)}),
    endPresenceSession: sessionId => request(`/api/v1/mobile/presence-sessions/${sessionId}`, {method: 'DELETE'}),
    getOtpChallenge: challengeId => request(`/api/v1/mobile/otp-challenges/${challengeId}`),
    verifyOtpChallenge: (challengeId, otp) => request(`/api/v1/mobile/otp-challenges/${challengeId}/verify`, {method: 'POST', body: JSON.stringify({otp})}),
  };
}

module.exports = {createAccessLockApi};

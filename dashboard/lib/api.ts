import {AuthError, clearSession, getAccessToken, refreshSession, signOut} from './session';

// Local `npm run dev` falls back to `wrangler dev`; a built dashboard must set NEXT_PUBLIC_API_BASE_URL.
const configuredApiBase = (process.env.NEXT_PUBLIC_API_BASE_URL || (process.env.NODE_ENV === 'development' ? 'http://127.0.0.1:8787' : '')).replace(/\/$/, '');
export const apiBaseUrl = configuredApiBase;

export type AuthMembership = {tenant_id: string; tenant_name: string; role: string};
export type AuthMe = {authenticated: boolean; user?: {id: string; email: string; name: string}; memberships?: AuthMembership[]};
export type AuthConfig = {mode: 'supabase'};
export type ApiOverview = {tenant: {id: string; name: string}; lockers: {total: number; online: number; attention: number}; requests: {pending_review: number; active: number}};
export type ApiUnlockRequest = {
  id: string; locker: string; locker_name: string; site_name: string; requester: string; requester_name: string;
  second_party: string | null; second_party_name: string | null; status: string; reason: string;
  admin_review_reason: string; requested_at: string; expires_at: string | null; otp_challenge_id: string | null; otp_delivery_status: string | null;
  grant_id?: string | null; grant_published_at?: string | null;
};
export type ApiLocker = {id: string; name: string; hardware_id: string; site: string; site_name: string; status: string; last_seen_at: string | null; firmware_version: string; policy?: {required_count: number; enrolled_count: number}};
export type ApiSite = {id: string; name: string; region: string; status: string};
export type ApiUser = {id: string; display_name: string; employee_id: string; title: string; status: string; created_at: string};
export type ApiDevice = {id: string; user: string; user_name: string; platform: string; status: string; last_seen_at: string | null; enrollment_requested_at: string; reviewed_at: string | null; review_reason: string; revoked_at: string | null};
export type ApiAuditEvent = {id: string; actor_type: string; actor_id: string | null; event_type: string; request_id: string | null; details: Record<string, unknown>; created_at: string};
export type ApiAlert = {id: string; locker: string | null; severity: string; category: string; message: string; acknowledged_at: string | null; created_at: string};

/** An API failure with the HTTP status and the Worker's machine-readable `error_code`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, message: string, code = '') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function send(path: string, init: RequestInit, token: string): Promise<Response> {
  const headers: Record<string, string> = {Accept: 'application/json', Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined)};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    return await fetch(`${configuredApiBase}${path}`, {...init, headers});
  } catch {
    throw new ApiError(0, `Could not reach the API at ${configuredApiBase || 'this origin'}. Check that the Worker is running and NEXT_PUBLIC_API_BASE_URL is correct.`, 'unreachable');
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response = await send(path, init, await getAccessToken());
  if (response.status === 401) {
    // The token may have been rejected before our clock thought it expired: refresh once and retry.
    const session = await refreshSession();
    response = await send(path, init, session.accessToken);
    if (response.status === 401) {
      clearSession();
      throw new AuthError('session_expired', 'Your session has expired. Sign in again.');
    }
  }
  if (!response.ok) {
    let detail = '';
    let code = '';
    if ((response.headers.get('content-type') ?? '').includes('application/json')) {
      const body = await response.json().catch(() => null) as {detail?: string; message?: string; error_code?: string} | null;
      detail = body?.detail || body?.message || '';
      code = body?.error_code || '';
    }
    throw new ApiError(response.status, detail ? detail.slice(0, 200) : `API request failed with status ${response.status}`, code);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

/** The auth/config probe needs no session; it only proves the Worker is reachable. */
async function getAuthConfig(): Promise<AuthConfig> {
  let response: Response;
  try {
    response = await fetch(`${configuredApiBase}/api/v1/auth/config`, {headers: {Accept: 'application/json'}});
  } catch {
    throw new ApiError(0, `Could not reach the API at ${configuredApiBase || 'this origin'}.`, 'unreachable');
  }
  if (!response.ok) throw new ApiError(response.status, `The API answered auth/config with status ${response.status}.`);
  return response.json() as Promise<AuthConfig>;
}

function tenantHeaders(tenantId: string): HeadersInit {
  return {'X-Tenant-ID': tenantId};
}

export const dashboardApi = {
  getAuthConfig,
  getAuthMe: () => request<AuthMe>('/api/v1/auth/me'),
  signOut,
  getOverview: (tenantId: string) => request<ApiOverview>('/api/v1/admin/overview', {headers: tenantHeaders(tenantId)}),
  getRequests: (tenantId: string) => request<ApiUnlockRequest[]>('/api/v1/admin/unlock-requests', {headers: tenantHeaders(tenantId)}),
  getLockers: (tenantId: string) => request<ApiLocker[]>('/api/v1/admin/lockers', {headers: tenantHeaders(tenantId)}),
  getSites: (tenantId: string) => request<ApiSite[]>('/api/v1/admin/sites', {headers: tenantHeaders(tenantId)}),
  getUsers: (tenantId: string) => request<ApiUser[]>('/api/v1/admin/users', {headers: tenantHeaders(tenantId)}),
  getDevices: (tenantId: string) => request<ApiDevice[]>('/api/v1/admin/devices', {headers: tenantHeaders(tenantId)}),
  getAuditEvents: (tenantId: string) => request<ApiAuditEvent[]>('/api/v1/admin/audit-events', {headers: tenantHeaders(tenantId)}),
  getAlerts: (tenantId: string) => request<ApiAlert[]>('/api/v1/admin/alerts', {headers: tenantHeaders(tenantId)}),
  approveUnlockRequest: (tenantId: string, requestId: string, reason: string) => request<ApiUnlockRequest>(
    `/api/v1/admin/unlock-requests/${requestId}/approve`,
    {method: 'POST', headers: tenantHeaders(tenantId), body: JSON.stringify({reason})},
  ),
  rejectUnlockRequest: (tenantId: string, requestId: string, reason: string) => request<ApiUnlockRequest>(
    `/api/v1/admin/unlock-requests/${requestId}/reject`,
    {method: 'POST', headers: tenantHeaders(tenantId), body: JSON.stringify({reason})},
  ),
  revokeUser: (tenantId: string, userId: string) => request<ApiUser>(`/api/v1/admin/users/${userId}/revoke`, {method: 'POST', headers: tenantHeaders(tenantId), body: JSON.stringify({})}),
  revokeDevice: (tenantId: string, deviceId: string) => request<ApiDevice>(`/api/v1/admin/devices/${deviceId}/revoke`, {method: 'POST', headers: tenantHeaders(tenantId), body: JSON.stringify({})}),
  approveDevice: (tenantId: string, deviceId: string, reason: string) => request<ApiDevice>(`/api/v1/admin/devices/${deviceId}/approve`, {method: 'POST', headers: tenantHeaders(tenantId), body: JSON.stringify({reason})}),
  rejectDevice: (tenantId: string, deviceId: string, reason: string) => request<ApiDevice>(`/api/v1/admin/devices/${deviceId}/reject`, {method: 'POST', headers: tenantHeaders(tenantId), body: JSON.stringify({reason})}),
};


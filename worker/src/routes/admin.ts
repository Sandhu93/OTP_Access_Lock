/** Dashboard API (`/api/v1/admin/...` and `/api/v1/auth/...`): the port of backend/core/views.py
 * for the routes the dashboard uses. Admins sign in with Supabase Auth; the tenant comes from
 * their membership (X-Tenant-ID when they have several). Admins review requests but never see
 * or submit an OTP.
 */
import {requirePrincipal, bearerToken} from '../auth.ts';
import {adminContext, adminMemberships, requireRole, INVENTORY_ROLES, REVIEWER_ROLES, type AdminContext} from '../context.ts';
import {withTenant, type Tx} from '../db.ts';
import type {Deps} from '../deps.ts';
import {ApiError, isUuid, json, optionalUuid, readJson, requireString} from '../http.ts';
import type {Router} from '../router.ts';
import {approveRequest, audit, normalizeStaleRequests, rejectRequest} from '../services.ts';
import {unlockRequestView, unlockRequestViews} from '../views.ts';

const REVIEW_DENIED = 'Only tenant owners and administrators can review unlock requests.';
const INVENTORY_DENIED = 'Only tenant owners, administrators, and operators can change inventory.';
const STATUS_FILTER = /^[a-z_]{1,40}$/;

export function registerAdminRoutes(router: Router): void {
  const admin = '/api/v1/admin';
  router
    .on('GET', '/api/v1/auth/config', async () => json(200, {mode: 'supabase'}))
    .on('GET', '/api/v1/auth/me', authMe)
    .on('GET', `${admin}/overview`, tenantRoute(overview))
    .on('GET', `${admin}/unlock-requests`, tenantRoute(listRequests))
    .on('GET', `${admin}/unlock-requests/:requestId`, tenantRoute(getRequest))
    .on('POST', `${admin}/unlock-requests/:requestId/approve`, tenantRoute(reviewRequest(true)))
    .on('POST', `${admin}/unlock-requests/:requestId/reject`, tenantRoute(reviewRequest(false)))
    .on('GET', `${admin}/unlock-requests/:requestId/demo-otp`, async () => {
      throw new ApiError(404, 'Dashboard OTP reveal is disabled.');
    })
    .on('GET', `${admin}/sites`, tenantRoute(listSites))
    .on('GET', `${admin}/lockers`, tenantRoute(listLockers))
    .on('GET', `${admin}/users`, tenantRoute(listUsers))
    .on('POST', `${admin}/users/:userId/revoke`, tenantRoute(revokeUser))
    .on('GET', `${admin}/devices`, tenantRoute(listDevices))
    .on('POST', `${admin}/devices/:deviceId/approve`, tenantRoute(reviewDevice('approve')))
    .on('POST', `${admin}/devices/:deviceId/reject`, tenantRoute(reviewDevice('reject')))
    .on('POST', `${admin}/devices/:deviceId/revoke`, tenantRoute(revokeDevice))
    .on('GET', `${admin}/audit-events`, tenantRoute(listAuditEvents))
    .on('GET', `${admin}/alerts`, tenantRoute(listAlerts));
}

type TenantHandler = (tx: Tx, context: AdminContext, request: Request, params: Record<string, string>, url: URL, deps: Deps) => Promise<Response>;

/** Resolves the admin and tenant, then runs the handler in one tenant transaction. */
function tenantRoute(handler: TenantHandler) {
  return async (request: Request, deps: Deps, params: Record<string, string>, url: URL) => {
    const context = await adminContext(request, deps);
    return withTenant(deps.sql, context.tenantId, tx => handler(tx, context, request, params, url, deps));
  };
}

async function authMe(request: Request, deps: Deps): Promise<Response> {
  if (!bearerToken(request)) return json(200, {authenticated: false});
  const principal = await requirePrincipal(request, deps.verifyToken);
  const memberships = await adminMemberships(deps, principal);
  return json(200, {
    authenticated: true,
    user: {id: principal.userId, email: principal.email, name: principal.name},
    mfa: principal.aal === 'aal2',
    memberships: memberships.map(m => ({tenant_id: m.tenant_id, tenant_name: m.tenant_name, role: m.role})),
  });
}

async function overview(tx: Tx, context: AdminContext): Promise<Response> {
  const [counts] = await tx<{total: number; online: number; attention: number; pending_review: number; active: number}[]>`
    select
      (select count(*)::int from access_lock.lockers) as total,
      (select count(*)::int from access_lock.lockers where status = 'online') as online,
      (select count(*)::int from access_lock.lockers where status in ('offline', 'degraded')) as attention,
      (select count(*)::int from access_lock.unlock_requests where status = 'pending_review' and expires_at > now()) as pending_review,
      (select count(*)::int from access_lock.unlock_requests
        where status in ('approved_waiting_second_party', 'presence_verifying') and expires_at > now()) as active`;
  return json(200, {
    tenant: {id: context.tenantId, name: context.tenantName},
    lockers: {total: counts!.total, online: counts!.online, attention: counts!.attention},
    requests: {pending_review: counts!.pending_review, active: counts!.active},
  });
}

async function listRequests(tx: Tx, _context: AdminContext, _request: Request, _params: Record<string, string>, url: URL): Promise<Response> {
  await normalizeStaleRequests(tx, tx`true`);
  const status = url.searchParams.get('status');
  const filter = status && STATUS_FILTER.test(status) ? tx`r.status = ${status}` : tx`true`;
  return json(200, await unlockRequestViews(tx, filter));
}

async function getRequest(tx: Tx, _context: AdminContext, _request: Request, params: Record<string, string>): Promise<Response> {
  const requestId = params.requestId ?? '';
  if (!isUuid(requestId)) throw new ApiError(404, 'request not found');
  await normalizeStaleRequests(tx, tx`r.id = ${requestId}::uuid`);
  const view = await unlockRequestView(tx, requestId);
  if (!view) throw new ApiError(404, 'request not found');
  return json(200, view);
}

function reviewRequest(approve: boolean): TenantHandler {
  return async (tx, context, request, params, _url, deps) => {
    requireRole(context, REVIEWER_ROLES, REVIEW_DENIED);
    const requestId = params.requestId ?? '';
    if (!isUuid(requestId)) throw new ApiError(404, 'request not found');
    const body = await readJson(request);
    const reason = requireString(body, 'reason', 3, 1000);
    if (approve) {
      await approveRequest(tx, deps.otp, deps.config.otpTtlSeconds, context.actor, requestId, reason, optionalUuid(body, 'second_party_id'));
    } else {
      await rejectRequest(tx, context.actor, requestId, reason);
    }
    // The response carries request state and delivery status, never the OTP.
    return json(200, await unlockRequestView(tx, requestId));
  };
}

async function listSites(tx: Tx): Promise<Response> {
  return json(200, await tx`select id, name, region, status from access_lock.sites order by name`);
}

async function listLockers(tx: Tx): Promise<Response> {
  const lockers = await tx<Record<string, unknown>[]>`
    select l.id, l.name, l.hardware_id, l.site_id as site, s.name as site_name, l.status, l.last_seen_at, l.firmware_version,
           case when p.locker_id is null then null else json_build_object(
             'required_count', p.required_count, 'enrolled_count', p.enrolled_count, 'updated_at', p.updated_at) end as policy
      from access_lock.lockers l
      join access_lock.sites s on s.id = l.site_id
      left join access_lock.locker_policies p on p.locker_id = l.id
     order by l.name`;
  return json(200, lockers);
}

async function listUsers(tx: Tx): Promise<Response> {
  return json(200, await tx`
    select id, display_name, employee_id, title, status, created_at from access_lock.enrolled_users order by display_name`);
}

async function revokeUser(tx: Tx, context: AdminContext, _request: Request, params: Record<string, string>): Promise<Response> {
  requireRole(context, INVENTORY_ROLES, INVENTORY_DENIED);
  const userId = params.userId ?? '';
  if (!isUuid(userId)) throw new ApiError(404, 'user not found');
  const [user] = await tx`
    update access_lock.enrolled_users set status = 'revoked' where id = ${userId}::uuid
    returning id, display_name, employee_id, title, status, created_at`;
  if (!user) throw new ApiError(404, 'user not found');
  // A revoked person can no longer take part in any open request.
  await tx`
    update access_lock.unlock_requests set status = 'aborted'
     where (requester_id = ${userId}::uuid or second_party_id = ${userId}::uuid)
       and status in ('approved_waiting_second_party', 'presence_verifying', 'token_issued')`;
  await tx`
    update access_lock.unlock_requests set status = 'rejected', admin_review_reason = 'participant revoked'
     where (requester_id = ${userId}::uuid or second_party_id = ${userId}::uuid) and status = 'pending_review'`;
  await audit(tx, context.tenantId, context.actor, 'enrolled_user.revoked', null, {user_id: userId});
  return json(200, user);
}

const DEVICE_COLUMNS = (tx: Tx) => tx`
  d.id, d.user_id as user, u.display_name as user_name, d.platform, d.status, d.last_seen_at,
  d.enrollment_requested_at, d.reviewed_at, d.review_reason, d.revoked_at`;

async function listDevices(tx: Tx): Promise<Response> {
  return json(200, await tx`
    select ${DEVICE_COLUMNS(tx)} from access_lock.devices d
      join access_lock.enrolled_users u on u.id = d.user_id
     order by u.display_name, d.enrollment_requested_at`);
}

async function deviceView(tx: Tx, deviceId: string) {
  const [device] = await tx`
    select ${DEVICE_COLUMNS(tx)} from access_lock.devices d
      join access_lock.enrolled_users u on u.id = d.user_id where d.id = ${deviceId}::uuid`;
  return device;
}

function reviewDevice(decision: 'approve' | 'reject'): TenantHandler {
  return async (tx, context, request, params) => {
    // Operators cannot approve device identities.
    requireRole(context, REVIEWER_ROLES, REVIEW_DENIED);
    const deviceId = params.deviceId ?? '';
    if (!isUuid(deviceId)) throw new ApiError(404, 'device not found');
    const reason = requireString(await readJson(request), 'reason', 3, 1000);
    const [device] = await tx<{status: string; user_id: string}[]>`
      select status, user_id from access_lock.devices where id = ${deviceId}::uuid for update`;
    if (!device) throw new ApiError(404, 'device not found');
    if (device.status !== 'pending') throw new ApiError(409, 'Only pending device enrollments can be reviewed.', 'device_not_pending');
    await tx`
      update access_lock.devices
         set status = ${decision === 'approve' ? 'active' : 'rejected'}, reviewed_at = now(),
             reviewed_by = ${context.principal.userId}::uuid, review_reason = ${reason}
       where id = ${deviceId}::uuid`;
    await audit(tx, context.tenantId, context.actor, `mobile_device.${decision === 'approve' ? 'approved' : 'rejected'}`, null, {
      device_id: deviceId, user_id: device.user_id, reason,
    });
    return json(200, await deviceView(tx, deviceId));
  };
}

async function revokeDevice(tx: Tx, context: AdminContext, _request: Request, params: Record<string, string>): Promise<Response> {
  requireRole(context, INVENTORY_ROLES, INVENTORY_DENIED);
  const deviceId = params.deviceId ?? '';
  if (!isUuid(deviceId)) throw new ApiError(404, 'device not found');
  const [device] = await tx`
    update access_lock.devices set status = 'revoked', revoked_at = now()
     where id = ${deviceId}::uuid returning user_id`;
  if (!device) throw new ApiError(404, 'device not found');
  await audit(tx, context.tenantId, context.actor, 'mobile_device.revoked', null, {device_id: deviceId, user_id: device.user_id});
  return json(200, await deviceView(tx, deviceId));
}

async function listAuditEvents(tx: Tx): Promise<Response> {
  return json(200, await tx`
    select id, actor_type, actor_id, event_type, request_id, details, created_at
      from access_lock.audit_log_entries order by seq desc limit 200`);
}

async function listAlerts(tx: Tx): Promise<Response> {
  return json(200, await tx`
    select id, locker_id as locker, severity, category, message, acknowledged_at, created_at
      from access_lock.security_alerts order by created_at desc limit 200`);
}

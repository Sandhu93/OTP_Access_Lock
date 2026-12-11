/** Who is calling: mobile users (enrolled people) and dashboard admins (tenant members). */
import {requirePrincipal, type Principal} from './auth.ts';
import type {Tx} from './db.ts';
import type {Deps} from './deps.ts';
import {ApiError, isUuid} from './http.ts';
import type {Actor} from './services.ts';

export interface MobileIdentity {
  principal: Principal;
  tenantId: string;
  userId: string;
  displayName: string;
  /** X-Device-ID as sent; checked against an active device inside each tenant transaction. */
  deviceId: string | null;
  actor: Actor;
}

const MOBILE_DENIED = 'active enrolled mobile identity and device are required';

export async function mobileIdentity(request: Request, deps: Deps): Promise<MobileIdentity> {
  const principal = await requirePrincipal(request, deps.verifyToken);
  const [identity] = await deps.sql<{tenant_id: string; tenant_status: string; enrolled_user_id: string; user_status: string; display_name: string}[]>`
    select * from access_lock.resolve_mobile_identity(${principal.userId}::uuid)`;
  if (!identity || identity.tenant_status !== 'active' || identity.user_status !== 'active') {
    throw new ApiError(403, MOBILE_DENIED, 'identity_not_enrolled');
  }
  const deviceId = request.headers.get('x-device-id');
  return {
    principal,
    tenantId: identity.tenant_id,
    userId: identity.enrolled_user_id,
    displayName: identity.display_name,
    deviceId: isUuid(deviceId) ? deviceId.toLowerCase() : null,
    actor: {type: 'user', id: identity.enrolled_user_id},
  };
}

/** Requires the caller's own active (admin-approved) device. Call inside the tenant transaction. */
export async function requireActiveDevice(tx: Tx, identity: MobileIdentity): Promise<string> {
  if (identity.deviceId) {
    const [device] = await tx`
      select id from access_lock.devices
       where id = ${identity.deviceId}::uuid and user_id = ${identity.userId}::uuid and status = 'active'`;
    if (device) {
      await tx`update access_lock.devices set last_seen_at = now() where id = ${identity.deviceId}::uuid`;
      return identity.deviceId;
    }
  }
  throw new ApiError(403, MOBILE_DENIED, 'device_not_active');
}

export type AdminRole = 'owner' | 'admin' | 'operator' | 'viewer';

export interface AdminContext {
  principal: Principal;
  tenantId: string;
  tenantName: string;
  role: AdminRole;
  actor: Actor;
}

export interface Membership {
  tenant_id: string;
  tenant_name: string;
  tenant_slug: string;
  role: AdminRole;
}

export async function adminMemberships(deps: Deps, principal: Principal): Promise<Membership[]> {
  return deps.sql<Membership[]>`select * from access_lock.resolve_admin_memberships(${principal.userId}::uuid)`;
}

/** Resolves the tenant from X-Tenant-ID (required when the admin has several memberships). */
export async function adminContext(request: Request, deps: Deps): Promise<AdminContext> {
  const principal = await requirePrincipal(request, deps.verifyToken);
  if (deps.config.requireAdminMfa && principal.aal !== 'aal2') {
    throw new ApiError(403, 'multi-factor sign-in is required for the dashboard', 'mfa_required');
  }
  const memberships = await adminMemberships(deps, principal);
  const requested = request.headers.get('x-tenant-id');
  const membership = requested
    ? memberships.find(candidate => candidate.tenant_id === requested.toLowerCase())
    : memberships.length === 1 ? memberships[0] : undefined;
  if (!membership) {
    throw new ApiError(403, 'An explicit tenant context is required for multi-tenant access.', 'tenant_required');
  }
  return {
    principal,
    tenantId: membership.tenant_id,
    tenantName: membership.tenant_name,
    role: membership.role,
    actor: {type: 'admin', id: principal.userId},
  };
}

export function requireRole(context: AdminContext, roles: readonly AdminRole[], message: string): void {
  if (!roles.includes(context.role)) throw new ApiError(403, message, 'role_not_allowed');
}

export const REVIEWER_ROLES = ['owner', 'admin'] as const;
export const INVENTORY_ROLES = ['owner', 'admin', 'operator'] as const;

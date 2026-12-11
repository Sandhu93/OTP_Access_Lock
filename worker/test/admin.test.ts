/** Dashboard API: tenant selection, roles, reviews and listings. */
import {randomUUID} from 'node:crypto';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {
  actors, BLE_A, call, createWorld, DASHBOARD_ORIGIN, LOCKER_ID, PERSON_A, PERSON_B, signToken, TENANT_ID, type World,
} from './helpers.ts';

let world: World;
beforeEach(async () => {
  world = await createWorld();
});
afterEach(async () => {
  await world.close();
});

async function addAdmin(role: string, tenantId = TENANT_ID): Promise<string> {
  const id = randomUUID();
  await world.owner`insert into auth.users (id) values (${id})`;
  await world.owner`insert into access_lock.tenant_memberships (tenant_id, auth_user_id, role) values (${tenantId}, ${id}, ${role})`;
  return signToken(id);
}

async function pendingRequest() {
  const as = await actors(world);
  const created = await as.a('POST', '/api/v1/mobile/unlock-requests', {locker_id: LOCKER_ID, reason: 'Cash audit', ble_session_id: BLE_A});
  return {as, requestId: created.body.id as string};
}

describe('service basics', () => {
  it('serves health, 404 and 405', async () => {
    expect((await call(world.deps, 'GET', '/healthz')).body).toEqual({status: 'ok', service: 'access-lock-api'});
    expect((await call(world.deps, 'GET', '/nope')).status).toBe(404);
    expect((await call(world.deps, 'DELETE', '/api/v1/admin/overview')).status).toBe(405);
  });

  it('allows CORS only for the configured dashboard origin', async () => {
    const preflight = await call(world.deps, 'OPTIONS', '/api/v1/admin/overview', {origin: DASHBOARD_ORIGIN});
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(DASHBOARD_ORIGIN);
    expect(preflight.headers.get('access-control-allow-headers')).toContain('X-Tenant-ID');
    expect((await call(world.deps, 'OPTIONS', '/api/v1/admin/overview', {origin: 'https://evil.example'})).status).toBe(403);
    const plain = await call(world.deps, 'GET', '/healthz', {origin: 'https://evil.example'});
    expect(plain.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('reports the signed-in admin and memberships', async () => {
    expect((await call(world.deps, 'GET', '/api/v1/auth/me')).body).toEqual({authenticated: false});
    const as = await actors(world);
    const me = await as.admin('GET', '/api/v1/auth/me');
    expect(me.body).toMatchObject({authenticated: true, memberships: [{tenant_id: TENANT_ID, tenant_name: 'Northstar Bank', role: 'owner'}]});
    expect((await call(world.deps, 'GET', '/api/v1/auth/config')).body).toEqual({mode: 'supabase'});
  });
});

describe('reviews', () => {
  it('approves without ever returning the OTP', async () => {
    const {as, requestId} = await pendingRequest();
    const approved = await as.admin('POST', `/api/v1/admin/unlock-requests/${requestId}/approve/`, {reason: 'Scheduled'});
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({status: 'approved_waiting_second_party', second_party: PERSON_B, otp_delivery_status: 'delivered'});
    expect(approved.body).not.toHaveProperty('otp');
    const again = await as.admin('POST', `/api/v1/admin/unlock-requests/${requestId}/approve/`, {reason: 'Scheduled'});
    expect(again.status).toBe(409);
    expect((await as.admin('GET', `/api/v1/admin/unlock-requests/${requestId}/demo-otp/`)).status).toBe(404);
  });

  it('rejects with a reason', async () => {
    const {as, requestId} = await pendingRequest();
    expect((await as.admin('POST', `/api/v1/admin/unlock-requests/${requestId}/reject/`, {reason: ''})).status).toBe(400);
    const rejected = await as.admin('POST', `/api/v1/admin/unlock-requests/${requestId}/reject/`, {reason: 'Not scheduled'});
    expect(rejected.body).toMatchObject({status: 'rejected', admin_review_reason: 'Not scheduled'});
  });

  it('lets only owners and admins review', async () => {
    const {requestId} = await pendingRequest();
    for (const role of ['operator', 'viewer']) {
      const token = await addAdmin(role);
      const response = await call(world.deps, 'POST', `/api/v1/admin/unlock-requests/${requestId}/approve/`, {token, body: {reason: 'Try'}});
      expect(response.status).toBe(403);
    }
    const admin = await addAdmin('admin');
    expect((await call(world.deps, 'POST', `/api/v1/admin/unlock-requests/${requestId}/approve/`, {token: admin, body: {reason: 'Approved for audit'}})).status).toBe(200);
  });

  it('expires stale requests when listing', async () => {
    const {as, requestId} = await pendingRequest();
    await world.owner`update access_lock.unlock_requests set expires_at = requested_at + interval '1 millisecond' where id = ${requestId}`;
    const list = await as.admin('GET', '/api/v1/admin/unlock-requests/');
    expect(list.body.map((request: {status: string}) => request.status)).toEqual(['expired']);
    expect((await as.admin('POST', `/api/v1/admin/unlock-requests/${requestId}/approve/`, {reason: 'Late'})).status).toBe(409);
  });

  it('requires MFA for admins when configured', async () => {
    await world.close();
    world = await createWorld({REQUIRE_ADMIN_MFA: 'true'});
    const as = await actors(world);
    expect((await as.admin('GET', '/api/v1/admin/overview')).body.error_code).toBe('mfa_required');
    const mfaToken = await signToken(world.authAdmin, {aal: 'aal2'});
    expect((await call(world.deps, 'GET', '/api/v1/admin/overview', {token: mfaToken})).status).toBe(200);
  });
});

describe('tenant isolation', () => {
  it('needs an explicit tenant for multi-tenant admins and never shows another tenant\'s data', async () => {
    const otherTenant = randomUUID();
    const otherSite = randomUUID();
    await world.owner`insert into access_lock.tenants (id, name, slug) values (${otherTenant}, 'Other Bank', 'other-bank')`;
    await world.owner`insert into access_lock.sites (id, tenant_id, name) values (${otherSite}, ${otherTenant}, 'Other Site')`;
    await world.owner`insert into access_lock.lockers (tenant_id, site_id, name, hardware_id) values (${otherTenant}, ${otherSite}, 'Other', 'LOCK-OTHER')`;
    const {requestId} = await pendingRequest();

    const outsider = await addAdmin('owner', otherTenant);
    const lockers = await call(world.deps, 'GET', '/api/v1/admin/lockers/', {token: outsider});
    expect(lockers.body.map((locker: {name: string}) => locker.name)).toEqual(['Other']);
    expect((await call(world.deps, 'GET', `/api/v1/admin/unlock-requests/${requestId}/`, {token: outsider})).status).toBe(404);
    const forged = await call(world.deps, 'GET', '/api/v1/admin/lockers/', {token: outsider, tenantId: TENANT_ID});
    expect(forged.status).toBe(403);

    // An admin of both tenants must say which one.
    const [admin] = await world.owner`select auth_user_id from access_lock.tenant_memberships where tenant_id = ${TENANT_ID} and role = 'owner'`;
    await world.owner`insert into access_lock.tenant_memberships (tenant_id, auth_user_id, role) values (${otherTenant}, ${admin!.auth_user_id}, 'viewer')`;
    const token = await signToken(String(admin!.auth_user_id));
    expect((await call(world.deps, 'GET', '/api/v1/admin/overview', {token})).body.error_code).toBe('tenant_required');
    const scoped = await call(world.deps, 'GET', '/api/v1/admin/overview', {token, tenantId: TENANT_ID});
    expect(scoped.body).toMatchObject({tenant: {id: TENANT_ID}, lockers: {total: 1}, requests: {pending_review: 1}});
  });
});

describe('inventory', () => {
  it('lists the dashboard collections in the Django shapes', async () => {
    const as = await actors(world);
    const lockers = await as.admin('GET', '/api/v1/admin/lockers/');
    expect(lockers.body[0]).toMatchObject({id: LOCKER_ID, hardware_id: 'LOCK-LOCAL-001', site_name: 'Mumbai Operations', policy: {required_count: 2, enrolled_count: 3}});
    expect((await as.admin('GET', '/api/v1/admin/sites/')).body).toHaveLength(1);
    expect((await as.admin('GET', '/api/v1/admin/users/')).body.map((user: {employee_id: string}) => user.employee_id)).toEqual(['DEMO-A', 'DEMO-B']);
    const devices = await as.admin('GET', '/api/v1/admin/devices/');
    expect(devices.body[0]).toMatchObject({user: PERSON_A, user_name: 'Person A', status: 'active'});
    expect(Array.isArray((await as.admin('GET', '/api/v1/admin/audit-events/')).body)).toBe(true);
  });

  it('reviews pending devices (owners and admins only)', async () => {
    await world.owner`update access_lock.devices set status = 'pending' where id = ${world.deviceA}`;
    const operator = await addAdmin('operator');
    expect((await call(world.deps, 'POST', `/api/v1/admin/devices/${world.deviceA}/approve/`, {token: operator, body: {reason: 'Verified'}})).status).toBe(403);
    const as = await actors(world);
    const approved = await as.admin('POST', `/api/v1/admin/devices/${world.deviceA}/approve/`, {reason: 'Verified in person'});
    expect(approved.body).toMatchObject({status: 'active', review_reason: 'Verified in person'});
    expect((await as.admin('POST', `/api/v1/admin/devices/${world.deviceA}/approve/`, {reason: 'Again'})).status).toBe(409);
    const revoked = await as.admin('POST', `/api/v1/admin/devices/${world.deviceA}/revoke/`, {});
    expect(revoked.body.status).toBe('revoked');
  });

  it('revoking a person ends their open requests', async () => {
    const {as, requestId} = await pendingRequest();
    const revoked = await as.admin('POST', `/api/v1/admin/users/${PERSON_A}/revoke/`, {});
    expect(revoked.body.status).toBe('revoked');
    const view = await as.admin('GET', `/api/v1/admin/unlock-requests/${requestId}/`);
    expect(view.body.status).toBe('rejected');
    expect((await as.a('GET', `/api/v1/mobile/unlock-requests/${requestId}`)).body.error_code).toBe('identity_not_enrolled');
  });
});

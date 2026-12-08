-- Access Lock: roles, privileges and row-level security.
--
-- Who can reach the access_lock schema:
--   * access_lock_api: the Cloudflare Worker's database role. Not the table owner, no
--     BYPASSRLS, so every row it reads or writes is filtered by tenant. It starts NOLOGIN;
--     the operator enables login with a password set by hand (see supabase/README.md), so
--     no credential is ever stored in this repository.
--   * anon / authenticated / service_role (Supabase Data API roles): no access at all. The
--     dashboard and the app never query tables directly; everything goes through the Worker.
--
-- Tenant context: the Worker opens a transaction and calls access_lock.set_tenant(tenant_id)
-- first. The setting is transaction-local, so it cannot leak to the next client of a pooled
-- connection, and with no tenant set every policy matches zero rows (fail closed).
-- RLS is defense in depth: the Worker is still responsible for deciding which tenant a
-- verified caller belongs to.

do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'access_lock_api') then
    create role access_lock_api nologin noinherit nobypassrls;
  end if;
end;
$$;

alter role access_lock_api set statement_timeout = '10s';
alter role access_lock_api set idle_in_transaction_session_timeout = '30s';

-- ---------------------------------------------------------------------------------------
-- Lock the schema down first, then grant back only what the API role needs.
-- ---------------------------------------------------------------------------------------

revoke all on schema access_lock from public;
revoke all on all tables in schema access_lock from public;
revoke all on all sequences in schema access_lock from public;
revoke all on all functions in schema access_lock from public;

do $$
declare
  data_api_role text;
begin
  foreach data_api_role in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_catalog.pg_roles where rolname = data_api_role) then
      execute format('revoke all on schema access_lock from %I', data_api_role);
      execute format('revoke all on all tables in schema access_lock from %I', data_api_role);
      execute format('revoke all on all sequences in schema access_lock from %I', data_api_role);
      execute format('revoke all on all functions in schema access_lock from %I', data_api_role);
    end if;
  end loop;
end;
$$;

-- Functions created later in this schema must not become executable by everyone.
alter default privileges in schema access_lock revoke execute on functions from public;

-- ---------------------------------------------------------------------------------------
-- Tenant context
-- ---------------------------------------------------------------------------------------

create function access_lock.current_tenant_id()
returns uuid
language sql
stable
set search_path = ''
as $$
  select nullif(pg_catalog.current_setting('access_lock.tenant_id', true), '')::uuid;
$$;

create function access_lock.set_tenant(p_tenant_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_tenant_id is null then
    raise exception 'tenant id is required' using errcode = 'invalid_parameter_value';
  end if;
  -- is_local = true: the value ends with the current transaction.
  perform pg_catalog.set_config('access_lock.tenant_id', p_tenant_id::text, true);
end;
$$;

-- ---------------------------------------------------------------------------------------
-- Identity lookups (run before a tenant is known)
-- ---------------------------------------------------------------------------------------

-- Maps a verified Supabase Auth user (the Worker checks the JWT first) to their enrolled-user
-- record. SECURITY DEFINER because no tenant context exists yet; it returns only the caller's
-- own row and nothing about other users.
create function access_lock.resolve_mobile_identity(p_auth_user_id uuid)
returns table (
  tenant_id uuid,
  tenant_status text,
  enrolled_user_id uuid,
  user_status text,
  display_name text,
  employee_id text
)
language sql
stable
security definer
set search_path = ''
as $$
  select u.tenant_id, t.status, u.id, u.status, u.display_name, u.employee_id
    from access_lock.enrolled_users u
    join access_lock.tenants t on t.id = u.tenant_id
   where u.auth_user_id = p_auth_user_id;
$$;

-- Lists the tenants a verified Supabase Auth user may administer.
create function access_lock.resolve_admin_memberships(p_auth_user_id uuid)
returns table (
  tenant_id uuid,
  tenant_name text,
  tenant_slug text,
  role text
)
language sql
stable
security definer
set search_path = ''
as $$
  select m.tenant_id, t.name, t.slug, m.role
    from access_lock.tenant_memberships m
    join access_lock.tenants t on t.id = m.tenant_id
   where m.auth_user_id = p_auth_user_id
     and m.active
     and t.status = 'active'
   order by t.name;
$$;

-- ---------------------------------------------------------------------------------------
-- Privileges for the API role. No DELETE anywhere: requests, sessions and devices end by
-- changing status or timestamps, so history is kept.
-- ---------------------------------------------------------------------------------------

grant usage on schema access_lock to access_lock_api;

grant select on access_lock.tenants, access_lock.tenant_memberships to access_lock_api;

grant select, insert, update on
  access_lock.sites,
  access_lock.lockers,
  access_lock.locker_policies,
  access_lock.enrolled_users,
  access_lock.devices,
  access_lock.locker_enrollments,
  access_lock.unlock_requests,
  access_lock.otp_challenges,
  access_lock.presence_sessions,
  access_lock.signed_unlock_grants,
  access_lock.security_alerts,
  access_lock.emergency_override_events
to access_lock_api;

-- Append-only from the API's point of view.
grant select, insert on access_lock.lock_telemetry, access_lock.audit_log_entries to access_lock_api;

grant usage on all sequences in schema access_lock to access_lock_api;

grant execute on function
  access_lock.current_tenant_id(),
  access_lock.set_tenant(uuid),
  access_lock.resolve_mobile_identity(uuid),
  access_lock.resolve_admin_memberships(uuid),
  access_lock.audit_entry_hash(text, bigint, uuid, text, text, text, uuid, jsonb, timestamptz),
  access_lock.first_broken_audit_seq(uuid)
to access_lock_api;

-- ---------------------------------------------------------------------------------------
-- Row-level security: every table, one tenant at a time.
-- ---------------------------------------------------------------------------------------

alter table access_lock.tenants enable row level security;
create policy tenant_isolation on access_lock.tenants
  for all to access_lock_api
  using (id = access_lock.current_tenant_id())
  with check (id = access_lock.current_tenant_id());

do $$
declare
  tenant_table text;
begin
  foreach tenant_table in array array[
    'tenant_memberships', 'sites', 'lockers', 'locker_policies', 'enrolled_users', 'devices',
    'locker_enrollments', 'unlock_requests', 'otp_challenges', 'presence_sessions',
    'signed_unlock_grants', 'lock_telemetry', 'security_alerts', 'emergency_override_events',
    'audit_log_entries'
  ] loop
    execute format('alter table access_lock.%I enable row level security', tenant_table);
    execute format(
      'create policy tenant_isolation on access_lock.%I for all to access_lock_api '
      'using (tenant_id = access_lock.current_tenant_id()) '
      'with check (tenant_id = access_lock.current_tenant_id())',
      tenant_table
    );
  end loop;
end;
$$;

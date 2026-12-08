-- Access Lock: core schema for Supabase Postgres.
--
-- Ported from the Django models in backend/core/models.py (see docs/DATA_MODEL.md).
-- Every table lives in the private `access_lock` schema, which is NOT exposed through the
-- Supabase Data API. Roles, grants and row-level security are in the next migration.
--
-- Design rules enforced here, in the database, as defense in depth:
--   * Every tenant-owned row carries tenant_id, and cross-row references use composite
--     (tenant_id, id) foreign keys, so a row can never point at another tenant's data.
--   * Unlock requests follow the backend state machine (docs/API_CONTRACT.md); illegal
--     transitions and edits to finished requests are rejected.
--   * Only one active unlock request per locker: one initiator at a time.
--   * At most 3 active enrollments per locker; N-of-M policy is 2 <= N <= M <= 3.
--   * OTP challenges allow at most 2 attempts; signed grants live at most 120 seconds,
--     matching the lock firmware's lifetime cap.
--   * The audit log is append-only and hash-chained per tenant.
-- Uses only built-in functions (gen_random_uuid, sha256), so no extensions are required.

create schema if not exists access_lock;

comment on schema access_lock is
  'Access Lock system of record. Private: reached only by the Cloudflare Worker as access_lock_api.';

-- ---------------------------------------------------------------------------------------
-- Tenancy and inventory
-- ---------------------------------------------------------------------------------------

create table access_lock.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 160),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,79}$'),
  status text not null default 'active' check (status in ('active', 'suspended')),
  created_at timestamptz not null default now()
);

-- Dashboard administrators. Distinct from enrolled users: admins review requests but do
-- not hold locker-unlock trust themselves.
create table access_lock.tenant_memberships (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references access_lock.tenants (id) on delete cascade,
  auth_user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'admin', 'operator', 'viewer')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (tenant_id, auth_user_id)
);

create table access_lock.sites (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references access_lock.tenants (id) on delete restrict,
  name text not null check (length(name) between 1 and 160),
  region text not null default '' check (length(region) <= 160),
  status text not null default 'active' check (status in ('active', 'inactive')),
  unique (tenant_id, name),
  unique (tenant_id, id)
);

create table access_lock.lockers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references access_lock.tenants (id) on delete restrict,
  site_id uuid not null,
  name text not null check (length(name) between 1 and 160),
  hardware_id text not null unique check (length(hardware_id) between 1 and 128),
  status text not null default 'offline' check (status in ('online', 'offline', 'degraded', 'revoked')),
  last_seen_at timestamptz,
  firmware_version text not null default '' check (length(firmware_version) <= 64),
  certificate_serial text not null default '' check (length(certificate_serial) <= 128),
  unique (tenant_id, id),
  foreign key (tenant_id, site_id) references access_lock.sites (tenant_id, id) on delete restrict
);

create table access_lock.locker_policies (
  locker_id uuid primary key,
  tenant_id uuid not null,
  required_count smallint not null default 2,
  enrolled_count smallint not null default 3,
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, locker_id) references access_lock.lockers (tenant_id, id) on delete cascade,
  constraint locker_policy_n_of_m check (
    required_count >= 2 and enrolled_count <= 3 and required_count <= enrolled_count
  )
);

-- ---------------------------------------------------------------------------------------
-- People, phones and enrollment
-- ---------------------------------------------------------------------------------------

-- An enrolled person (Person A/B/C is a per-request role, not an attribute of the person).
-- auth_user_id links the Supabase Auth account the mobile app signs in with.
create table access_lock.enrolled_users (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references access_lock.tenants (id) on delete restrict,
  auth_user_id uuid unique references auth.users (id) on delete set null,
  display_name text not null check (length(display_name) between 1 and 160),
  employee_id text not null check (length(employee_id) between 1 and 80),
  title text not null default '' check (length(title) <= 120),
  status text not null default 'pending' check (status in ('active', 'pending', 'revoked')),
  created_at timestamptz not null default now(),
  unique (tenant_id, employee_id),
  unique (tenant_id, id)
);

create table access_lock.devices (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  platform text not null check (platform in ('android', 'ios')),
  public_key_fingerprint text not null check (public_key_fingerprint ~ '^[0-9a-f]{32,128}$'),
  attestation_reference text not null default '' check (length(attestation_reference) <= 255),
  push_token text not null default '' check (length(push_token) <= 4096),
  status text not null default 'pending' check (status in ('pending', 'active', 'rejected', 'revoked')),
  last_seen_at timestamptz,
  enrollment_requested_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references auth.users (id) on delete set null,
  review_reason text not null default '' check (length(review_reason) <= 1000),
  revoked_at timestamptz,
  unique (user_id, public_key_fingerprint),
  unique (tenant_id, id),
  foreign key (tenant_id, user_id) references access_lock.enrolled_users (tenant_id, id) on delete restrict
);

-- A second phone for the same person must go through the (not yet implemented)
-- second-party re-enrollment ceremony, never silently alongside the first.
create unique index devices_one_live_device_per_user
  on access_lock.devices (user_id)
  where status in ('pending', 'active');

create table access_lock.locker_enrollments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  locker_id uuid not null,
  user_id uuid not null,
  enrolled_by uuid references auth.users (id) on delete set null,
  enrolled_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (locker_id, user_id),
  foreign key (tenant_id, locker_id) references access_lock.lockers (tenant_id, id) on delete cascade,
  foreign key (tenant_id, user_id) references access_lock.enrolled_users (tenant_id, id) on delete cascade
);

create function access_lock.enforce_locker_enrollment_limit()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  active_count integer;
begin
  if new.revoked_at is not null then
    return new;
  end if;
  -- Serialize concurrent enrollments for the same locker before counting.
  perform 1 from access_lock.lockers where id = new.locker_id for update;
  select count(*) into active_count
    from access_lock.locker_enrollments
   where locker_id = new.locker_id
     and revoked_at is null
     and id <> new.id;
  if active_count >= 3 then
    raise exception 'a locker supports at most 3 active enrollments'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger locker_enrollments_limit
  before insert or update of revoked_at, locker_id on access_lock.locker_enrollments
  for each row execute function access_lock.enforce_locker_enrollment_limit();

-- ---------------------------------------------------------------------------------------
-- Unlock transactions
-- ---------------------------------------------------------------------------------------

create table access_lock.unlock_requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  locker_id uuid not null,
  requester_id uuid not null,
  second_party_id uuid,
  status text not null default 'pending_review' check (status in (
    'pending_review', 'approved_waiting_second_party', 'presence_verifying', 'token_issued',
    'actuated', 'rejected', 'otp_locked_out', 'expired', 'aborted'
  )),
  reason text not null check (length(reason) between 1 and 500),
  admin_review_reason text not null default '' check (length(admin_review_reason) <= 1000),
  reviewed_by uuid references auth.users (id) on delete set null,
  reviewed_at timestamptz,
  requested_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique (tenant_id, id),
  check (second_party_id is null or second_party_id <> requester_id),
  check (expires_at > requested_at),
  foreign key (tenant_id, locker_id) references access_lock.lockers (tenant_id, id) on delete restrict,
  foreign key (tenant_id, requester_id) references access_lock.enrolled_users (tenant_id, id) on delete restrict,
  foreign key (tenant_id, second_party_id) references access_lock.enrolled_users (tenant_id, id) on delete restrict
);

-- One initiator at a time: a locker can have only one request that is still in progress.
-- The API must normalize stale requests to `expired` before creating a new one.
create unique index unlock_requests_one_active_per_locker
  on access_lock.unlock_requests (locker_id)
  where status in ('pending_review', 'approved_waiting_second_party', 'presence_verifying', 'token_issued');

create index unlock_requests_tenant_status
  on access_lock.unlock_requests (tenant_id, status, requested_at desc);

create index unlock_requests_second_party
  on access_lock.unlock_requests (tenant_id, second_party_id, status);

-- Mirrors ALLOWED_TRANSITIONS in backend/core/workflow.py.
create function access_lock.enforce_unlock_request_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  allowed text[];
begin
  if tg_op = 'INSERT' then
    if new.status <> 'pending_review' then
      raise exception 'unlock requests must start in pending_review' using errcode = 'check_violation';
    end if;
    return new;
  end if;

  if old.status in ('actuated', 'rejected', 'otp_locked_out', 'expired', 'aborted')
     and row(new.*) is distinct from row(old.*) then
    raise exception 'unlock request % is finished (%) and cannot change', old.id, old.status
      using errcode = 'check_violation';
  end if;

  if new.tenant_id <> old.tenant_id or new.locker_id <> old.locker_id
     or new.requester_id <> old.requester_id or new.requested_at <> old.requested_at then
    raise exception 'unlock request identity fields are immutable' using errcode = 'check_violation';
  end if;

  if new.status is distinct from old.status then
    allowed := case old.status
      when 'pending_review' then array['approved_waiting_second_party', 'rejected', 'expired']
      when 'approved_waiting_second_party' then array['presence_verifying', 'otp_locked_out', 'expired', 'aborted']
      when 'presence_verifying' then array['token_issued', 'aborted', 'expired']
      when 'token_issued' then array['actuated', 'expired', 'aborted']
      else array[]::text[]
    end;
    if not (new.status = any (allowed)) then
      raise exception 'invalid unlock request transition % -> %', old.status, new.status
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

create trigger unlock_requests_state_machine
  before insert or update on access_lock.unlock_requests
  for each row execute function access_lock.enforce_unlock_request_transition();

-- Single-use OTP issued after admin approval. Only a keyed hash and an encrypted envelope
-- are stored; the raw OTP is never stored and never returned to the dashboard.
create table access_lock.otp_challenges (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  request_id uuid not null unique,
  recipient_id uuid not null,
  otp_hash text not null check (length(otp_hash) between 32 and 128),
  otp_salt text not null check (length(otp_salt) between 16 and 128),
  otp_ciphertext text not null check (length(otp_ciphertext) between 1 and 512),
  delivery_status text not null default 'pending' check (delivery_status in ('pending', 'delivered', 'failed')),
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  attempts smallint not null default 0 check (attempts >= 0),
  max_attempts smallint not null default 2 check (max_attempts between 1 and 2),
  locked_at timestamptz,
  verified_at timestamptz,
  check (attempts <= max_attempts),
  check (expires_at > issued_at and expires_at <= issued_at + interval '10 minutes'),
  foreign key (tenant_id, request_id) references access_lock.unlock_requests (tenant_id, id) on delete cascade,
  foreign key (tenant_id, recipient_id) references access_lock.enrolled_users (tenant_id, id) on delete restrict
);

-- Authenticated app presence at a locker. ble_session_id is the 8-byte BLE session ID the
-- lock holds, as 16 hex characters; signed grants list these IDs.
create table access_lock.presence_sessions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  request_id uuid,
  user_id uuid not null,
  locker_id uuid not null,
  ble_session_id text not null check (ble_session_id ~ '^[0-9a-fA-F]{16}$'),
  authenticated_at timestamptz not null default now(),
  last_heartbeat_at timestamptz not null default now(),
  ended_at timestamptz,
  foreign key (tenant_id, request_id) references access_lock.unlock_requests (tenant_id, id) on delete cascade,
  foreign key (tenant_id, user_id) references access_lock.enrolled_users (tenant_id, id) on delete restrict,
  foreign key (tenant_id, locker_id) references access_lock.lockers (tenant_id, id) on delete restrict
);

create index presence_sessions_live_by_request
  on access_lock.presence_sessions (request_id, user_id)
  where ended_at is null;

create index presence_sessions_live_by_locker
  on access_lock.presence_sessions (locker_id, user_id)
  where ended_at is null;

-- The signed grant itself is never stored: only its metadata. The row can be written
-- before publishing so a lock result for an in-flight grant can still be matched.
create table access_lock.signed_unlock_grants (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  request_id uuid not null unique,
  locker_id uuid not null,
  key_id text not null check (length(key_id) between 1 and 128),
  nonce text not null unique check (length(nonce) between 16 and 128),
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  published_at timestamptz,
  actuated_at timestamptz,
  check (expires_at > issued_at and expires_at <= issued_at + interval '120 seconds'),
  foreign key (tenant_id, request_id) references access_lock.unlock_requests (tenant_id, id) on delete restrict,
  foreign key (tenant_id, locker_id) references access_lock.lockers (tenant_id, id) on delete restrict
);

-- ---------------------------------------------------------------------------------------
-- Device telemetry, alerts and emergency overrides
-- ---------------------------------------------------------------------------------------

create table access_lock.lock_telemetry (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  locker_id uuid not null,
  observed_at timestamptz not null default now(),
  event_type text not null check (length(event_type) between 1 and 64),
  payload jsonb not null default '{}'::jsonb check (pg_column_size(payload) <= 4096),
  foreign key (tenant_id, locker_id) references access_lock.lockers (tenant_id, id) on delete cascade
);

create index lock_telemetry_locker_time on access_lock.lock_telemetry (locker_id, observed_at desc);

create table access_lock.security_alerts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references access_lock.tenants (id) on delete restrict,
  locker_id uuid,
  severity text not null check (severity in ('info', 'warning', 'critical')),
  category text not null check (length(category) between 1 and 64),
  message text not null check (length(message) between 1 and 1000),
  acknowledged_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, locker_id) references access_lock.lockers (tenant_id, id) on delete restrict
);

create table access_lock.emergency_override_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  locker_id uuid not null,
  observed_at timestamptz not null,
  reported_via text not null check (reported_via in ('local_log_sync', 'realtime')),
  details jsonb not null default '{}'::jsonb,
  alert_created boolean not null default false,
  foreign key (tenant_id, locker_id) references access_lock.lockers (tenant_id, id) on delete restrict
);

-- ---------------------------------------------------------------------------------------
-- Append-only, hash-chained audit log
-- ---------------------------------------------------------------------------------------

create table access_lock.audit_log_entries (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references access_lock.tenants (id) on delete restrict,
  seq bigint not null,
  actor_type text not null check (actor_type in ('admin', 'user', 'device', 'system')),
  actor_id text not null check (length(actor_id) between 1 and 128),
  event_type text not null check (length(event_type) between 1 and 80),
  request_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  previous_hash text not null default '',
  entry_hash text not null,
  unique (tenant_id, seq)
);

create index audit_log_entries_request on access_lock.audit_log_entries (tenant_id, request_id);

-- The exact bytes hashed for an entry. Kept in one function so writing and verifying the
-- chain can never disagree. jsonb::text is key-ordered, so details hash deterministically.
create function access_lock.audit_entry_hash(
  p_previous_hash text, p_seq bigint, p_tenant_id uuid, p_actor_type text, p_actor_id text,
  p_event_type text, p_request_id uuid, p_details jsonb, p_created_at timestamptz
)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(concat_ws('|',
    p_previous_hash, p_seq::text, p_tenant_id::text, p_actor_type, p_actor_id, p_event_type,
    coalesce(p_request_id::text, ''), p_details::text,
    to_char(p_created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  ), 'UTF8')), 'hex');
$$;

create function access_lock.chain_audit_entry()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  last_seq bigint;
  last_hash text;
begin
  -- One writer per tenant chain at a time; released when the transaction ends.
  perform pg_advisory_xact_lock(hashtextextended('access_lock.audit:' || new.tenant_id::text, 0));
  select seq, entry_hash into last_seq, last_hash
    from access_lock.audit_log_entries
   where tenant_id = new.tenant_id
   order by seq desc
   limit 1;
  new.seq := coalesce(last_seq, 0) + 1;
  new.previous_hash := coalesce(last_hash, '');
  new.created_at := now();  -- server time only; callers cannot backdate entries
  new.entry_hash := access_lock.audit_entry_hash(
    new.previous_hash, new.seq, new.tenant_id, new.actor_type, new.actor_id,
    new.event_type, new.request_id, new.details, new.created_at
  );
  return new;
end;
$$;

create trigger audit_log_entries_chain
  before insert on access_lock.audit_log_entries
  for each row execute function access_lock.chain_audit_entry();

create function access_lock.reject_audit_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'audit log entries are append-only' using errcode = 'insufficient_privilege';
end;
$$;

create trigger audit_log_entries_append_only
  before update or delete on access_lock.audit_log_entries
  for each row execute function access_lock.reject_audit_mutation();

create trigger audit_log_entries_no_truncate
  before truncate on access_lock.audit_log_entries
  for each statement execute function access_lock.reject_audit_mutation();

-- Returns the first sequence number whose stored hash does not match a recomputation, or
-- NULL when the tenant's whole chain is intact.
create function access_lock.first_broken_audit_seq(p_tenant_id uuid)
returns bigint
language sql
stable
set search_path = ''
as $$
  with ordered as (
    select e.*, lag(e.entry_hash, 1, '') over (order by e.seq) as expected_previous,
           row_number() over (order by e.seq) as expected_seq
      from access_lock.audit_log_entries e
     where e.tenant_id = p_tenant_id
  )
  select min(seq)
    from ordered
   where seq <> expected_seq
      or previous_hash <> expected_previous
      or entry_hash <> access_lock.audit_entry_hash(
           previous_hash, seq, tenant_id, actor_type, actor_id, event_type, request_id, details, created_at);
$$;

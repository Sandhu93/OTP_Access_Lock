"""Behavioural tests for the access_lock schema, privileges and row-level security."""

from __future__ import annotations

import uuid

import psycopg
import pytest
from psycopg import errors

from conftest import (
    LOCKER_ID,
    PERSON_A,
    PERSON_B,
    SEED,
    SITE_ID,
    TENANT_ID,
    as_api,
    as_owner,
    expect_error,
    scalar,
)

OTHER_TENANT = "9d1b6f0e-2c4a-4b7e-8f3d-5a6b7c8d9e01"
OTHER_SITE = "9d1b6f0e-2c4a-4b7e-8f3d-5a6b7c8d9e02"
OTHER_LOCKER = "9d1b6f0e-2c4a-4b7e-8f3d-5a6b7c8d9e03"
OTHER_USER = "9d1b6f0e-2c4a-4b7e-8f3d-5a6b7c8d9e04"


def make_other_tenant(conn):
    conn.execute(
        "insert into access_lock.tenants (id, name, slug) values (%s, 'Other Bank', 'other-bank')",
        (OTHER_TENANT,),
    )
    conn.execute(
        "insert into access_lock.sites (id, tenant_id, name) values (%s, %s, 'Other Site')",
        (OTHER_SITE, OTHER_TENANT),
    )
    conn.execute(
        "insert into access_lock.lockers (id, tenant_id, site_id, name, hardware_id) "
        "values (%s, %s, %s, 'Other Locker', 'LOCK-OTHER-001')",
        (OTHER_LOCKER, OTHER_TENANT, OTHER_SITE),
    )
    conn.execute(
        "insert into access_lock.enrolled_users (id, tenant_id, display_name, employee_id, status) "
        "values (%s, %s, 'Other Person', 'OTHER-1', 'active')",
        (OTHER_USER, OTHER_TENANT),
    )


def create_request(conn, requester=PERSON_A, second_party=PERSON_B, locker=LOCKER_ID):
    return scalar(
        conn,
        "insert into access_lock.unlock_requests "
        "(tenant_id, locker_id, requester_id, second_party_id, reason, expires_at) "
        "values (%s, %s, %s, %s, 'Cash audit', now() + interval '10 minutes') returning id",
        (TENANT_ID, locker, requester, second_party),
    )


def set_status(conn, request_id, status):
    conn.execute(
        "update access_lock.unlock_requests set status = %s where id = %s", (status, request_id)
    )


def add_user(conn, employee_id, tenant=TENANT_ID):
    return scalar(
        conn,
        "insert into access_lock.enrolled_users (tenant_id, display_name, employee_id, status) "
        "values (%s, %s, %s, 'active') returning id",
        (tenant, f"Person {employee_id}", employee_id),
    )


def add_auth_user(conn):
    auth_id = str(uuid.uuid4())
    conn.execute("insert into auth.users (id) values (%s)", (auth_id,))
    return auth_id


# --- Seed ------------------------------------------------------------------------------------


def test_seed_matches_firmware_ids(conn):
    assert scalar(conn, "select tenant_id::text from access_lock.lockers where id = %s", (LOCKER_ID,)) == TENANT_ID
    assert scalar(conn, "select count(*) from access_lock.locker_enrollments where locker_id = %s", (LOCKER_ID,)) == 2
    assert scalar(conn, "select required_count from access_lock.locker_policies where locker_id = %s", (LOCKER_ID,)) == 2


def test_seed_is_idempotent(conn):
    before = scalar(conn, "select count(*) from access_lock.enrolled_users")
    conn.execute(SEED.read_text(encoding="utf-8"))
    assert scalar(conn, "select count(*) from access_lock.enrolled_users") == before


# --- Tenant isolation ------------------------------------------------------------------------


def test_api_role_without_tenant_sees_nothing(conn):
    as_api(conn, tenant_id=None)
    assert scalar(conn, "select count(*) from access_lock.tenants") == 0
    assert scalar(conn, "select count(*) from access_lock.lockers") == 0
    assert scalar(conn, "select count(*) from access_lock.enrolled_users") == 0


def test_api_role_sees_only_its_tenant(conn):
    make_other_tenant(conn)
    as_api(conn, TENANT_ID)
    assert [r[0] for r in conn.execute("select id::text from access_lock.lockers")] == [LOCKER_ID]
    as_owner(conn)
    as_api(conn, OTHER_TENANT)
    assert [r[0] for r in conn.execute("select id::text from access_lock.lockers")] == [OTHER_LOCKER]


def test_api_role_cannot_write_into_another_tenant(conn):
    make_other_tenant(conn)
    as_api(conn, TENANT_ID)
    expect_error(
        conn,
        errors.InsufficientPrivilege,
        "insert into access_lock.sites (tenant_id, name) values (%s, 'Sneaky')",
        (OTHER_TENANT,),
    )
    # Rows of another tenant are invisible, so an update matches nothing.
    conn.execute("update access_lock.lockers set name = 'Renamed' where id = %s", (OTHER_LOCKER,))
    as_owner(conn)
    assert scalar(conn, "select name from access_lock.lockers where id = %s", (OTHER_LOCKER,)) == "Other Locker"


def test_api_role_cannot_move_a_row_to_another_tenant(conn):
    make_other_tenant(conn)
    as_api(conn, TENANT_ID)
    expect_error(
        conn,
        errors.InsufficientPrivilege,
        "update access_lock.sites set tenant_id = %s where id = %s",
        (OTHER_TENANT, SITE_ID),
    )


def test_composite_foreign_keys_block_cross_tenant_references(conn):
    make_other_tenant(conn)
    # A locker of the other tenant placed at this tenant's site.
    expect_error(
        conn,
        errors.ForeignKeyViolation,
        "insert into access_lock.lockers (tenant_id, site_id, name, hardware_id) "
        "values (%s, %s, 'Mixed', 'LOCK-MIXED')",
        (OTHER_TENANT, SITE_ID),
    )
    # An unlock request naming a second party from another tenant.
    expect_error(
        conn,
        errors.ForeignKeyViolation,
        "insert into access_lock.unlock_requests "
        "(tenant_id, locker_id, requester_id, second_party_id, reason, expires_at) "
        "values (%s, %s, %s, %s, 'x', now() + interval '5 minutes')",
        (TENANT_ID, LOCKER_ID, PERSON_A, OTHER_USER),
    )


def test_tenant_setting_ends_with_the_transaction(database_url):
    with psycopg.connect(database_url) as connection:
        connection.execute("select access_lock.set_tenant(%s)", (TENANT_ID,))
        assert scalar(connection, "select access_lock.current_tenant_id()::text") == TENANT_ID
        connection.commit()
        assert scalar(connection, "select access_lock.current_tenant_id()") is None


def test_set_tenant_rejects_null(conn):
    as_api(conn, tenant_id=None)
    expect_error(conn, errors.InvalidParameterValue, "select access_lock.set_tenant(null)")


# --- Privileges ------------------------------------------------------------------------------


@pytest.mark.parametrize("role", ["anon", "authenticated", "service_role"])
def test_data_api_roles_have_no_access(conn, role):
    conn.execute(f"set local role {role}")
    expect_error(conn, errors.InsufficientPrivilege, "select * from access_lock.lockers")
    expect_error(
        conn,
        errors.InsufficientPrivilege,
        "select * from access_lock.resolve_mobile_identity(%s)",
        (str(uuid.uuid4()),),
    )
    expect_error(conn, errors.InsufficientPrivilege, "select access_lock.set_tenant(%s)", (TENANT_ID,))


def test_api_role_cannot_delete(conn):
    request_id = create_request(conn)
    as_api(conn)
    expect_error(
        conn, errors.InsufficientPrivilege, "delete from access_lock.unlock_requests where id = %s", (request_id,)
    )
    expect_error(conn, errors.InsufficientPrivilege, "delete from access_lock.enrolled_users")


def test_api_role_cannot_change_tenants_or_memberships(conn):
    as_api(conn)
    expect_error(conn, errors.InsufficientPrivilege, "update access_lock.tenants set name = 'X'")
    expect_error(
        conn,
        errors.InsufficientPrivilege,
        "insert into access_lock.tenant_memberships (tenant_id, auth_user_id, role) values (%s, %s, 'owner')",
        (TENANT_ID, str(uuid.uuid4())),
    )


def test_api_role_cannot_update_telemetry(conn):
    as_api(conn)
    conn.execute(
        "insert into access_lock.lock_telemetry (tenant_id, locker_id, event_type) values (%s, %s, 'heartbeat')",
        (TENANT_ID, LOCKER_ID),
    )
    expect_error(conn, errors.InsufficientPrivilege, "update access_lock.lock_telemetry set event_type = 'x'")


# --- Identity lookups ------------------------------------------------------------------------


def test_resolve_mobile_identity_returns_only_the_linked_user(conn):
    auth_id = add_auth_user(conn)
    conn.execute("update access_lock.enrolled_users set auth_user_id = %s where id = %s", (auth_id, PERSON_A))
    as_api(conn, tenant_id=None)
    rows = conn.execute("select * from access_lock.resolve_mobile_identity(%s)", (auth_id,)).fetchall()
    assert len(rows) == 1
    tenant_id, tenant_status, user_id, user_status, _name, employee_id = rows[0]
    assert (str(tenant_id), tenant_status, str(user_id), user_status, employee_id) == (
        TENANT_ID, "active", PERSON_A, "active", "DEMO-A"
    )
    assert conn.execute(
        "select * from access_lock.resolve_mobile_identity(%s)", (str(uuid.uuid4()),)
    ).fetchall() == []


def test_resolve_admin_memberships_skips_inactive(conn):
    active_admin = add_auth_user(conn)
    inactive_admin = add_auth_user(conn)
    conn.execute(
        "insert into access_lock.tenant_memberships (tenant_id, auth_user_id, role, active) "
        "values (%s, %s, 'admin', true), (%s, %s, 'owner', false)",
        (TENANT_ID, active_admin, TENANT_ID, inactive_admin),
    )
    as_api(conn, tenant_id=None)
    rows = conn.execute("select * from access_lock.resolve_admin_memberships(%s)", (active_admin,)).fetchall()
    assert [(str(r[0]), r[3]) for r in rows] == [(TENANT_ID, "admin")]
    assert conn.execute(
        "select * from access_lock.resolve_admin_memberships(%s)", (inactive_admin,)
    ).fetchall() == []


def test_deleting_an_auth_user_unlinks_the_enrolled_user(conn):
    auth_id = add_auth_user(conn)
    conn.execute("update access_lock.enrolled_users set auth_user_id = %s where id = %s", (auth_id, PERSON_A))
    conn.execute("delete from auth.users where id = %s", (auth_id,))
    assert scalar(conn, "select auth_user_id from access_lock.enrolled_users where id = %s", (PERSON_A,)) is None


# --- Unlock request state machine ------------------------------------------------------------


def test_full_unlock_lifecycle_as_api(conn):
    as_api(conn)
    request_id = create_request(conn)
    for status in ("approved_waiting_second_party", "presence_verifying", "token_issued", "actuated"):
        set_status(conn, request_id, status)
    assert scalar(conn, "select status from access_lock.unlock_requests where id = %s", (request_id,)) == "actuated"


def test_requests_must_start_pending(conn):
    expect_error(
        conn,
        errors.CheckViolation,
        "insert into access_lock.unlock_requests "
        "(tenant_id, locker_id, requester_id, status, reason, expires_at) "
        "values (%s, %s, %s, 'token_issued', 'x', now() + interval '5 minutes')",
        (TENANT_ID, LOCKER_ID, PERSON_A),
    )


@pytest.mark.parametrize(
    ("path", "illegal"),
    [
        ((), "token_issued"),
        ((), "actuated"),
        (("approved_waiting_second_party",), "token_issued"),
        (("approved_waiting_second_party",), "rejected"),
        (("approved_waiting_second_party", "presence_verifying"), "actuated"),
        (("approved_waiting_second_party", "presence_verifying", "token_issued"), "pending_review"),
    ],
)
def test_illegal_transitions_are_rejected(conn, path, illegal):
    request_id = create_request(conn)
    for status in path:
        set_status(conn, request_id, status)
    expect_error(
        conn,
        errors.CheckViolation,
        "update access_lock.unlock_requests set status = %s where id = %s",
        (illegal, request_id),
    )


@pytest.mark.parametrize("terminal", ["rejected", "expired"])
def test_finished_requests_are_immutable(conn, terminal):
    request_id = create_request(conn)
    set_status(conn, request_id, terminal)
    expect_error(
        conn,
        errors.CheckViolation,
        "update access_lock.unlock_requests set admin_review_reason = 'edited' where id = %s",
        (request_id,),
    )


def test_request_identity_fields_are_immutable(conn):
    request_id = create_request(conn)
    expect_error(
        conn,
        errors.CheckViolation,
        "update access_lock.unlock_requests set requester_id = %s, second_party_id = null where id = %s",
        (PERSON_B, request_id),
    )


def test_one_active_request_per_locker(conn):
    first = create_request(conn)
    # Either person may initiate, but not while another request is in progress.
    expect_error(
        conn,
        errors.UniqueViolation,
        "insert into access_lock.unlock_requests "
        "(tenant_id, locker_id, requester_id, second_party_id, reason, expires_at) "
        "values (%s, %s, %s, %s, 'Second', now() + interval '10 minutes')",
        (TENANT_ID, LOCKER_ID, PERSON_B, PERSON_A),
    )
    set_status(conn, first, "expired")
    assert create_request(conn, requester=PERSON_B, second_party=PERSON_A) is not None


def test_requester_cannot_be_second_party(conn):
    expect_error(
        conn,
        errors.CheckViolation,
        "insert into access_lock.unlock_requests "
        "(tenant_id, locker_id, requester_id, second_party_id, reason, expires_at) "
        "values (%s, %s, %s, %s, 'x', now() + interval '5 minutes')",
        (TENANT_ID, LOCKER_ID, PERSON_A, PERSON_A),
    )


# --- Enrollment and policy limits ------------------------------------------------------------


def test_at_most_three_active_enrollments_per_locker(conn):
    person_c = add_user(conn, "DEMO-C")
    person_d = add_user(conn, "DEMO-D")
    as_api(conn)
    enroll = (
        "insert into access_lock.locker_enrollments (tenant_id, locker_id, user_id) "
        "values (%s, %s, %s) returning id"
    )
    scalar(conn, enroll, (TENANT_ID, LOCKER_ID, person_c))
    expect_error(conn, errors.CheckViolation, enroll, (TENANT_ID, LOCKER_ID, person_d))
    conn.execute(
        "update access_lock.locker_enrollments set revoked_at = now() where user_id = %s", (person_c,)
    )
    assert scalar(conn, enroll, (TENANT_ID, LOCKER_ID, person_d)) is not None


@pytest.mark.parametrize(("required", "enrolled"), [(1, 3), (3, 2), (2, 4)])
def test_policy_must_be_n_of_m_within_limits(conn, required, enrolled):
    expect_error(
        conn,
        errors.CheckViolation,
        "update access_lock.locker_policies set required_count = %s, enrolled_count = %s where locker_id = %s",
        (required, enrolled, LOCKER_ID),
    )


def test_one_live_device_per_user(conn):
    insert = (
        "insert into access_lock.devices (tenant_id, user_id, platform, public_key_fingerprint) "
        "values (%s, %s, 'android', %s)"
    )
    conn.execute(insert, (TENANT_ID, PERSON_A, "a" * 64))
    expect_error(conn, errors.UniqueViolation, insert, (TENANT_ID, PERSON_A, "b" * 64))
    conn.execute("update access_lock.devices set status = 'revoked' where user_id = %s", (PERSON_A,))
    conn.execute(insert, (TENANT_ID, PERSON_A, "b" * 64))


def test_device_fingerprint_must_be_lowercase_hex(conn):
    expect_error(
        conn,
        errors.CheckViolation,
        "insert into access_lock.devices (tenant_id, user_id, platform, public_key_fingerprint) "
        "values (%s, %s, 'android', %s)",
        (TENANT_ID, PERSON_A, "not-a-fingerprint"),
    )


# --- OTP, presence and grants ----------------------------------------------------------------


def otp_insert(conn, request_id, max_attempts=2, attempts=0, lifetime="3 minutes"):
    conn.execute(
        "insert into access_lock.otp_challenges "
        "(tenant_id, request_id, recipient_id, otp_hash, otp_salt, otp_ciphertext, "
        " max_attempts, attempts, expires_at) "
        f"values (%s, %s, %s, %s, %s, 'ciphertext', %s, %s, now() + interval '{lifetime}')",
        (TENANT_ID, request_id, PERSON_B, "h" * 64, "s" * 32, max_attempts, attempts),
    )


def test_otp_allows_at_most_two_attempts(conn):
    request_id = create_request(conn)
    with pytest.raises(errors.CheckViolation):
        with conn.transaction():
            otp_insert(conn, request_id, max_attempts=3)
    otp_insert(conn, request_id)
    conn.execute("update access_lock.otp_challenges set attempts = 2 where request_id = %s", (request_id,))
    expect_error(
        conn,
        errors.CheckViolation,
        "update access_lock.otp_challenges set attempts = 3 where request_id = %s",
        (request_id,),
    )


def test_otp_lifetime_is_capped(conn):
    request_id = create_request(conn)
    with pytest.raises(errors.CheckViolation):
        with conn.transaction():
            otp_insert(conn, request_id, lifetime="11 minutes")


@pytest.mark.parametrize(
    ("session_id", "valid"),
    [("0011223344556677", True), ("0011223344556677ff", False), ("not-hex-at-all!!", False), ("", False)],
)
def test_presence_session_id_is_sixteen_hex_characters(conn, session_id, valid):
    query = (
        "insert into access_lock.presence_sessions (tenant_id, user_id, locker_id, ble_session_id) "
        "values (%s, %s, %s, %s)"
    )
    params = (TENANT_ID, PERSON_A, LOCKER_ID, session_id)
    if valid:
        conn.execute(query, params)
    else:
        expect_error(conn, errors.CheckViolation, query, params)


@pytest.mark.parametrize(("lifetime", "valid"), [(45, True), (120, True), (121, False), (0, False)])
def test_grant_lifetime_matches_firmware_cap(conn, lifetime, valid):
    request_id = create_request(conn)
    query = (
        "insert into access_lock.signed_unlock_grants "
        "(tenant_id, request_id, locker_id, key_id, nonce, issued_at, expires_at) "
        "values (%s, %s, %s, 'worker-v1', %s, now(), now() + make_interval(secs => %s))"
    )
    params = (TENANT_ID, request_id, LOCKER_ID, uuid.uuid4().hex, lifetime)
    if valid:
        conn.execute(query, params)
    else:
        expect_error(conn, errors.CheckViolation, query, params)


def test_grant_nonce_is_single_use(conn):
    first = create_request(conn)
    nonce = uuid.uuid4().hex
    insert = (
        "insert into access_lock.signed_unlock_grants "
        "(tenant_id, request_id, locker_id, key_id, nonce, issued_at, expires_at) "
        "values (%s, %s, %s, 'worker-v1', %s, now(), now() + interval '45 seconds')"
    )
    conn.execute(insert, (TENANT_ID, first, LOCKER_ID, nonce))
    set_status(conn, first, "expired")
    second = create_request(conn)
    expect_error(conn, errors.UniqueViolation, insert, (TENANT_ID, second, LOCKER_ID, nonce))


# --- Audit log -------------------------------------------------------------------------------


def write_audit(conn, event_type, details="{}", created_at=None):
    return conn.execute(
        "insert into access_lock.audit_log_entries "
        "(tenant_id, actor_type, actor_id, event_type, details, created_at) "
        "values (%s, 'system', 'test', %s, %s::jsonb, coalesce(%s::timestamptz, now())) "
        "returning seq, previous_hash, entry_hash, created_at",
        (TENANT_ID, event_type, details, created_at),
    ).fetchone()


def test_audit_entries_are_hash_chained(conn):
    as_api(conn)
    first = write_audit(conn, "unlock_request.created", '{"b": 2, "a": 1}')
    second = write_audit(conn, "unlock_request.approved")
    third = write_audit(conn, "unlock_grant.actuated")
    assert [first[0], second[0], third[0]] == [1, 2, 3]
    assert first[1] == ""
    assert second[1] == first[2]
    assert third[1] == second[2]
    assert scalar(conn, "select access_lock.first_broken_audit_seq(%s)", (TENANT_ID,)) is None


def test_audit_chains_are_per_tenant(conn):
    make_other_tenant(conn)
    write_audit(conn, "a")
    write_audit(conn, "b")
    other = conn.execute(
        "insert into access_lock.audit_log_entries (tenant_id, actor_type, actor_id, event_type, entry_hash) "
        "values (%s, 'system', 'test', 'c', 'ignored') returning seq, previous_hash",
        (OTHER_TENANT,),
    ).fetchone()
    assert other == (1, "")


def test_audit_timestamps_cannot_be_backdated(conn):
    _seq, _prev, _hash, created_at = write_audit(conn, "backdated", created_at="2000-01-01T00:00:00Z")
    assert created_at.year >= 2026


def test_audit_log_is_append_only_even_for_the_owner(conn):
    write_audit(conn, "event")
    expect_error(conn, errors.InsufficientPrivilege, "update access_lock.audit_log_entries set event_type = 'x'")
    expect_error(conn, errors.InsufficientPrivilege, "delete from access_lock.audit_log_entries")
    expect_error(conn, errors.InsufficientPrivilege, "truncate access_lock.audit_log_entries")


def test_audit_chain_detects_tampering(conn):
    write_audit(conn, "one")
    write_audit(conn, "two")
    write_audit(conn, "three")
    # Simulate someone with direct database access bypassing the append-only trigger.
    conn.execute("alter table access_lock.audit_log_entries disable trigger audit_log_entries_append_only")
    conn.execute(
        "update access_lock.audit_log_entries set details = '{\"forged\": true}' "
        "where tenant_id = %s and seq = 2",
        (TENANT_ID,),
    )
    assert scalar(conn, "select access_lock.first_broken_audit_seq(%s)", (TENANT_ID,)) == 2


# --- Grant delivery attempts -----------------------------------------------------------------

GRANT_ATTEMPT = (
    "insert into access_lock.signed_unlock_grants "
    "(tenant_id, request_id, locker_id, key_id, nonce, issued_at, expires_at, published_at, failed_at) "
    "values (%s, %s, %s, 'worker-v1', %s, now(), now() + interval '45 seconds', %s, %s) returning id"
)


def test_failed_grant_attempts_can_be_retried(conn):
    request_id = create_request(conn)
    scalar(conn, GRANT_ATTEMPT, (TENANT_ID, request_id, LOCKER_ID, uuid.uuid4().hex, None, "now"))
    scalar(conn, GRANT_ATTEMPT, (TENANT_ID, request_id, LOCKER_ID, uuid.uuid4().hex, "now", None))
    assert scalar(conn, "select count(*) from access_lock.signed_unlock_grants where request_id = %s", (request_id,)) == 2


def test_only_one_published_grant_per_request(conn):
    request_id = create_request(conn)
    scalar(conn, GRANT_ATTEMPT, (TENANT_ID, request_id, LOCKER_ID, uuid.uuid4().hex, "now", None))
    expect_error(
        conn, errors.UniqueViolation, GRANT_ATTEMPT, (TENANT_ID, request_id, LOCKER_ID, uuid.uuid4().hex, "now", None)
    )


def test_grant_attempt_cannot_be_both_published_and_failed(conn):
    request_id = create_request(conn)
    expect_error(
        conn, errors.CheckViolation, GRANT_ATTEMPT, (TENANT_ID, request_id, LOCKER_ID, uuid.uuid4().hex, "now", "now")
    )

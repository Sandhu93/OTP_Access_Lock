"""Fixtures for the Supabase migration tests.

The migrations are applied to a fresh, throwaway database. By default that database lives in a
private Postgres 16 started with `pgserver` (no Docker, no cloud project). Set
ACCESS_LOCK_TEST_ADMIN_URL to a disposable Postgres server's admin URL to use that instead.

Supabase provides the `auth` schema and the anon/authenticated/service_role roles; a minimal
shim stands in for them here. Each test runs inside one transaction that is rolled back.
"""

from __future__ import annotations

import os
import secrets
import tempfile
from pathlib import Path

import psycopg
import pytest
from psycopg import sql

SUPABASE_DIR = Path(__file__).resolve().parents[1]
MIGRATIONS = sorted((SUPABASE_DIR / "migrations").glob("*.sql"))
SEED = SUPABASE_DIR / "seed.sql"

TENANT_ID = "28d603d7-2164-4ab3-adb6-0d53334e98e6"
LOCKER_ID = "acba64a7-bbd9-46a8-afe2-0fe155d70ad3"
SITE_ID = "6f0c0a52-5d1e-4a43-9a51-3c2f8d9e0b11"
PERSON_A = "0b8f3c1e-7a2d-4e6b-9c1a-00000000a001"
PERSON_B = "0b8f3c1e-7a2d-4e6b-9c1a-00000000b001"

SUPABASE_SHIM = """
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if not exists (select 1 from pg_roles where rolname = r) then
      execute format('create role %I nologin', r);
    end if;
  end loop;
end $$;
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key, email text);
"""


def _admin_url() -> tuple[str, object | None]:
    configured = os.environ.get("ACCESS_LOCK_TEST_ADMIN_URL")
    if configured:
        return configured, None
    import pgserver  # imported lazily so an external server needs no pgserver install

    data_dir = Path(tempfile.mkdtemp(prefix="access-lock-pg-"))
    server = pgserver.get_server(str(data_dir), cleanup_mode="delete")
    return server.get_uri(), server


def _with_database(url: str, dbname: str) -> str:
    return psycopg.conninfo.make_conninfo(url, dbname=dbname)


@pytest.fixture(scope="session")
def database_url():
    admin_url, server = _admin_url()
    dbname = f"access_lock_test_{secrets.token_hex(4)}"
    with psycopg.connect(admin_url, autocommit=True) as admin:
        admin.execute(sql.SQL("create database {}").format(sql.Identifier(dbname)))
    url = _with_database(admin_url, dbname)
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(SUPABASE_SHIM)
        for migration in MIGRATIONS:
            conn.execute(migration.read_text(encoding="utf-8"))
        conn.execute(SEED.read_text(encoding="utf-8"))
    yield url
    with psycopg.connect(admin_url, autocommit=True) as admin:
        admin.execute(sql.SQL("drop database {} with (force)").format(sql.Identifier(dbname)))
    if server is not None:
        server.cleanup()


@pytest.fixture
def conn(database_url):
    """A connection as the table owner, inside a transaction that is always rolled back."""
    connection = psycopg.connect(database_url)
    connection.execute("select 1")  # open the outer transaction so nested blocks are savepoints
    try:
        yield connection
    finally:
        connection.rollback()
        connection.close()


def as_api(connection, tenant_id: str | None = TENANT_ID) -> None:
    """Switch the rest of the current transaction to the Worker's role and tenant."""
    connection.execute("set local role access_lock_api")
    if tenant_id is not None:
        connection.execute("select access_lock.set_tenant(%s)", (tenant_id,))


def as_owner(connection) -> None:
    connection.execute("reset role")
    connection.execute("select set_config('access_lock.tenant_id', '', true)")


def expect_error(connection, error, query, params=None):
    """Assert that a statement fails, keeping the outer test transaction usable."""
    with pytest.raises(error):
        with connection.transaction():
            connection.execute(query, params)


def scalar(connection, query, params=None):
    row = connection.execute(query, params).fetchone()
    return None if row is None else row[0]

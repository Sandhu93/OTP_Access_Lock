"""Throwaway Postgres for the migration tests and the Worker tests.

Starts a private Postgres 16 with `pgserver` (or uses ACCESS_LOCK_TEST_ADMIN_URL), stands in for
the parts of Supabase the migrations rely on (the auth schema and the Data API roles), and applies
the migrations and the seed to a fresh database.
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

import psycopg
from psycopg import sql

SUPABASE_DIR = Path(__file__).resolve().parents[1]
MIGRATIONS = sorted((SUPABASE_DIR / "migrations").glob("*.sql"))
SEED = SUPABASE_DIR / "seed.sql"

# Local throwaway cluster only. The real password is set by hand in Supabase (supabase/README.md).
TEST_API_PASSWORD = "access-lock-local-test-only"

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


def start_server():
    """Return (admin_url, server or None)."""
    configured = os.environ.get("ACCESS_LOCK_TEST_ADMIN_URL")
    if configured:
        return configured, None
    import pgserver  # only needed when no external server is given

    data_dir = Path(tempfile.mkdtemp(prefix="access-lock-pg-"))
    server = pgserver.get_server(str(data_dir), cleanup_mode="delete")
    return server.get_uri(), server


def database_url(admin_url: str, dbname: str, user: str | None = None, password: str | None = None) -> str:
    params = {"dbname": dbname}
    if user:
        params.update(user=user, password=password or "")
    return psycopg.conninfo.make_conninfo(admin_url, **params)


def create_database(admin_url: str, dbname: str, *, enable_api_login: bool = False) -> str:
    """Create `dbname` with the shim, migrations and seed applied. Returns its owner URL."""
    with psycopg.connect(admin_url, autocommit=True) as admin:
        admin.execute(sql.SQL("create database {}").format(sql.Identifier(dbname)))
    url = database_url(admin_url, dbname)
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(SUPABASE_SHIM)
        for migration in MIGRATIONS:
            conn.execute(migration.read_text(encoding="utf-8"))
        conn.execute(SEED.read_text(encoding="utf-8"))
        if enable_api_login:
            conn.execute(
                sql.SQL("alter role access_lock_api with login password {}").format(sql.Literal(TEST_API_PASSWORD))
            )
    return url


def drop_database(admin_url: str, dbname: str) -> None:
    with psycopg.connect(admin_url, autocommit=True) as admin:
        admin.execute(sql.SQL("drop database if exists {} with (force)").format(sql.Identifier(dbname)))

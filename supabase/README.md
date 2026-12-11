# Supabase database

The Access Lock system of record on Supabase Postgres. It replaces the Django models and the Neon
database. Tables live in a private `access_lock` schema that the Supabase Data API does not expose.
The dashboard and the app never query the database directly; only the Cloudflare Worker (the API)
does, as the `access_lock_api` role.

```text
migrations/20261208100000_access_lock_schema.sql    tables, constraints, state machine, audit chain
migrations/20261208100100_access_lock_security.sql  api role, privileges, row-level security
migrations/20261209100000_grant_delivery_attempts.sql  grant recorded before publishing; retryable attempts
seed.sql                                            demo tenant, locker, Person A and Person B
tests/                                              pytest suite run against a throwaway Postgres
```

## What the database enforces

These rules hold even if the API has a bug:

- **Tenant isolation.** Every tenant-owned table has row-level security. The Worker calls
  `access_lock.set_tenant(id)` at the start of each transaction, and with no tenant set it sees no
  rows. Composite foreign keys stop a row from pointing at another tenant's data.
- **One initiator at a time.** A locker can have only one unlock request in progress.
- **Request state machine.** Requests start in `pending_review` and follow the transitions in
  `docs/API_CONTRACT.md`. Finished requests cannot be edited.
- **Limits.** At most 3 active enrollments per locker. The policy is N-of-M with 2 ≤ N ≤ M ≤ 3.
  OTPs allow at most 2 attempts and live at most 10 minutes. Grants live at most 120 seconds, the
  firmware's cap, and each nonce is used once.
- **Audit log.** The log is append-only, even for the table owner. Each tenant has its own SHA-256
  hash chain, and timestamps are set by the server. `access_lock.first_broken_audit_seq(tenant)`
  returns the first entry that was tampered with, or null if the chain is intact.

## Apply to your Supabase project

Use either the SQL editor or the CLI.

**SQL editor (no tools to install).** In the Supabase dashboard, open SQL Editor. Paste and run
each file in this order:

1. `migrations/20261208100000_access_lock_schema.sql`
2. `migrations/20261208100100_access_lock_security.sql`
3. `migrations/20261209100000_grant_delivery_attempts.sql`
4. `seed.sql`

**Supabase CLI.** Run these commands:

```bash
npx supabase login
npx supabase init                               # once: creates supabase/config.toml, keeps these files
npx supabase link --project-ref <project-ref>  # the subdomain of NEXT_PUBLIC_SUPABASE_URL
npx supabase db push                            # applies migrations/
```

Then run `seed.sql` in the SQL editor. `db push` does not run the seed against a hosted project.

### Give the Worker a database login

The role is created without a login so that no password lives in this repository. Pick a long
random password. Store it only in your password manager and in the Worker's secrets. Then run this
in the SQL editor:

```sql
alter role access_lock_api with login password 'paste-the-generated-password-here';
```

The Worker connects through the Supabase connection pooler in **transaction mode** (port 6543). The
user name is `access_lock_api.<project-ref>`. Find the host under Connect → Transaction pooler.
Transaction mode suits the design, because the tenant setting lasts for exactly one transaction. The
connection string is a secret:

- For local runs, put it in `worker/.dev.vars`, which is gitignored.
- For production, set it with `wrangler secret put`.

Never put it in a `NEXT_PUBLIC_` variable.

### Link sign-in accounts

Sign-in uses Supabase Auth.

1. Create the accounts under Authentication → Users → Add user.
2. Link each account to a person or an admin in the SQL editor:

```sql
-- Mobile users: Person A and Person B from the seed.
update access_lock.enrolled_users
   set auth_user_id = (select id from auth.users where email = 'person-a@example.com')
 where employee_id = 'DEMO-A';
update access_lock.enrolled_users
   set auth_user_id = (select id from auth.users where email = 'person-b@example.com')
 where employee_id = 'DEMO-B';

-- Dashboard admin for the demo tenant.
insert into access_lock.tenant_memberships (tenant_id, auth_user_id, role)
select '28d603d7-2164-4ab3-adb6-0d53334e98e6', id, 'owner'
  from auth.users where email = 'admin@example.com';
```

A person's mobile account and an admin account should be different accounts.

## Local and production configuration

| Value | Local | Production |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | `dashboard/.env.local` | Cloudflare Pages → Settings → Environment variables |
| `NEXT_PUBLIC_API_BASE_URL` | `http://127.0.0.1:8787` (`wrangler dev`) | the deployed Worker URL |
| Database URL for `access_lock_api`, signing key, EMQX credentials | `worker/.dev.vars` | `wrangler secret put` |

Local and production both use the same hosted Supabase project, which keeps the demo on the free
plan. To develop fully offline instead, run `npx supabase start` (needs Docker). It applies
`migrations/` and `seed.sql` to a local stack.

The publishable key is safe in the browser only because the Data API cannot reach `access_lock`.
Do not add `access_lock` to the exposed schemas in API settings.

Free projects pause after about a week with no activity. Resume them from the Supabase dashboard.

## Tests

The tests start a private Postgres 16 with `pgserver`, so they need no Docker and no cloud project.
They add a small stand-in for Supabase's `auth` schema and roles, apply the migrations and the seed,
and run each test in a transaction that is rolled back. The Worker tests (`worker/`) reuse the same throwaway database through
`serve_test_db.py`.

```bash
python -m venv .venv && .venv/Scripts/activate   # macOS/Linux: source .venv/bin/activate
pip install -r supabase/tests/requirements.txt
cd supabase/tests && python -m pytest -q
```

To use an existing disposable Postgres server instead, set `ACCESS_LOCK_TEST_ADMIN_URL`. The tests
create and drop their own database on it.

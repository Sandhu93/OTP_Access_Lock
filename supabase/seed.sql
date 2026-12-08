-- Access Lock demo seed. Idempotent: safe to run more than once.
--
-- The tenant and locker IDs are the ones compiled into the demo firmware
-- (include/demo_device_config.h: DEMO_TENANT_ID / DEMO_LOCKER_ID) and hardcoded in the app
-- (mobile/src/App.js: LOCKER_ID), so the lock's MQTT topics match these rows.
-- Names mirror backend/core/management/commands/bootstrap_dev.py.
--
-- Person A and Person B start without a Supabase Auth account (auth_user_id is null).
-- Link them after creating the accounts; see supabase/README.md.
-- Run as the table owner (postgres), not as access_lock_api.

insert into access_lock.tenants (id, name, slug, status)
values ('28d603d7-2164-4ab3-adb6-0d53334e98e6', 'Northstar Bank', 'northstar-bank', 'active')
on conflict (id) do nothing;

insert into access_lock.sites (id, tenant_id, name, region)
values ('6f0c0a52-5d1e-4a43-9a51-3c2f8d9e0b11', '28d603d7-2164-4ab3-adb6-0d53334e98e6',
        'Mumbai Operations', 'Mumbai')
on conflict (id) do nothing;

insert into access_lock.lockers (id, tenant_id, site_id, name, hardware_id, status)
values ('acba64a7-bbd9-46a8-afe2-0fe155d70ad3', '28d603d7-2164-4ab3-adb6-0d53334e98e6',
        '6f0c0a52-5d1e-4a43-9a51-3c2f8d9e0b11', 'Local Test Locker', 'LOCK-LOCAL-001', 'offline')
on conflict (id) do nothing;

insert into access_lock.locker_policies (locker_id, tenant_id, required_count, enrolled_count)
values ('acba64a7-bbd9-46a8-afe2-0fe155d70ad3', '28d603d7-2164-4ab3-adb6-0d53334e98e6', 2, 3)
on conflict (locker_id) do nothing;

insert into access_lock.enrolled_users (id, tenant_id, display_name, employee_id, title, status)
values
  ('0b8f3c1e-7a2d-4e6b-9c1a-00000000a001', '28d603d7-2164-4ab3-adb6-0d53334e98e6',
   'Person A', 'DEMO-A', 'Requester', 'active'),
  ('0b8f3c1e-7a2d-4e6b-9c1a-00000000b001', '28d603d7-2164-4ab3-adb6-0d53334e98e6',
   'Person B', 'DEMO-B', 'Second party', 'active')
on conflict (id) do nothing;

insert into access_lock.locker_enrollments (tenant_id, locker_id, user_id)
values
  ('28d603d7-2164-4ab3-adb6-0d53334e98e6', 'acba64a7-bbd9-46a8-afe2-0fe155d70ad3',
   '0b8f3c1e-7a2d-4e6b-9c1a-00000000a001'),
  ('28d603d7-2164-4ab3-adb6-0d53334e98e6', 'acba64a7-bbd9-46a8-afe2-0fe155d70ad3',
   '0b8f3c1e-7a2d-4e6b-9c1a-00000000b001')
on conflict (locker_id, user_id) do nothing;

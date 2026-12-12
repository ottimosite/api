begin;

create extension if not exists pgtap with schema extensions;

select plan(11);

-- The Netlify functions call PostgREST with the service-role key. The key
-- bypasses row level security, but Postgres still requires table-level
-- grants: without these the verified-lifecycle flow fails with 42501 on
-- its first workspace_members SELECT and no workspace is ever created.
-- has_table_privilege checks a single privilege at a time, so extra
-- pre-existing privileges (REFERENCES, TRIGGER, TRUNCATE) do not fail
-- these tests the way an exact-set assertion would.

select ok(
  has_table_privilege('service_role', 'public.workspaces', 'SELECT'),
  'service_role can select workspaces'
);
select ok(
  has_table_privilege('service_role', 'public.workspaces', 'INSERT'),
  'service_role can insert workspaces'
);
select ok(
  has_table_privilege('service_role', 'public.workspaces', 'DELETE'),
  'service_role can delete workspaces (membership rollback)'
);
select ok(
  has_table_privilege('service_role', 'public.workspace_members', 'SELECT'),
  'service_role can select workspace members'
);
select ok(
  has_table_privilege('service_role', 'public.workspace_members', 'INSERT'),
  'service_role can insert workspace members'
);
select ok(
  has_table_privilege('service_role', 'public.websites', 'SELECT'),
  'service_role can select websites'
);
select ok(
  has_table_privilege('service_role', 'public.websites', 'INSERT'),
  'service_role can insert websites'
);
select ok(
  has_table_privilege('service_role', 'public.tenant_state', 'SELECT'),
  'service_role can select tenant state'
);
select ok(
  has_table_privilege('service_role', 'public.tenant_state', 'INSERT'),
  'service_role can insert tenant state'
);
select ok(
  has_table_privilege('service_role', 'public.tenant_state', 'UPDATE'),
  'service_role can update tenant state (upsert merge)'
);
select ok(
  has_table_privilege('service_role', 'public.account_roles', 'SELECT'),
  'service_role can select account roles'
);

select * from finish();

rollback;

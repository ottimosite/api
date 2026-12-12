begin;

create extension if not exists pgtap with schema extensions;

select plan(7);

select has_table('public', 'account_roles', 'account roles table exists');
select has_function('public', 'is_account_admin', ARRAY['uuid'], 'admin lookup helper exists');
select has_function('public', 'set_account_role', ARRAY['uuid', 'public.account_role', 'uuid'], 'role setter exists');
select col_is_pk('public', 'account_roles', 'user_id', 'account identity is the primary key');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.account_roles'::regclass),
  'account roles are locked behind row-level security'
);
select is(
  public.is_account_admin('11111111-1111-1111-1111-111111111111'),
  false,
  'unknown accounts are not admins'
);
select throws_ok(
  $$select public.set_account_role('11111111-1111-1111-1111-111111111111', 'client'::public.account_role, '22222222-2222-2222-2222-222222222222')$$,
  '42501',
  null,
  'non-admin actors cannot change roles'
);

select * from finish();

rollback;
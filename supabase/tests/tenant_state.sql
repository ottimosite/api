begin;

create extension if not exists pgtap with schema extensions;

select plan(6);

select has_table('public', 'tenant_state', 'tenant state table exists');
select col_is_pk('public', 'tenant_state', 'storage_key', 'storage key is the primary key');
select col_is_fk('public', 'tenant_state', 'tenant_id', 'tenant state references workspace');
select col_type_is('public', 'tenant_state', 'value', 'jsonb', 'stored envelope is jsonb');
select has_index('public', 'tenant_state', 'tenant_state_tenant_idx', 'tenant lookup index exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.tenant_state'::regclass),
  'tenant state is locked behind row-level security'
);

select * from finish();

rollback;

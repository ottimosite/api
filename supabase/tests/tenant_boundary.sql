begin;

create extension if not exists pgtap with schema extensions;

select plan(21);

select has_table('public', 'workspaces', 'workspaces table exists');
select has_table('public', 'workspace_members', 'workspace membership table exists');
select has_table('public', 'websites', 'websites table exists');
select has_table('public', 'tenant_state', 'tenant state stores saved audit data');
select has_table('public', 'rate_limit_buckets', 'durable rate limits exist');
select has_table('public', 'contact_messages', 'contact messages exist');
select has_table('public', 'paid_audit_requests', 'paid pilot requests have durable fulfillment state');
select hasnt_table('public', 'profiles', 'legacy profiles table was retired');
select hasnt_table('public', 'audits', 'legacy audits table was retired');
select hasnt_table('public', 'audit_findings', 'legacy findings table was retired');
select hasnt_table('public', 'optimization_actions', 'legacy actions table was retired');
select hasnt_table('public', 'reports', 'legacy reports table was retired');

select has_index('public', 'workspace_members', 'workspace_members_user_idx', 'membership user index exists');
select has_index('public', 'websites', 'websites_workspace_idx', 'website workspace index exists');
select has_index('public', 'tenant_state', 'tenant_state_tenant_idx', 'tenant state tenant index exists');

select col_is_fk('public', 'workspace_members', 'workspace_id', 'membership references workspace');
select col_is_fk('public', 'workspace_members', 'user_id', 'membership references auth user');
select col_is_fk('public', 'websites', 'workspace_id', 'website references workspace');
select col_is_fk('public', 'tenant_state', 'tenant_id', 'tenant state references workspace');

select hasnt_function('public', 'is_workspace_member', ARRAY['uuid'], 'legacy membership helper was retired');
select hasnt_function('public', 'is_workspace_admin', ARRAY['uuid'], 'legacy admin helper was retired');

select * from finish();

rollback;

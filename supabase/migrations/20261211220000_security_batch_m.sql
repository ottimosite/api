-- Batch M: Paladin security rulings (2026-12-11). F2 + F3.
--
-- F2: the browser never calls Supabase directly — every data path goes
-- through Netlify functions with the service-role key — so the
-- `authenticated` PostgREST grants from 20260923214501 only served to let
-- a signed-in user with their own token bypass function-level rules
-- (plan caps, metering) and write to dead tables. Revoke them, and the
-- RLS policies that went with them, leaving service-role-only access
-- like tenant_state / account_roles / contact_messages.
--
-- Policies are dropped by name where the canonical schema created them;
-- `if exists` keeps this migration safe against environments where a
-- policy was already removed by hand.

revoke all on table public.profiles, public.workspaces, public.workspace_members,
  public.websites, public.audits, public.audit_findings,
  public.optimization_actions, public.reports from authenticated;

drop policy if exists profiles_select_self on public.profiles;
drop policy if exists profiles_insert_self on public.profiles;
drop policy if exists profiles_update_self on public.profiles;
drop policy if exists workspaces_select_member on public.workspaces;
drop policy if exists workspaces_insert_creator on public.workspaces;
drop policy if exists workspaces_update_admin on public.workspaces;
drop policy if exists workspaces_delete_owner on public.workspaces;
drop policy if exists workspace_members_select_member on public.workspace_members;
drop policy if exists workspace_members_insert_self_or_admin on public.workspace_members;
drop policy if exists workspace_members_update_admin on public.workspace_members;
drop policy if exists workspace_members_delete_admin_or_self on public.workspace_members;
drop policy if exists websites_select_member on public.websites;
drop policy if exists websites_insert_member on public.websites;
drop policy if exists websites_update_member on public.websites;
drop policy if exists websites_delete_admin on public.websites;
drop policy if exists audits_select_member on public.audits;
drop policy if exists audits_insert_member on public.audits;
drop policy if exists audits_update_member on public.audits;
drop policy if exists audits_delete_admin on public.audits;
drop policy if exists findings_select_member on public.audit_findings;
drop policy if exists findings_insert_member on public.audit_findings;
drop policy if exists findings_update_member on public.audit_findings;
drop policy if exists findings_delete_admin on public.audit_findings;
drop policy if exists actions_select_member on public.optimization_actions;
drop policy if exists actions_insert_member on public.optimization_actions;
drop policy if exists actions_update_member on public.optimization_actions;
drop policy if exists actions_delete_admin on public.optimization_actions;
drop policy if exists reports_select_member on public.reports;
drop policy if exists reports_insert_member on public.reports;
drop policy if exists reports_update_member on public.reports;
drop policy if exists reports_delete_admin on public.reports;

-- The functions are the only data path and run as service_role; record
-- the grants they need (F15: admin listing reads audits, which no
-- migration had granted service_role — live grants were broader than
-- recorded).
grant select, insert, update, delete on table public.workspaces,
  public.workspace_members, public.websites, public.audits,
  public.audit_findings, public.optimization_actions, public.reports,
  public.profiles to service_role;

revoke execute on function public.is_workspace_member(uuid) from authenticated;
revoke execute on function public.is_workspace_admin(uuid) from authenticated;

-- F3: durable rate-limit counters, shared across function instances.
-- Keys arrive pre-hashed (SHA-256 of bucket + identity) from
-- src/services/durable-rate-limit.ts, so no raw email or IP is stored.
-- Service-role only, like tenant_state.

create table if not exists public.rate_limit_buckets (
  bucket_key text primary key,
  window_start timestamptz not null default now(),
  request_count integer not null default 0
);

alter table public.rate_limit_buckets enable row level security;

revoke all on table public.rate_limit_buckets from anon, authenticated;
grant select, insert, update, delete on table public.rate_limit_buckets to service_role;

-- Atomically consume one slot in a fixed window. Returns true when the
-- request is within the limit. The insert-or-update is a single
-- statement, so concurrent function instances cannot both take the last
-- slot. Expired windows reset in place; rows are one per hashed key and
-- are pruned opportunistically below.
create or replace function public.consume_rate_limit(
  p_bucket_key text,
  p_max_requests integer,
  p_window_seconds integer
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  insert into public.rate_limit_buckets as b (bucket_key, window_start, request_count)
  values (p_bucket_key, now(), 1)
  on conflict (bucket_key) do update
    set window_start = case
          when b.window_start <= now() - make_interval(secs => p_window_seconds) then now()
          else b.window_start
        end,
        request_count = case
          when b.window_start <= now() - make_interval(secs => p_window_seconds) then 1
          else b.request_count + 1
        end
  returning b.request_count into v_count;

  -- Opportunistic prune so the table cannot grow without bound: rows
  -- whose window ended more than a day ago are dead weight. Bounded by
  -- the primary-key scan of a small table; runs only on consume.
  delete from public.rate_limit_buckets
   where window_start <= now() - interval '1 day'
     and bucket_key <> p_bucket_key;

  return v_count <= p_max_requests;
end;
$$;

revoke execute on function public.consume_rate_limit(text, integer, integer) from anon, authenticated, public;
grant execute on function public.consume_rate_limit(text, integer, integer) to service_role;

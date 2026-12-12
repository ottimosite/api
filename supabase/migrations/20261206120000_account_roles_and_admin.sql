-- Global account roles: platform admins and clients.
-- This table is server/service-role only. Browser clients must never read or write it.

create type public.account_role as enum ('admin', 'client');

create table if not exists public.account_roles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role public.account_role not null default 'client',
  granted_by uuid references auth.users(id) on delete set null,
  granted_at timestamptz not null default now(),
  constraint account_roles_role_check check (role in ('admin', 'client'))
);

alter table public.account_roles enable row level security;

-- No policies for anon/authenticated: only the service role may read or write this table.
revoke all on public.account_roles from anon, authenticated;

-- Existing accounts start as clients. The backfill never promotes anyone.
insert into public.account_roles (user_id, role)
select id, 'client'
from auth.users
on conflict (user_id) do nothing;

-- Server-side admin lookup. Not exposed to browser clients.
create or replace function public.is_account_admin(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.account_roles
    where user_id = target_user_id
      and role = 'admin'
  );
$$;

revoke all on function public.is_account_admin(uuid) from public, anon, authenticated;
grant execute on function public.is_account_admin(uuid) to service_role;

-- Atomic role change with ownership guards: only an admin can change a role,
-- an admin cannot demote themselves, and the last admin cannot be demoted.
create or replace function public.set_account_role(
  target_user_id uuid,
  new_role public.account_role,
  actor_user_id uuid
)
returns public.account_role
language plpgsql
security definer
set search_path = public
as $$
declare
  admin_count integer;
begin
  if not exists (
    select 1 from public.account_roles
    where user_id = actor_user_id and role = 'admin'
  ) then
    raise exception 'NOT_ADMIN' using errcode = '42501';
  end if;

  if target_user_id = actor_user_id and new_role <> 'admin' then
    raise exception 'CANNOT_DEMOTE_SELF' using errcode = '22023';
  end if;

  if new_role = 'client' then
    select count(*) into admin_count
    from public.account_roles
    where role = 'admin';

    if admin_count <= 1 then
      raise exception 'LAST_ADMIN' using errcode = '23514';
    end if;
  end if;

  insert into public.account_roles (user_id, role, granted_by, granted_at)
  values (target_user_id, new_role, actor_user_id, now())
  on conflict (user_id) do update
    set role = excluded.role,
        granted_by = excluded.granted_by,
        granted_at = now();

  return new_role;
end;
$$;

revoke all on function public.set_account_role(uuid, public.account_role, uuid) from public, anon, authenticated;
grant execute on function public.set_account_role(uuid, public.account_role, uuid) to service_role;
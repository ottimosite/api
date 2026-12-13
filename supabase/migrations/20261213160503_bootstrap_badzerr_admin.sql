-- Bootstrap the initial platform administrator after Adrian's approval.
-- Resolve by the confirmed email address instead of embedding an Auth UUID.
do $$
declare
  target_user_id uuid;
  matching_users integer;
begin
  select count(*)
    into matching_users
  from auth.users
  where lower(email) = 'badzerr@gmail.com'
    and email_confirmed_at is not null;

  if matching_users <> 1 then
    raise exception 'Expected one confirmed badzerr@gmail.com account, found %', matching_users;
  end if;

  select id into target_user_id
  from auth.users
  where lower(email) = 'badzerr@gmail.com'
    and email_confirmed_at is not null;

  if exists (select 1 from public.account_roles where role = 'admin') then
    raise exception 'An administrator already exists; use the normal role-management flow';
  end if;

  insert into public.account_roles (user_id, role, granted_by, granted_at)
  values (target_user_id, 'admin', null, now())
  on conflict (user_id) do update
    set role = 'admin', granted_by = null, granted_at = now();
end;
$$;

-- Table privileges for the service role used by the Netlify functions.
--
-- service_role bypasses row level security, but Postgres still requires
-- table-level grants: without them every PostgREST call from the functions
-- fails with 42501 "permission denied for table ...". No migration had ever
-- granted anything to service_role (the earlier grants went to
-- authenticated only), so the first workspace_members SELECT in the
-- verified-lifecycle flow failed and no workspace could ever be created.
-- The functions could not sign anyone in until these grants were applied
-- directly to the hosted project on 2026-12-07; this migration records
-- them in the repo so a fresh environment never hits the same failure.
-- No RLS policy is needed for service_role: it bypasses RLS entirely.

grant select, insert, delete on table public.workspaces to service_role;
grant select, insert on table public.workspace_members to service_role;
grant select, insert on table public.websites to service_role;
grant select, insert, update on table public.tenant_state to service_role;
grant select on table public.account_roles to service_role;

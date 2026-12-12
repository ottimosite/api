-- Durable tenant state (lifecycle, websites, audits, audit jobs) for the
-- Netlify functions, stored in Supabase instead of Netlify Blobs.
--
-- Blobs was unreachable from the Functions runtime: the Blobs context was
-- never injected, so every lifecycle read/write failed before any network
-- call and no record was ever persisted for the site. Supabase already holds
-- the users and workspaces this state belongs to, and the functions already
-- talk to it with the service-role key, so the state moves here. One row per
-- storage key; the value is the versioned envelope the durable adapter
-- writes (see src/services/durable-storage.ts).
--
-- Service-role only: row level security is on and no policy grants anon or
-- authenticated access. The functions call PostgREST with the secret key,
-- which bypasses RLS. Do not add an authenticated policy here: the browser
-- never reads this table directly.

create table public.tenant_state (
  storage_key text primary key,
  tenant_id uuid not null references public.workspaces(id) on delete cascade,
  value jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index tenant_state_tenant_idx on public.tenant_state(tenant_id);

create trigger tenant_state_set_updated_at before update on public.tenant_state for each row execute function public.set_updated_at();

alter table public.tenant_state enable row level security;

revoke all on table public.tenant_state from anon, authenticated;

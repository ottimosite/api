-- Public contact messages, sent from the /contact form.
--
-- Contact messages come from unauthenticated visitors, so they cannot live
-- in public.tenant_state: its tenant_id is NOT NULL and references a
-- workspace, and a visitor has none. They get their own table instead.
--
-- The contact-message function writes with the service-role key (PostgREST
-- insert only). Row level security is on and no policy grants anon or
-- authenticated access; the browser never reads this table directly. Adrian
-- reads new messages in the Supabase table editor.
--
-- APPLYING THIS MIGRATION: do NOT run this file by hand in the Supabase
-- dashboard SQL editor. Migrations reach production only through the
-- tracked route: the Supabase GitHub integration applies pending
-- migrations when a PR merges to master (or `supabase db push` by hand).
-- Running it in the SQL editor creates the table without recording the
-- migration, so the integration re-tries it on every merge and fails.
-- Until it is applied, the contact-message function returns 503 "The
-- contact form is not set up yet." and no message is accepted — it never
-- pretends a message was saved.
--
-- NOTE: this file was edited after its first manual application
-- (2026-12-09) to make every statement idempotent, so the integration can
-- run it against production and record it. The resulting schema is
-- unchanged.

create table if not exists public.contact_messages (
  id uuid primary key default gen_random_uuid(),
  name text,
  email text not null,
  message text not null,
  created_at timestamptz not null default now()
);

create index if not exists contact_messages_created_at_idx on public.contact_messages (created_at desc);

alter table public.contact_messages enable row level security;

revoke all on table public.contact_messages from anon, authenticated;

grant insert on table public.contact_messages to service_role;

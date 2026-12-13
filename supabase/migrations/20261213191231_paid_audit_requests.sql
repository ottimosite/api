-- Durable, idempotent fulfillment state for the one-time audit pilot.
-- Customer-visible website data remains in the workspace tables; this row
-- records payment and machine/human delivery state without placing customer
-- details in Stripe metadata beyond opaque IDs.
-- target_url remains untrusted input; the VPS worker must enforce URL,
-- redirect and DNS/IP egress protections before opening it in Chromium.

create table public.paid_audit_requests (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  website_id uuid references public.websites(id) on delete set null,
  target_url text not null check (char_length(target_url) between 8 and 2048),
  max_pages smallint not null default 9 check (max_pages between 1 and 9),
  status text not null default 'checkout_pending'
    check (status in ('checkout_pending', 'paid', 'queued', 'running', 'human_review', 'delivered', 'failed', 'rejected')),
  stripe_checkout_session_id text unique,
  stripe_payment_intent_id text unique,
  stripe_event_id text,
  amount_total integer check (amount_total is null or amount_total > 0),
  currency text check (currency is null or currency = 'gbp'),
  worker_job_id text unique,
  result jsonb,
  failure_reason text,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index paid_audit_requests_workspace_created_idx
  on public.paid_audit_requests(workspace_id, created_at desc);
create index paid_audit_requests_status_created_idx
  on public.paid_audit_requests(status, created_at desc);
create trigger paid_audit_requests_set_updated_at
  before update on public.paid_audit_requests
  for each row execute function public.set_updated_at();

alter table public.paid_audit_requests enable row level security;
revoke all on table public.paid_audit_requests from anon, authenticated;
grant select, insert, update, delete on table public.paid_audit_requests to service_role;

-- Approval decisions are auditable and atomic with the paid-request state
-- transition. Only trusted server code can read or write this log.
create table public.admin_activity_log (
  id uuid primary key default gen_random_uuid(),
  actor_user_id uuid not null references auth.users(id) on delete restrict,
  action text not null,
  entity_type text not null,
  entity_id uuid not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index admin_activity_log_created_idx on public.admin_activity_log(created_at desc);
create index admin_activity_log_entity_idx on public.admin_activity_log(entity_type, entity_id, created_at desc);
alter table public.admin_activity_log enable row level security;
revoke all on table public.admin_activity_log from anon, authenticated;
grant select, insert on table public.admin_activity_log to service_role;

create or replace function public.decide_paid_audit_request(
  target_request_id uuid,
  decision text,
  actor_user_id uuid,
  reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  request_row public.paid_audit_requests%rowtype;
begin
  if not exists (
    select 1 from public.account_roles
    where user_id = actor_user_id and role = 'admin'
  ) then
    raise exception 'NOT_ADMIN' using errcode = '42501';
  end if;

  if decision not in ('approve', 'reject') then
    raise exception 'INVALID_DECISION' using errcode = '22023';
  end if;

  update public.paid_audit_requests
  set status = case when decision = 'approve' then 'queued' else 'rejected' end,
      failure_reason = case when decision = 'reject' then nullif(trim(reason), '') else null end
  where id = target_request_id and status = 'paid'
  returning * into request_row;

  if not found then
    raise exception 'REQUEST_NOT_AWAITING_APPROVAL' using errcode = 'P0001';
  end if;

  insert into public.admin_activity_log(actor_user_id, action, entity_type, entity_id, details)
  values (
    actor_user_id,
    case when decision = 'approve' then 'paid_audit_approved' else 'paid_audit_rejected' end,
    'paid_audit_request', target_request_id,
    jsonb_build_object('decision', decision)
  );

  return jsonb_build_object('id', request_row.id, 'status', request_row.status);
end;
$$;

revoke all on function public.decide_paid_audit_request(uuid, text, uuid, text) from public, anon, authenticated;
grant execute on function public.decide_paid_audit_request(uuid, text, uuid, text) to service_role;

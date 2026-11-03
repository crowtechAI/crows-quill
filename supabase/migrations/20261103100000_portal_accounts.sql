-- Returning-client accounts (email + password), kept entirely separate from Supabase Auth.
-- Why not Supabase Auth: existing storage and slots policies grant broad access to ANY
-- authenticated user (they were written when only the studio could sign in). Client
-- accounts here never become "authenticated" database users, so those policies, and
-- admin access, are untouched.
--
-- Both tables have row-level security ON and NO policies, and anon/authenticated have no
-- grants: only the portal-* edge functions (service role) can read or write them.
-- A client only ever sees data for the email they proved they own (setup link) and
-- signed in with; the edge functions filter every query by that email.

create sequence if not exists public.client_ref_seq start 1001;

create table if not exists public.client_accounts (
  id uuid primary key default gen_random_uuid(),
  client_ref text not null unique default ('CQ-' || nextval('public.client_ref_seq')::text),
  email text not null unique check (email = lower(trim(email))),
  password_hash text not null,
  failed_attempts integer not null default 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- One-time "set / reset your password" links and 30-day sign-in sessions.
-- Only a SHA-256 hash of each token is stored, so a database leak can't be replayed.
create table if not exists public.portal_tokens (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  token_hash text not null unique,
  kind text not null check (kind in ('setup', 'session')),
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_portal_tokens_email_kind
  on public.portal_tokens (email, kind, created_at desc);

alter table public.client_accounts enable row level security;
alter table public.portal_tokens enable row level security;
revoke all on public.client_accounts, public.portal_tokens from anon, authenticated;
revoke all on sequence public.client_ref_seq from anon, authenticated;
grant all on public.client_accounts, public.portal_tokens to service_role;
grant usage, select on sequence public.client_ref_seq to service_role;

-- Helps the email lookups the portal functions make.
create index if not exists idx_clients_email_lower on public.clients (lower(trim(email)));

notify pgrst, 'reload schema';

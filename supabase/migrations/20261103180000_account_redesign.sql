-- My Commissions redesign: client <-> studio messages, recurring characters, and the stage
-- shown on the client's progress tracker.
--
-- * commission_messages: one thread per commission. Clients post through the portal-messages
--   edge function (session checked there); the studio reads and replies from admin (RLS: studio
--   admins only). Each new message emails the other side through notify-studio.
-- * client_characters / character_refs / commission_characters: a client's recurring
--   characters, their reference images and the pieces they appear in. Managed by the client
--   through portal-characters and by the studio in admin. Seeded from existing briefs
--   ("Character details" names) and kept up to date when a booking is paid.
-- * commission_requests: "Your turn" items the studio switches on or off for a client in admin.
-- * commissions.work_stage: optional Sketch / Colour / Final stage set in admin; when empty the
--   tracker works the stage out from the status and the progress updates.

-- ---------- Messages ----------
create table if not exists public.commission_messages (
  id uuid primary key default gen_random_uuid(),
  commission_id uuid not null references public.commissions(id) on delete cascade,
  sender text not null check (sender in ('client', 'studio')),
  body text not null check (char_length(btrim(body)) between 1 and 5000),
  created_at timestamptz not null default now(),
  read_at timestamptz
);
create index if not exists commission_messages_commission_idx on public.commission_messages (commission_id, created_at);
create index if not exists commission_messages_unread_idx on public.commission_messages (sender) where read_at is null;

alter table public.commission_messages enable row level security;
drop policy if exists "studio full access commission_messages" on public.commission_messages;
create policy "studio full access commission_messages" on public.commission_messages
  for all using (is_studio_admin()) with check (is_studio_admin());
revoke all on public.commission_messages from anon;

create or replace function public.trg_notify_message()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.sender = 'client' then
    perform public.notify_studio('client_message', new.commission_id);
  else
    perform public.notify_studio('studio_message', new.commission_id);
  end if;
  return new;
end $$;

drop trigger if exists notify_message on public.commission_messages;
create trigger notify_message after insert on public.commission_messages
  for each row execute function public.trg_notify_message();

-- ---------- Stage shown on the client's tracker ----------
alter table public.commissions add column if not exists work_stage text;
do $$ begin
  alter table public.commissions add constraint commissions_work_stage_check
    check (work_stage is null or work_stage in ('sketch', 'colour', 'final'));
exception when duplicate_object then null; end $$;

-- ---------- Characters ----------
create table if not exists public.client_characters (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  description text check (description is null or char_length(description) <= 2000),
  source text not null default 'client' check (source in ('client', 'studio', 'brief')),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists client_characters_email_idx on public.client_characters (lower(email));
create unique index if not exists client_characters_name_uq on public.client_characters (lower(email), lower(btrim(name))) where archived_at is null;

create table if not exists public.character_refs (
  id uuid primary key default gen_random_uuid(),
  character_id uuid not null references public.client_characters(id) on delete cascade,
  file_path text not null,
  uploaded_by text not null default 'client' check (uploaded_by in ('client', 'studio')),
  created_at timestamptz not null default now()
);
create index if not exists character_refs_character_idx on public.character_refs (character_id);

create table if not exists public.commission_characters (
  commission_id uuid not null references public.commissions(id) on delete cascade,
  character_id uuid not null references public.client_characters(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (commission_id, character_id)
);
create index if not exists commission_characters_character_idx on public.commission_characters (character_id);

alter table public.client_characters enable row level security;
alter table public.character_refs enable row level security;
alter table public.commission_characters enable row level security;
drop policy if exists "studio full access client_characters" on public.client_characters;
create policy "studio full access client_characters" on public.client_characters
  for all using (is_studio_admin()) with check (is_studio_admin());
drop policy if exists "studio full access character_refs" on public.character_refs;
create policy "studio full access character_refs" on public.character_refs
  for all using (is_studio_admin()) with check (is_studio_admin());
drop policy if exists "studio full access commission_characters" on public.commission_characters;
create policy "studio full access commission_characters" on public.commission_characters
  for all using (is_studio_admin()) with check (is_studio_admin());
revoke all on public.client_characters, public.character_refs, public.commission_characters from anon;

-- Names from the "Character details" part of a brief: a line that starts with a capitalised
-- name followed by "is / has / wears ..." ("Seraphina is around twenty-three...") starts a
-- character; the lines after it, up to the next name or the next brief heading, describe it.
create or replace function public.brief_character_candidates(p_brief text)
returns table (name text, description text)
language plpgsql immutable set search_path = public as $$
declare
  v_line text;
  v_in boolean := false;
  v_name text;
  v_desc text := '';
  v_m text[];
  v_stop constant text := '^\s*(Pose, interaction & expression|Pose|Scene|Mood / lighting / colour|Other brief notes|NSFW level|Must include|Do not include|Intended use|Use details|Fixed deadline|Deadline reason|Artist may share finished artwork|Embargo / reveal date|Pet / familiar|Author / business name|Social / website|Series|Genre|Currently published|Expected release / reveal date|Book|Description|References?)\s*:';
begin
  if p_brief is null then return; end if;
  foreach v_line in array regexp_split_to_array(replace(p_brief, E'\r', ''), E'\n') loop
    if not v_in then
      if v_line ~* '^\s*character details?\s*:' then
        v_in := true;
        v_line := regexp_replace(v_line, '^\s*character details?\s*:\s*', '', 'i');
      else
        continue;
      end if;
    elsif v_line ~ v_stop then
      exit;
    end if;
    if btrim(v_line) = '' then continue; end if;
    v_m := regexp_match(v_line, '^\s*([A-Z][A-Za-z''’-]+(\s+[A-Z][A-Za-z''’.-]+){0,3})\s+(is|was|has|wears|stands|sits|looks|appears)\M');
    if v_m is not null and lower(v_m[1]) !~ '^(she|he|they|her|his|their|it|its|the|this|that|both|each|if|i|we|my|our|there|here)$' then
      if v_name is not null then
        name := v_name; description := left(btrim(v_desc), 1000); return next;
      end if;
      v_name := v_m[1];
      v_desc := btrim(v_line);
    elsif v_name is not null then
      v_desc := v_desc || ' ' || btrim(v_line);
    end if;
  end loop;
  if v_name is not null then
    name := v_name; description := left(btrim(v_desc), 1000); return next;
  end if;
end $$;

-- Link a paid commission to the client's characters: existing characters whose name appears in
-- the brief, plus new ones named in its "Character details". Safe to run more than once.
create or replace function public.link_commission_characters(p_commission_id uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_email text;
  v_brief text;
  v_cand record;
  v_char uuid;
  v_count integer := 0;
begin
  -- Studio admins (admin page) and the service role / triggers only.
  if auth.uid() is not null and not is_studio_admin() then
    raise exception 'Not allowed';
  end if;
  select lower(cl.email), co.brief into v_email, v_brief
    from commissions co join clients cl on cl.id = co.client_id
   where co.id = p_commission_id;
  if v_email is null or v_brief is null then return 0; end if;

  for v_cand in select * from brief_character_candidates(v_brief) loop
    select id into v_char from client_characters
     where lower(email) = v_email and lower(btrim(name)) = lower(btrim(v_cand.name)) and archived_at is null;
    if v_char is null then
      insert into client_characters (email, name, description, source)
      values (v_email, btrim(v_cand.name), nullif(v_cand.description, ''), 'brief')
      returning id into v_char;
    end if;
    insert into commission_characters (commission_id, character_id) values (p_commission_id, v_char)
      on conflict do nothing;
    v_char := null;
  end loop;

  insert into commission_characters (commission_id, character_id)
  select p_commission_id, ch.id from client_characters ch
   where lower(ch.email) = v_email and ch.archived_at is null
     and v_brief ~* ('\m' || regexp_replace(btrim(ch.name), '([.^$*+?()\[\]{}|\\-])', '\\\1', 'g') || '\M')
  on conflict do nothing;

  select count(*) into v_count from commission_characters where commission_id = p_commission_id;
  return v_count;
end $$;
revoke all on function public.link_commission_characters(uuid) from public, anon;
grant execute on function public.link_commission_characters(uuid) to authenticated, service_role;

create or replace function public.trg_link_characters()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.deposit_paid and not coalesce(old.deposit_paid, false) then
    begin
      perform public.link_commission_characters(new.id);
    exception when others then
      raise warning 'link_commission_characters failed: %', sqlerrm;
    end;
  end if;
  return new;
end $$;

drop trigger if exists link_characters_on_paid on public.commissions;
create trigger link_characters_on_paid after update of deposit_paid on public.commissions
  for each row execute function public.trg_link_characters();

-- Seed from the briefs of commissions that are already booked and paid.
do $$
declare r record;
begin
  for r in select id from commissions where deposit_paid and status in ('accepted', 'in_progress', 'delivered') loop
    perform public.link_commission_characters(r.id);
  end loop;
end $$;

-- ---------- "Your turn" items the studio sets or clears ----------
-- The client's "Your turn" box works most items out by itself (a payment link that is waiting,
-- refs not uploaded yet, a sketch posted, an unread message). A row here lets the studio override
-- one item per commission from admin: state 'open' shows it even when the automatic rule would
-- not, 'cleared' hides it. Kind 'custom' is a free-text request from the studio.
create table if not exists public.commission_requests (
  id uuid primary key default gen_random_uuid(),
  commission_id uuid not null references public.commissions(id) on delete cascade,
  kind text not null check (kind in ('sketch_review', 'refs_needed', 'balance_due', 'deposit_due', 'reply_needed', 'custom')),
  state text not null default 'open' check (state in ('open', 'cleared')),
  note text check (note is null or char_length(note) <= 1000),
  updated_by text not null default 'studio' check (updated_by in ('studio', 'client')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (commission_id, kind)
);
alter table public.commission_requests enable row level security;
drop policy if exists "studio full access commission_requests" on public.commission_requests;
create policy "studio full access commission_requests" on public.commission_requests
  for all using (is_studio_admin()) with check (is_studio_admin());
revoke all on public.commission_requests from anon;

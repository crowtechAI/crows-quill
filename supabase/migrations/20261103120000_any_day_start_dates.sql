-- Any-day start dates (replaces "one start date per month, first Monday only").
--
-- Before: the nightly job only created the first Monday of each month, every
-- other date had been closed, and each date could take one client. With one
-- date a month, the monthly cap of 4 really meant 1, and the public form often
-- showed a single date.
--
-- Now: every day from studio_settings.min_notice_days out (default 7) up to
-- studio_settings.booking_horizon_months ahead (default 6) is an open start date.
-- Unchanged: one client per date (the form greys out a taken date), the monthly
-- cap (monthly_capacity), the rush cap (monthly_rush_cap), the hold window,
-- pricing and create_commission_and_quote. A date the studio closes in the admin
-- calendar stays closed: the nightly job only adds dates that don't exist yet.

alter table public.studio_settings
  add column if not exists min_notice_days int not null default 7
    check (min_notice_days between 0 and 60),
  add column if not exists booking_horizon_months int not null default 6
    check (booking_horizon_months between 1 and 24);

create or replace function public.ensure_daily_slots(p_months integer default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
  v_months int;
  v_notice int;
begin
  select coalesce(p_months, st.booking_horizon_months), st.min_notice_days
    into v_months, v_notice
    from studio_settings st where st.id;
  with ins as (
    insert into slots (slot_date, label, capacity, booked_count, status)
    select d::date, 'Start date', 1, 0, 'open'
    from generate_series((current_date + v_notice)::timestamp,
                         (current_date + make_interval(months => v_months))::timestamp,
                         interval '1 day') d
    on conflict (slot_date) do nothing
    returning 1
  )
  select count(*) into n from ins;
  return n;
end;
$$;
revoke all on function public.ensure_daily_slots(integer) from public, anon, authenticated;

-- Same columns as before; the only change is that a date inside the minimum
-- notice period is no longer bookable.
create or replace function public.get_slot_availability(p_from date default null, p_to date default null)
 returns table(slot_id uuid, slot_date date, status text, monthly_capacity integer, committed integer,
               remaining integer, bookable boolean, rush_cap integer, rush_committed integer,
               rush_remaining integer, taken boolean)
 language sql stable security definer set search_path to 'public'
as $function$
  with cfg as (select st.monthly_capacity as cap, st.hold_hours as hh, st.monthly_rush_cap as rcap,
                      st.min_notice_days as notice
               from studio_settings st where st.id),
  used as (
    select date_trunc('month', s.slot_date::timestamp)::date as m,
           count(*)::int as n,
           (count(*) filter (where c.extras ? 'rush'))::int as r
    from commissions c
    join slots s on s.id = c.slot_id
    cross join cfg
    where commission_holds_capacity(c.status, c.deposit_paid, c.created_at, c.updated_at, cfg.hh)
    group by 1
  ),
  per_slot as (
    select c.slot_id, true as taken
    from commissions c
    cross join cfg
    where c.slot_id is not null
      and commission_holds_capacity(c.status, c.deposit_paid, c.created_at, c.updated_at, cfg.hh)
    group by c.slot_id
  )
  select s.id, s.slot_date, s.status, cfg.cap,
         coalesce(u.n, 0),
         greatest(cfg.cap - coalesce(u.n, 0), 0),
         (s.status = 'open' and cfg.cap - coalesce(u.n, 0) > 0 and s.slot_date >= current_date + cfg.notice),
         cfg.rcap,
         coalesce(u.r, 0),
         greatest(cfg.rcap - coalesce(u.r, 0), 0),
         coalesce(ps.taken, false)
  from slots s
  cross join cfg
  left join used u on u.m = date_trunc('month', s.slot_date::timestamp)::date
  left join per_slot ps on ps.slot_id = s.id
  where (p_from is null or s.slot_date >= p_from)
    and (p_to is null or s.slot_date <= p_to)
  order by s.slot_date
$function$;
grant execute on function public.get_slot_availability(date, date) to anon, authenticated;

-- Swap the nightly job.
do $cron$
begin
  if exists (select 1 from cron.job where jobname = 'ensure-monthly-slots') then
    perform cron.unschedule('ensure-monthly-slots');
  end if;
  if exists (select 1 from cron.job where jobname = 'ensure-weekly-slots') then
    perform cron.unschedule('ensure-weekly-slots');
  end if;
  if exists (select 1 from cron.job where jobname = 'ensure-daily-slots') then
    perform cron.unschedule('ensure-daily-slots');
  end if;
  perform cron.schedule('ensure-daily-slots', '0 3 * * *', 'select public.ensure_daily_slots()');
end
$cron$;

-- One-off: reopen the future dates the old one-start-a-month rule had closed
-- (only ones nobody has booked), then fill in every other day.
update public.slots s
   set status = 'open', label = 'Start date', capacity = 1, booked_count = 0
 where s.slot_date >= current_date
   and s.status = 'closed'
   and not exists (select 1 from public.commissions c where c.slot_id = s.id);

select public.ensure_daily_slots();

notify pgrst, 'reload schema';

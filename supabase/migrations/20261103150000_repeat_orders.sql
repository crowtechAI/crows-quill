-- Repeat orders: a signed-in returning client can re-order one of their previous
-- paid commissions at the same price, sign the agreement and pay in full straight
-- away (no studio review). The booking is confirmed by the Stripe webhook.
--
-- Normal bookings are unchanged. Additions only:
--   * commissions.repeat_of (the commission being repeated)
--   * status 'awaiting_payment': a repeat order between quote and payment. It holds
--     its date for 1 hour (normal quotes keep their 72-hour hold); unpaid ones are
--     removed by a cron job after 2 hours. Stripe Checkout sessions expire after 30.
--   * enquiry / contract-signed studio emails are skipped for repeat orders; one
--     'repeat_paid' email (studio + client) goes out when payment lands instead.

alter table public.commissions
  add column if not exists repeat_of uuid references public.commissions(id) on delete set null;

create index if not exists commissions_repeat_of_idx on public.commissions (repeat_of);

alter table public.commissions drop constraint if exists commissions_status_check;
alter table public.commissions add constraint commissions_status_check
  check (status in ('enquiry','quoted','accepted','awaiting_payment','in_progress','delivered','declined','cancelled'));

-- Same rules as before for every existing status; awaiting_payment holds for 1 hour.
create or replace function public.commission_holds_capacity(
  p_status text, p_deposit_paid boolean, p_created timestamptz, p_updated timestamptz, p_hold_hours integer)
returns boolean language sql stable set search_path = public as $$
  select p_status not in ('enquiry', 'declined', 'cancelled')
    and (coalesce(p_deposit_paid, false)
         or (p_status in ('quoted', 'accepted')
             and greatest(p_created, p_updated) > now() - make_interval(hours => p_hold_hours))
         or (p_status = 'awaiting_payment'
             and greatest(p_created, p_updated) > now() - interval '1 hour'))
$$;

create or replace function public.trg_notify_commission() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.repeat_of is null then
    perform public.notify_studio('enquiry', new.id);
  end if;
  return new;
end $$;

create or replace function public.trg_notify_contract() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from commissions c where c.id = new.commission_id and c.repeat_of is not null) then
    perform public.notify_studio('contract_signed', new.commission_id);
  end if;
  return new;
end $$;

-- Price of a repeat of p_source: what the client paid for it, minus any Rush fee
-- it had. Rush for the new piece is worked out the same way as normal bookings
-- (40% of the subtotal before percentage extras). Returns no row when the
-- commission does not qualify (must be the client's own, price confirmed and
-- deposit paid, in progress or delivered).
create or replace function public.repeat_order_price(p_source uuid, p_email text)
returns table(source_id uuid, commission_type text, type_label text, extras jsonb,
              book_title text, client_name text, price numeric, rush_amount numeric,
              rush_percent numeric, rush_label text)
language plpgsql stable security definer set search_path = public as $$
declare
  v record; v_rush_pct numeric; v_rush_label text; v_pct_sum numeric; v_prev_rush numeric;
  v_price numeric; v_sub numeric; v_item numeric;
begin
  select co.id, co.commission_type, ct.label as type_label, co.extras, co.total_price,
         cl.book_title, cl.name
    into v
    from commissions co
    join clients cl on cl.id = co.client_id
    left join commission_types ct on ct.id = co.commission_type
   where co.id = p_source
     and lower(cl.email) = lower(trim(p_email))
     and co.deposit_paid
     and co.status in ('in_progress', 'delivered')
     and coalesce(co.total_price, 0) > 0
     and co.commission_type is not null;
  if v.id is null then return; end if;

  select e.percentage, e.label into v_rush_pct, v_rush_label from extras e where e.id = 'rush';
  v_rush_pct := coalesce(v_rush_pct, 40);
  v_rush_label := coalesce(v_rush_label, 'Rush commission');

  -- percentage extras on the previous piece (merch licence, rush)
  select coalesce(sum(e.percentage), 0) into v_pct_sum
    from extras e
   where e.is_percentage and coalesce(v.extras, '[]'::jsonb) ? e.id;

  v_prev_rush := 0;
  if coalesce(v.extras, '[]'::jsonb) ? 'rush' then
    -- prefer the Rush line from the accepted quote; else work it out from today's rates
    select sum((li->>'amount')::numeric) into v_item
      from (select q.line_items from quotes q
             where q.commission_id = v.id
             order by (q.response = 'accepted') desc, q.sent_at desc nulls last limit 1) q,
           jsonb_array_elements(q.line_items) li
     where li->>'label' ilike 'rush%';
    if v_item is not null then
      v_prev_rush := v_item;
    else
      v_prev_rush := round((v.total_price / (1 + v_pct_sum / 100)) * v_rush_pct / 100);
    end if;
    v_pct_sum := v_pct_sum - v_rush_pct;
  end if;

  v_price := v.total_price - v_prev_rush;
  v_sub := v_price / (1 + greatest(v_pct_sum, 0) / 100);

  return query select v.id, v.commission_type, coalesce(v.type_label, v.commission_type),
    coalesce(v.extras, '[]'::jsonb) - 'rush', v.book_title, v.name,
    v_price, round(v_sub * v_rush_pct / 100), v_rush_pct, v_rush_label;
end $$;

-- Every repeatable commission for an email, with its repeat price.
create or replace function public.repeatable_commissions(p_email text)
returns table(source_id uuid, price numeric)
language sql stable security definer set search_path = public as $$
  select r.source_id, r.price
    from commissions co
    join clients cl on cl.id = co.client_id
    cross join lateral public.repeat_order_price(co.id, p_email) r
   where lower(cl.email) = lower(trim(p_email));
$$;

-- Why a slot cannot take this booking (null when it can). Same rules as the
-- booking calendar: open date, minimum notice, monthly cap, one client per date,
-- rush cap. p_exclude leaves the booking's own hold out of the counts.
create or replace function public.repeat_slot_problem(p_slot_id uuid, p_rush boolean, p_exclude uuid)
returns text language plpgsql stable security definer set search_path = public as $$
declare
  v_date date; v_status text; v_cap int; v_hold int; v_rcap int; v_notice int;
  v_used int; v_rush_used int; v_taken boolean;
begin
  select s.slot_date, s.status into v_date, v_status from slots s where s.id = p_slot_id;
  if v_date is null then return 'Please choose a start date.'; end if;
  select st.monthly_capacity, st.hold_hours, st.monthly_rush_cap, st.min_notice_days
    into v_cap, v_hold, v_rcap, v_notice from studio_settings st where st.id;

  if v_status <> 'open' or v_date < current_date + v_notice then
    return 'That start date is no longer available — please choose another.';
  end if;

  select count(*), count(*) filter (where c.extras ? 'rush'),
         coalesce(bool_or(c.slot_id = p_slot_id), false)
    into v_used, v_rush_used, v_taken
    from commissions c join slots s on s.id = c.slot_id
   where date_trunc('month', s.slot_date::timestamp) = date_trunc('month', v_date::timestamp)
     and c.id is distinct from p_exclude
     and commission_holds_capacity(c.status, c.deposit_paid, c.created_at, c.updated_at, v_hold);

  if v_used >= v_cap then return 'That month just filled up — please choose another date.'; end if;
  if v_taken then return 'That start date has just been taken — please choose another.'; end if;
  if p_rush and v_rush_used >= v_rcap then
    return 'The rush place for that month is already taken — please choose another month.';
  end if;
  return null;
end $$;

-- Step 1: create the repeat booking (status awaiting_payment) and its quote.
create or replace function public.create_repeat_order(
  p_email text, p_source uuid, p_slot_id uuid, p_book_title text, p_brief text, p_rush boolean)
returns table(commission_id uuid, quote_id uuid, total numeric, deposit numeric,
              is_estimate boolean, items jsonb)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  r record; v_date date; v_problem text; v_recent int; v_client_id uuid;
  v_commission_id uuid; v_quote_id uuid; v_total numeric; v_items jsonb; v_extras jsonb;
  v_label text;
begin
  select * into r from public.repeat_order_price(p_source, p_email);
  if r.source_id is null then
    raise exception 'That commission can''t be repeated automatically — please use the normal booking form.';
  end if;

  select count(*) into v_recent from clients cl
   where lower(cl.email) = lower(trim(p_email)) and cl.created_at > now() - interval '24 hours';
  if v_recent >= 5 then
    raise exception 'Too many bookings from this account today — please contact the studio directly.';
  end if;

  select s.slot_date into v_date from slots s where s.id = p_slot_id;
  if v_date is null then raise exception 'Please choose a start date.'; end if;
  perform pg_advisory_xact_lock(hashtext('slot-month:' || to_char(v_date, 'YYYY-MM')));
  v_problem := public.repeat_slot_problem(p_slot_id, coalesce(p_rush, false), null);
  if v_problem is not null then raise exception '%', v_problem; end if;

  v_label := r.type_label || coalesce((
      select ' + ' || string_agg(e.label, ' + ' order by e.sort_order)
        from extras e where r.extras ? e.id), '');
  v_items := jsonb_build_array(jsonb_build_object(
      'label', 'Repeat of your previous commission: ' || v_label, 'amount', r.price));
  v_total := r.price;
  v_extras := r.extras;
  if coalesce(p_rush, false) then
    v_items := v_items || jsonb_build_object('label',
      r.rush_label || ' (' || trim_scale(r.rush_percent)::text || '%)', 'amount', r.rush_amount);
    v_total := v_total + r.rush_amount;
    v_extras := v_extras || '["rush"]'::jsonb;
  end if;

  insert into clients (name, email, book_title)
    values (r.client_name, lower(trim(p_email)), coalesce(nullif(trim(p_book_title), ''), r.book_title))
    returning id into v_client_id;

  insert into commissions (client_id, slot_id, commission_type, extras, brief, status,
                           base_price, extras_total, total_price, is_estimate, deposit_amount, repeat_of)
    values (v_client_id, p_slot_id, r.commission_type, v_extras, p_brief, 'awaiting_payment',
            r.price, v_total - r.price, v_total, false, v_total, r.source_id)
    returning id into v_commission_id;

  insert into quotes (commission_id, line_items, total, response)
    values (v_commission_id, v_items, v_total, 'pending')
    returning id into v_quote_id;

  return query select v_commission_id, v_quote_id, v_total, v_total, false, v_items;
end $$;

-- Step 2: sign the agreement (same contract as normal bookings, payment wording
-- changed to paid in full) and re-check the date is still free.
create or replace function public.sign_repeat_order(p_quote_id uuid, p_email text, p_signer text)
returns table(commission_id uuid, total numeric)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  v_cid uuid; v_total numeric; v_slot uuid; v_rush boolean; v_date date; v_problem text;
  v_contract uuid;
begin
  select co.id, co.total_price, co.slot_id, co.extras ? 'rush', s.slot_date
    into v_cid, v_total, v_slot, v_rush, v_date
    from quotes q
    join commissions co on co.id = q.commission_id
    join clients cl on cl.id = co.client_id
    left join slots s on s.id = co.slot_id
   where q.id = p_quote_id and q.response = 'pending'
     and co.repeat_of is not null and co.status = 'awaiting_payment' and not co.deposit_paid
     and lower(cl.email) = lower(trim(p_email));
  if v_cid is null then raise exception 'This booking is no longer awaiting payment — please start again from your account.'; end if;

  perform pg_advisory_xact_lock(hashtext('slot-month:' || to_char(v_date, 'YYYY-MM')));
  v_problem := public.repeat_slot_problem(v_slot, v_rush, v_cid);
  if v_problem is not null then raise exception '%', v_problem; end if;

  v_contract := public.accept_quote_and_sign(p_quote_id, p_signer);

  update contracts set contract_text = replace(replace(contract_text,
      ' USD (50% booking payment of $' || v_total || ')',
      ' USD (repeat of a previous commission at the same price; paid in full at booking)'),
      'A 50% booking payment is due before work begins. The remaining 50% is due before the final high-resolution artwork is delivered. Payment plans may be agreed for larger commissions.',
      'The full price is paid at booking, before work begins. No further payment is due for the agreed brief.')
   where id = v_contract;

  update commissions set status = 'awaiting_payment', updated_at = now() where id = v_cid;
  return query select v_cid, v_total;
end $$;

-- Step 3 (Stripe webhook): payment received -> booking confirmed, paid in full.
create or replace function public.confirm_repeat_order(p_commission_id uuid, p_session_id text, p_amount_cents bigint)
returns text language plpgsql security definer set search_path = public as $$
declare v record;
begin
  select c.id, c.status, c.total_price, c.deposit_paid, c.balance_paid, c.repeat_of
    into v from commissions c where c.id = p_commission_id for update;
  if v.id is null then raise exception 'Repeat order % not found', p_commission_id; end if;
  if v.repeat_of is null then raise exception 'Commission % is not a repeat order', p_commission_id; end if;
  if v.deposit_paid and v.balance_paid then return 'already_paid'; end if;
  if p_amount_cents is distinct from round(v.total_price * 100)::bigint then
    raise exception 'Amount % does not match repeat order total %', p_amount_cents, v.total_price;
  end if;

  update commissions
     set status = 'in_progress', deposit_paid = true, balance_paid = true,
         deposit_amount = total_price, stripe_checkout_session_id = p_session_id, updated_at = now()
   where id = p_commission_id;

  perform public.notify_studio('repeat_paid', p_commission_id);
  return 'confirmed';
end $$;

-- Client backed out of Stripe Checkout: release the date straight away.
create or replace function public.cancel_repeat_checkout(p_commission_id uuid, p_email text)
returns boolean language plpgsql security definer set search_path = public as $$
declare v_client uuid;
begin
  delete from commissions co using clients cl
   where co.id = p_commission_id and cl.id = co.client_id
     and lower(cl.email) = lower(trim(p_email))
     and co.repeat_of is not null and co.status = 'awaiting_payment' and not co.deposit_paid
  returning co.client_id into v_client;
  if v_client is null then return false; end if;
  delete from clients cl where cl.id = v_client
    and not exists (select 1 from commissions c where c.client_id = cl.id);
  return true;
end $$;

-- Unpaid repeat checkouts are removed after 2 hours (the Stripe session has long expired).
create or replace function public.cleanup_stale_repeat_checkouts()
returns integer language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  with gone as (
    delete from commissions co
     where co.repeat_of is not null and co.status = 'awaiting_payment' and not co.deposit_paid
       and greatest(co.created_at, co.updated_at) < now() - interval '2 hours'
    returning co.client_id)
  delete from clients cl using gone
   where cl.id = gone.client_id
     and not exists (select 1 from commissions c where c.client_id = cl.id);
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- Server-only (edge functions with the service role key).
revoke all on function public.repeat_order_price(uuid, text) from public, anon, authenticated;
revoke all on function public.repeatable_commissions(text) from public, anon, authenticated;
revoke all on function public.repeat_slot_problem(uuid, boolean, uuid) from public, anon, authenticated;
revoke all on function public.create_repeat_order(text, uuid, uuid, text, text, boolean) from public, anon, authenticated;
revoke all on function public.sign_repeat_order(uuid, text, text) from public, anon, authenticated;
revoke all on function public.confirm_repeat_order(uuid, text, bigint) from public, anon, authenticated;
revoke all on function public.cancel_repeat_checkout(uuid, text) from public, anon, authenticated;
revoke all on function public.cleanup_stale_repeat_checkouts() from public, anon, authenticated;
grant execute on function public.repeat_order_price(uuid, text) to service_role;
grant execute on function public.repeatable_commissions(text) to service_role;
grant execute on function public.repeat_slot_problem(uuid, boolean, uuid) to service_role;
grant execute on function public.create_repeat_order(text, uuid, uuid, text, text, boolean) to service_role;
grant execute on function public.sign_repeat_order(uuid, text, text) to service_role;
grant execute on function public.confirm_repeat_order(uuid, text, bigint) to service_role;
grant execute on function public.cancel_repeat_checkout(uuid, text) to service_role;
grant execute on function public.cleanup_stale_repeat_checkouts() to service_role;

select cron.unschedule(jobid) from cron.job where jobname = 'cleanup-stale-repeat-checkouts';
select cron.schedule('cleanup-stale-repeat-checkouts', '*/15 * * * *',
  $$select public.cleanup_stale_repeat_checkouts()$$);

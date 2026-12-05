-- Repeat orders: 50% deposit to book, 50% balance before final delivery (same as new
-- customers). Previously a repeat was paid in full at booking: create_repeat_order stored
-- the full price as the deposit, portal-repeat charged the full total on Stripe, and
-- confirm_repeat_order marked deposit and balance paid together.
--
-- The split, as agreed 2026-12-05:
--   * deposit = 50% of the agreed project price, with the full Rush fee on top when Rush
--     applies (Rush is paid in full at booking, not split). Balance = the other 50% of the
--     project price, with no Rush in it. E.g. $200 repeat + $80 Rush: $180 deposit at
--     booking, $100 balance before delivery.
--   * the balance is collected through the existing balance route: send-payment-link charges
--     total_price - deposit_amount, and My Commissions shows the usual "Pay the remaining"
--     button once the piece is delivered.
--
-- Why the webhook's repeat branch stays (payment_kind "repeat") instead of switching to
-- the generic "deposit" branch: a repeat sits in status 'awaiting_payment' when the deposit
-- lands, and the accepted -> in_progress trigger only fires from 'accepted'. The generic
-- branch would mark the deposit paid but leave the commission stuck in 'awaiting_payment'.
-- confirm_repeat_order is the one place that moves a repeat to in_progress, so it now
-- verifies the DEPOSIT amount and marks only the deposit paid.
--
-- Only the three repeat functions change. repeat_order_price / repeatable_commissions
-- (20261103200000) are untouched.

-- Step 1: create the repeat booking. deposit_amount is now the deposit, not the full price.
create or replace function public.create_repeat_order(
  p_email text, p_source uuid, p_slot_id uuid, p_book_title text, p_brief text, p_rush boolean)
returns table(commission_id uuid, quote_id uuid, total numeric, deposit numeric,
              is_estimate boolean, items jsonb)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  r record; v_date date; v_problem text; v_recent int; v_client_id uuid;
  v_commission_id uuid; v_quote_id uuid; v_total numeric; v_items jsonb; v_extras jsonb;
  v_label text; v_deposit numeric;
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
  -- Deposit: 50% of the agreed project price, with the full Rush fee on top when Rush
  -- applies. The balance is the other 50% of the project price (total - deposit).
  v_deposit := round(r.price * 0.5);
  v_extras := r.extras;
  if coalesce(p_rush, false) then
    v_items := v_items || jsonb_build_object('label',
      r.rush_label || ' (' || trim_scale(r.rush_percent)::text || '%)', 'amount', r.rush_amount);
    v_total := v_total + r.rush_amount;
    v_deposit := v_deposit + r.rush_amount;
    v_extras := v_extras || '["rush"]'::jsonb;
  end if;

  insert into clients (name, email, book_title)
    values (r.client_name, lower(trim(p_email)), coalesce(nullif(trim(p_book_title), ''), r.book_title))
    returning id into v_client_id;

  insert into commissions (client_id, slot_id, commission_type, extras, brief, status,
                           base_price, extras_total, total_price, is_estimate, deposit_amount, repeat_of)
    values (v_client_id, p_slot_id, r.commission_type, v_extras, p_brief, 'awaiting_payment',
            r.price, v_total - r.price, v_total, false, v_deposit, r.source_id)
    returning id into v_commission_id;

  insert into quotes (commission_id, line_items, total, response)
    values (v_commission_id, v_items, v_total, 'pending')
    returning id into v_quote_id;

  return query select v_commission_id, v_quote_id, v_total, v_deposit, false, v_items;
end $$;

-- Step 2: sign the agreement (same contract as normal bookings) and re-check the date is
-- still free. The contract keeps the standard 50/50 wording, corrected where Rush makes the
-- deposit more than 50% of the total: the deposit is 50% of the project price plus the full
-- Rush fee, so the standard "50% booking payment of $X" line would understate it.
-- The return type gains the deposit column, so the old function is dropped first
-- (CREATE OR REPLACE cannot change a return type). Privileges are re-applied below.
drop function if exists public.sign_repeat_order(uuid, text, text);
create function public.sign_repeat_order(p_quote_id uuid, p_email text, p_signer text)
returns table(commission_id uuid, total numeric, deposit numeric)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  v_cid uuid; v_total numeric; v_deposit numeric; v_base numeric; v_slot uuid; v_rush boolean; v_date date; v_problem text;
  v_contract uuid;
begin
  select co.id, co.total_price, co.deposit_amount, co.base_price, co.slot_id, co.extras ? 'rush', s.slot_date
    into v_cid, v_total, v_deposit, v_base, v_slot, v_rush, v_date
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
      ' USD (50% booking payment of $' || v_deposit || ')',
      ' USD (repeat of a previous commission at the same price; deposit of $' || v_deposit || ' at booking' ||
        case when v_rush then ', including the $' || (v_total - v_base) || ' Rush fee in full' else '' end ||
        '; remaining $' || (v_total - v_deposit) || ' due before final delivery)'),
      'A 50% booking payment is due before work begins. The remaining 50% is due before the final high-resolution artwork is delivered. Payment plans may be agreed for larger commissions.',
      'A deposit of $' || v_deposit || ' is due at booking' ||
        case when v_rush then ', including the $' || (v_total - v_base) || ' Rush fee in full' else '' end ||
        '. The remaining $' || (v_total - v_deposit) || ' is due before the final high-resolution artwork is delivered. Payment plans may be agreed for larger commissions.')
   where id = v_contract;

  update commissions set status = 'awaiting_payment', updated_at = now() where id = v_cid;
  return query select v_cid, v_total, v_deposit;
end $$;

revoke all on function public.sign_repeat_order(uuid, text, text) from public, anon, authenticated;
grant execute on function public.sign_repeat_order(uuid, text, text) to service_role;

-- Step 3 (Stripe webhook): deposit received -> booking confirmed. Only the deposit is paid
-- at booking; the balance stays due before final delivery. The amount check now verifies
-- the deposit (not the full total), and balance_paid is left false so the usual balance
-- flow (send-payment-link, My Commissions "Pay the remaining") collects it later.
create or replace function public.confirm_repeat_order(p_commission_id uuid, p_session_id text, p_amount_cents bigint)
returns text language plpgsql security definer set search_path = public as $$
declare v record;
begin
  select c.id, c.status, c.total_price, c.deposit_amount, c.deposit_paid, c.balance_paid, c.repeat_of
    into v from commissions c where c.id = p_commission_id for update;
  if v.id is null then raise exception 'Repeat order % not found', p_commission_id; end if;
  if v.repeat_of is null then raise exception 'Commission % is not a repeat order', p_commission_id; end if;
  if v.deposit_paid then return 'already_paid'; end if;
  if p_amount_cents is distinct from round(v.deposit_amount * 100)::bigint then
    raise exception 'Amount % does not match repeat order deposit %', p_amount_cents, v.deposit_amount;
  end if;

  update commissions
     set status = 'in_progress', deposit_paid = true,
         stripe_checkout_session_id = p_session_id, updated_at = now()
   where id = p_commission_id;

  perform public.notify_studio('repeat_paid', p_commission_id);
  return 'confirmed';
end $$;

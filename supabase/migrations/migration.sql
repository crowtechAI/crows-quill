-- ============================================================================
-- Crow's Quill — referral scheme migration 001
-- Live project: lmirdgsprusjygneyhqa. Applied 2026-12-05.
-- Rollback: ~/workspace/crows-quill/referral/rollback/ (17 live function defs
-- captured 2026-12-05; restore create_commission_and_quote +
-- create_repeat_order from there, then drop the referral objects below).
--
-- Settled rules (Paul-approved, do not change):
-- * Referral code defaults to the client's ID (client_ref, CQ-<number>).
--   A client may set a custom referral_code on their account page; the
--   effective code is referral_code if set, else client_ref. Once a custom
--   code is set the old (client_ref) code stops working.
-- * Two-sided reward: a NEW author gets $10 off their FIRST commission when
--   booking with a valid code ($10 off the total; deposit/balance stay 50/50
--   of the reduced total). The referrer gets $20 credit toward a future
--   commission, earned ONLY when the new author's deposit is paid.
-- * Only the new author's first booking counts (counted by email — a new
--   clients row is inserted on every booking; there is no FK between
--   client_accounts and clients, they link by email only). No self-referral.
-- * CAP: referral credit applied to any one commission is capped at 50% of
--   that commission's project price (price BEFORE Rush; Rush is never
--   discounted), so a commission is never free. Unused credit stays.
-- * No credit expiry. Ledger balance is ALWAYS derived (sum of amounts).
-- * The $10 discount lives inside create_commission_and_quote, before the
--   deposit is computed. The $20 credit has no DB hook here — it is issued
--   by the trigger on commissions.deposit_paid (fires for both the generic
--   deposit path and the repeat path). The stripe-webhook is untouched.
-- * The live 50/50 repeat flow is preserved: repeat deposit stays 50% of
--   the (credit-reduced) project price + full Rush; confirm_repeat_order,
--   sign_repeat_order and repeat_order_price are NOT changed.
--
-- Units: prices/totals in functions are dollars (numeric); the
-- referral_credits ledger is in cents (integer). Conversions are explicit.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. client_accounts.referral_code (custom code; NULL = use client_ref)
-- ---------------------------------------------------------------------------
ALTER TABLE public.client_accounts
  ADD COLUMN IF NOT EXISTS referral_code text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'client_accounts_referral_code_format'
      AND conrelid = 'public.client_accounts'::regclass
  ) THEN
    ALTER TABLE public.client_accounts
      ADD CONSTRAINT client_accounts_referral_code_format
      CHECK (referral_code IS NULL OR (
        referral_code ~ '^[A-Za-z0-9-]{3,20}$'
        AND lower(referral_code) NOT IN
          ('admin', 'studio', 'crow', 'quill', 'crows-quill',
           'free', 'discount', 'support')
      ));
  END IF;
END $$;

-- Effective-code uniqueness (case-insensitive): no two accounts may share an
-- effective code, and a custom code may not collide with another account's
-- client_ref. Existing rows are NOT backfilled (NULL = use client_ref).
CREATE UNIQUE INDEX IF NOT EXISTS client_accounts_effective_referral_code_uidx
  ON public.client_accounts (lower(coalesce(referral_code, client_ref)));

-- Validation helper for portal-account: returns 'ok', or a reason code:
-- 'empty' | 'length' | 'characters' | 'reserved' | 'taken'.
-- The CHECK constraint + unique index above are the real enforcers; this is
-- so the account page can give a friendly message before attempting a save.
CREATE OR REPLACE FUNCTION public.referral_code_check(
  p_code text, p_account_id uuid DEFAULT NULL)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $func$
  SELECT CASE
    WHEN p_code IS NULL OR length(btrim(p_code)) = 0 THEN 'empty'
    WHEN length(p_code) < 3 OR length(p_code) > 20 THEN 'length'
    WHEN p_code !~ '^[A-Za-z0-9-]+$' THEN 'characters'
    WHEN lower(p_code) IN
      ('admin', 'studio', 'crow', 'quill', 'crows-quill',
       'free', 'discount', 'support') THEN 'reserved'
    WHEN EXISTS (
      SELECT 1 FROM public.client_accounts ca
      WHERE ca.id IS DISTINCT FROM p_account_id
        AND lower(coalesce(ca.referral_code, ca.client_ref)) = lower(p_code)
    ) THEN 'taken'
    ELSE 'ok'
  END;
$func$;

-- ---------------------------------------------------------------------------
-- 2. referrals — one row per referred first booking
--    pending at booking -> credited when the deposit is paid (by trigger).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.referrals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_client_account_id uuid NOT NULL
    REFERENCES public.client_accounts(id),
  referee_email text NOT NULL CHECK (referee_email = lower(referee_email)),
  code_used text NOT NULL,
  commission_id uuid NOT NULL UNIQUE REFERENCES public.commissions(id),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'credited', 'void')),
  referee_discount_cents integer NOT NULL DEFAULT 1000,
  referrer_credit_cents integer NOT NULL DEFAULT 2000,
  deposit_paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referrals_referee_email_idx
  ON public.referrals (lower(referee_email));
CREATE INDEX IF NOT EXISTS referrals_commission_id_idx
  ON public.referrals (commission_id);
ALTER TABLE public.referrals ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- 3. referral_credits — append-only ledger. Balance is ALWAYS derived:
--    sum(amount_cents) for the account. Never store a mutable balance.
--    +2000 earned / negative redeemed. No expiry.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.referral_credits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_account_id uuid NOT NULL REFERENCES public.client_accounts(id),
  amount_cents integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('earned', 'redeemed', 'void', 'adjustment')),
  commission_id uuid REFERENCES public.commissions(id),
  referral_id uuid REFERENCES public.referrals(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referral_credits_account_idx
  ON public.referral_credits (client_account_id);
CREATE INDEX IF NOT EXISTS referral_credits_commission_idx
  ON public.referral_credits (commission_id);
ALTER TABLE public.referral_credits ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.referral_credit_balance(p_account_id uuid)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $func$
  SELECT coalesce(sum(amount_cents), 0)::integer
  FROM public.referral_credits
  WHERE client_account_id = p_account_id;
$func$;

-- ---------------------------------------------------------------------------
-- 4. create_commission_and_quote — referral $10 + credit redemption.
--    New OPTIONAL trailing params (existing callers unaffected):
--      p_referral_code text DEFAULT NULL
--      p_redeem_credit boolean DEFAULT false
--    NOTE: adding params changes the function identity, so the old 8-arg
--    function is DROPPED first — CREATE OR REPLACE alone would leave the
--    old function in place as a second overload.
--    Order of reductions: v_total = v_sub + v_pct_sum (Rush computed on the
--    UNDISCOUNTED v_sub), then -$10, then -credit, then
--    v_deposit = round(v_total * 0.5). Validation is server-side here
--    because the public form calls this function directly.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.create_commission_and_quote(
  uuid, text, text, text, text, text, text[], text);

CREATE OR REPLACE FUNCTION public.create_commission_and_quote(p_slot_id uuid, p_author_name text, p_author_email text, p_book_title text, p_commission_type_id text, p_brief text, p_extra_ids text[], p_hp text DEFAULT ''::text, p_referral_code text DEFAULT NULL, p_redeem_credit boolean DEFAULT false)
 RETURNS TABLE(commission_id uuid, quote_id uuid, total numeric, deposit numeric, is_estimate boolean, items jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
declare
  v_client_id uuid; v_commission_id uuid; v_quote_id uuid;
  v_base numeric; v_is_estimate boolean; v_type_label text;
  v_fixed numeric := 0; v_pct_sum numeric := 0; v_pct_amt numeric;
  v_sub numeric; v_total numeric; v_deposit numeric;
  v_items jsonb := '[]'::jsonb; v_extra record; v_any_from boolean := false;
  v_slot_date date; v_slot_status text; v_cap int; v_hold int; v_used int;
  v_recent int; v_dupe int; v_rush_cap int; v_rush_used int;
  -- Referral state
  v_referrer_id uuid; v_referrer_email text; v_prior_commissions int := 0;
  v_referral_discount numeric := 0;
  v_booker_account_id uuid; v_credit_balance_cents int := 0;
  v_credit_cap_cents int := 0; v_credit_used_cents int := 0;
begin
  if p_hp is not null and length(trim(p_hp)) > 0 then
    return query select gen_random_uuid(), gen_random_uuid(), 0::numeric, 0::numeric, false, '[]'::jsonb;
    return;
  end if;

  if p_author_email is null or position('@' in p_author_email) = 0 then
    raise exception 'A valid email address is required';
  end if;

  select count(*) into v_recent from clients cl
    where cl.email = p_author_email and cl.created_at > now() - interval '24 hours';
  if v_recent >= 5 then
    raise exception 'Too many enquiries from this email today — please contact the studio directly.';
  end if;

  -- Referral code (new authors, first commission only). Looked up by the
  -- referrer's EFFECTIVE code: referral_code if set, else client_ref,
  -- case-insensitive. An empty code means "no referral".
  if p_referral_code is not null and length(trim(p_referral_code)) > 0 then
    select ca.id, ca.email into v_referrer_id, v_referrer_email
      from client_accounts ca
      where lower(coalesce(ca.referral_code, ca.client_ref)) = lower(trim(p_referral_code));
    if v_referrer_id is null then
      raise exception 'That referral code doesn''t match an account — you can leave it blank and book without it';
    end if;
    if lower(v_referrer_email) = lower(trim(p_author_email)) then
      raise exception 'You can''t refer yourself';
    end if;
    select count(*) into v_prior_commissions
      from commissions c join clients cl on cl.id = c.client_id
      where lower(cl.email) = lower(trim(p_author_email));
    if v_prior_commissions > 0 then
      raise exception 'Referral codes are for your first commission only';
    end if;
    v_referral_discount := 10;
  end if;

  select ct.base_price, ct.is_estimate, ct.label into v_base, v_is_estimate, v_type_label
    from commission_types ct where ct.id = p_commission_type_id;
  if v_base is null then raise exception 'Unknown commission type'; end if;

  select count(*) - count(distinct e.option_group) into v_dupe
    from extras e where e.id = any(coalesce(p_extra_ids, '{}')) and e.option_group is not null;
  if v_dupe > 0 then
    raise exception 'Please choose only one option from each exclusive group (e.g. NSFW for 1 or 2 characters).';
  end if;

  if p_slot_id is not null then
    select s.slot_date, s.status into v_slot_date, v_slot_status from slots s where s.id = p_slot_id;
    if v_slot_date is null then raise exception 'Slot not found'; end if;
    perform pg_advisory_xact_lock(hashtext('slot-month:' || to_char(v_slot_date, 'YYYY-MM')));
    select st.monthly_capacity, st.hold_hours, st.monthly_rush_cap into v_cap, v_hold, v_rush_cap from studio_settings st where st.id;
    select count(*), count(*) filter (where c.extras ? 'rush') into v_used, v_rush_used
      from commissions c join slots s on s.id = c.slot_id
      where date_trunc('month', s.slot_date::timestamp) = date_trunc('month', v_slot_date::timestamp)
        and commission_holds_capacity(c.status, c.deposit_paid, c.created_at, c.updated_at, v_hold);
    if v_slot_status <> 'open' or v_used >= v_cap then
      raise exception 'That month just filled up — please choose another date.';
    end if;
    if 'rush' = any(coalesce(p_extra_ids, '{}')) and v_rush_used >= v_rush_cap then
      raise exception 'The rush place for that month is already taken — please choose another month or remove the rush option.';
    end if;
  end if;

  v_items := v_items || jsonb_build_object('label', v_type_label, 'amount', v_base);

  for v_extra in select e.* from extras e
      where e.id = any(coalesce(p_extra_ids, '{}')) and not e.is_percentage order by e.sort_order loop
    v_fixed := v_fixed + v_extra.price;
    if v_extra.is_from then v_any_from := true; end if;
    v_items := v_items || jsonb_build_object('label', v_extra.label, 'amount', v_extra.price);
  end loop;

  v_sub := v_base + v_fixed;

  for v_extra in select e.* from extras e
      where e.id = any(coalesce(p_extra_ids, '{}')) and e.is_percentage order by e.sort_order loop
    v_pct_amt := round(v_sub * v_extra.percentage / 100);
    v_pct_sum := v_pct_sum + v_pct_amt;
    if v_extra.is_from then v_any_from := true; end if;
    v_items := v_items || jsonb_build_object('label',
      v_extra.label || ' (' || trim_scale(v_extra.percentage)::text || '%)', 'amount', v_pct_amt);
  end loop;

  v_total := v_sub + v_pct_sum;

  -- Referral $10 off: applied AFTER percentage extras are added, so Rush
  -- stays at its full rate on the undiscounted project price. The deposit
  -- (50% of the reduced total) halves with it.
  if v_referral_discount > 0 then
    v_items := v_items || jsonb_build_object('label', 'Referral discount - $10 off your first commission', 'amount', -10);
    v_total := v_total - v_referral_discount;
  end if;

  -- Redeem referral credit (returning client with an account). Cap is 50%
  -- of the project price BEFORE percentage extras (v_sub); Rush is never
  -- discounted. No account row or no balance = redeem nothing, no error.
  if coalesce(p_redeem_credit, false) then
    select ca.id into v_booker_account_id
      from client_accounts ca where lower(ca.email) = lower(trim(p_author_email))
      order by ca.created_at limit 1;
    if v_booker_account_id is not null then
      v_credit_balance_cents := public.referral_credit_balance(v_booker_account_id);
      v_credit_cap_cents := round(v_sub * 0.5 * 100)::int;
      v_credit_used_cents := least(v_credit_balance_cents, v_credit_cap_cents, round(v_total * 100)::int);
      v_credit_used_cents := greatest(v_credit_used_cents, 0);
      if v_credit_used_cents > 0 then
        v_items := v_items || jsonb_build_object('label', 'Referral credit redeemed', 'amount', -(v_credit_used_cents / 100.0));
        v_total := v_total - (v_credit_used_cents / 100.0);
      end if;
    end if;
  end if;

  v_deposit := round(v_total * 0.5);
  v_is_estimate := v_is_estimate or v_any_from;

  insert into clients (name, email, book_title)
    values (p_author_name, p_author_email, p_book_title)
    returning id into v_client_id;

  insert into commissions (client_id, slot_id, commission_type, extras, brief, status,
                           base_price, extras_total, total_price, is_estimate, deposit_amount)
    values (v_client_id, p_slot_id, p_commission_type_id, to_jsonb(coalesce(p_extra_ids, '{}')), p_brief, 'quoted',
            v_base, v_total - v_base, v_total, v_is_estimate, v_deposit)
    returning id into v_commission_id;

  insert into quotes (commission_id, line_items, total, response)
    values (v_commission_id, v_items, v_total, 'pending')
    returning id into v_quote_id;

  -- Record the referral as pending; the deposit-paid trigger credits the
  -- referrer's $20 when (and only when) this commission's deposit is paid.
  if v_referrer_id is not null then
    insert into referrals (referrer_client_account_id, referee_email, code_used,
                           commission_id, status, referee_discount_cents, referrer_credit_cents)
      values (v_referrer_id, lower(trim(p_author_email)), lower(trim(p_referral_code)),
              v_commission_id, 'pending', 1000, 2000);
  end if;

  if v_credit_used_cents > 0 then
    insert into referral_credits (client_account_id, amount_cents, kind, commission_id)
      values (v_booker_account_id, -v_credit_used_cents, 'redeemed', v_commission_id);
  end if;

  return query select v_commission_id, v_quote_id, v_total, v_deposit, v_is_estimate, v_items;
end;
$function$;

-- ---------------------------------------------------------------------------
-- 5. create_repeat_order — credit redemption for repeats.
--    New OPTIONAL trailing param: p_redeem_credit boolean DEFAULT false.
--    NO referral-code param (repeats are existing clients; no $10).
--    Cap is 50% of the repeat project price (r.price, before Rush).
--    Deposit stays 50% of the (credit-reduced) project price + full Rush.
--    Same DROP-first note as above: the signature changes (6 -> 7 args).
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.create_repeat_order(
  text, uuid, uuid, text, text, boolean);

CREATE OR REPLACE FUNCTION public.create_repeat_order(p_email text, p_source uuid, p_slot_id uuid, p_book_title text, p_brief text, p_rush boolean, p_redeem_credit boolean DEFAULT false)
 RETURNS TABLE(commission_id uuid, quote_id uuid, total numeric, deposit numeric, is_estimate boolean, items jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
declare
  r record; v_date date; v_problem text; v_recent int; v_client_id uuid;
  v_commission_id uuid; v_quote_id uuid; v_total numeric; v_items jsonb; v_extras jsonb;
  v_label text; v_deposit numeric;
  -- Referral credit redemption
  v_booker_account_id uuid; v_credit_balance_cents int := 0;
  v_credit_cap_cents int := 0; v_credit_used_cents int := 0;
  v_price_after_credit numeric;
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

  -- Redeem referral credit: capped at 50% of the repeat project price.
  -- Rush is never discounted. No account row or no balance = redeem nothing.
  v_price_after_credit := r.price;
  if coalesce(p_redeem_credit, false) then
    select ca.id into v_booker_account_id
      from client_accounts ca where lower(ca.email) = lower(trim(p_email))
      order by ca.created_at limit 1;
    if v_booker_account_id is not null then
      v_credit_balance_cents := public.referral_credit_balance(v_booker_account_id);
      v_credit_cap_cents := round(r.price * 0.5 * 100)::int;
      v_credit_used_cents := least(v_credit_balance_cents, v_credit_cap_cents);
      v_credit_used_cents := greatest(v_credit_used_cents, 0);
      v_price_after_credit := r.price - (v_credit_used_cents / 100.0);
    end if;
  end if;

  v_label := r.type_label || coalesce((
      select ' + ' || string_agg(e.label, ' + ' order by e.sort_order)
        from extras e where r.extras ? e.id), '');
  v_items := jsonb_build_array(jsonb_build_object(
      'label', 'Repeat of your previous commission: ' || v_label, 'amount', r.price));
  if v_credit_used_cents > 0 then
    v_items := v_items || jsonb_build_object('label', 'Referral credit redeemed', 'amount', -(v_credit_used_cents / 100.0));
  end if;
  v_total := v_price_after_credit;
  -- Deposit: 50% of the (credit-reduced) project price, with the full Rush
  -- fee on top when Rush applies. The balance is the other 50% of the
  -- project price (total - deposit).
  v_deposit := round(v_price_after_credit * 0.5);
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

  if v_credit_used_cents > 0 then
    insert into referral_credits (client_account_id, amount_cents, kind, commission_id)
      values (v_booker_account_id, -v_credit_used_cents, 'redeemed', v_commission_id);
  end if;

  return query select v_commission_id, v_quote_id, v_total, v_deposit, false, v_items;
end $function$;

-- ---------------------------------------------------------------------------
-- 6. $20 referrer credit — issued by trigger when a deposit is paid.
--    Fires whenever commissions.deposit_paid flips false -> true, for both
--    the generic deposit path and the repeat path. Idempotent: only acts
--    while the referral row is still 'pending', and the ledger insert only
--    runs if that status flip actually happened — a second flip or re-run
--    cannot double-credit. The stripe-webhook is NOT touched.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.issue_referral_credit_on_deposit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $func$
DECLARE
  v_ref public.referrals%ROWTYPE;
BEGIN
  IF NEW.deposit_paid IS TRUE AND NOT coalesce(OLD.deposit_paid, false) THEN
    SELECT * INTO v_ref FROM public.referrals
      WHERE commission_id = NEW.id AND status = 'pending'
      ORDER BY created_at LIMIT 1;
    IF FOUND THEN
      UPDATE public.referrals
        SET status = 'credited', deposit_paid_at = now(), updated_at = now()
        WHERE id = v_ref.id AND status = 'pending';
      IF FOUND THEN
        INSERT INTO public.referral_credits
          (client_account_id, amount_cents, kind, commission_id, referral_id)
          VALUES (v_ref.referrer_client_account_id, v_ref.referrer_credit_cents,
                  'earned', NEW.id, v_ref.id);
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$func$;

DROP TRIGGER IF EXISTS trg_issue_referral_credit_on_deposit ON public.commissions;
CREATE TRIGGER trg_issue_referral_credit_on_deposit
  AFTER UPDATE OF deposit_paid ON public.commissions
  FOR EACH ROW EXECUTE FUNCTION public.issue_referral_credit_on_deposit();

COMMIT;

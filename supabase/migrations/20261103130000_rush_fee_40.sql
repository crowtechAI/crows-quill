-- Rush commission is a flat 40% of the original quote (was percentage 30, shown as "+25–40%").
-- Only the extras row changes: quotes and commissions already issued keep their stored line items and totals.
update public.extras
   set percentage = 40, is_from = false, display_price = '+40%'
 where id = 'rush';

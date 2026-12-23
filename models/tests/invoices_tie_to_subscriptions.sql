-- An invoice for a new subscription or a renewal should be for the terms in force on the day it was issued:
-- seats times price after discount, for the whole billing interval. Returns the invoices that are not.
-- The terms are read by the day each event took effect, which is what the billing system invoiced from.
with terms as (
  select
    i.invoice_id,
    i.amount,
    e.seats,
    e.unit_price,
    case when e.discount_ends is null or i.invoice_date < e.discount_ends then e.discount_pct else 0 end as discount_pct
  from staging.stg_invoices as i
  join staging.stg_subscription_events as e
    on e.subscription_id = i.subscription_id
   and e.effective_date <= i.invoice_date
  where i.invoice_reason in ('New subscription', 'Renewal')
  qualify row_number() over (partition by i.invoice_id order by e.effective_at desc, e.event_id desc) = 1
)
select
  invoice_id,
  amount,
  round(seats * unit_price * (100 - discount_pct) / 100, 2) as expected
from terms
where abs(amount - round(seats * unit_price * (100 - discount_pct) / 100, 2)) > 0.005
order by invoice_id

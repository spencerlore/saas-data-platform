-- model: staging.stg_subscription_events
-- description: Every subscription event with the day it counts from. An event typed in more than three days after its month counts from the day it was typed in.
-- grain: one row per subscription event
-- depends: src.billing__subscription_events
with dated as (
  select
    *,
    cast(effective_at as date) as effective_date,
    cast(created_at as date) as recorded_date
  from src.billing__subscription_events
)
select
  event_id,
  subscription_id,
  customer_id,
  event_type,
  effective_at,
  effective_date,
  recorded_date,
  -- Closed months are never restated: a late entry lands on the day it was recorded.
  case
    when recorded_date > last_day(effective_date) + 3 then recorded_date
    else effective_date
  end as booked_date,
  plan_code,
  billing_interval,
  case billing_interval when 'year' then 'Billed yearly' else 'Billed monthly' end as billing_term,
  seats,
  unit_amount as unit_price,
  coalesce(discount_pct, 0) as discount_pct,
  discount_ends_at as discount_ends,
  -- Trials, expired trials and cancelled subscriptions bring in nothing. Notice of a cancellation changes nothing.
  event_type not in ('trial_started', 'trial_expired', 'cancelled') as is_paying,
  case cancel_reason
    when 'too_expensive' then 'Too expensive'
    when 'missing_feature' then 'Missing a feature'
    when 'switched_tool' then 'Switched tool'
    when 'site_closed' then 'Site closed'
    when 'payment_failed' then 'Payment failed'
    when 'not_renewed' then 'Not renewed'
  end as cancel_reason
from dated

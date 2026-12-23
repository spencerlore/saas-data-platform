-- model: core.subscription_state
-- description: Each subscription as a run of stretches with unchanged terms: plan, seats, price, discount and what it brings in a month.
-- grain: one row per subscription per stretch of unchanged terms
-- depends: staging.stg_subscription_events
with ordered as (
  select
    *,
    row_number() over (partition by subscription_id order by booked_date, effective_at, event_id) as step
  from staging.stg_subscription_events
),
stretches as (
  -- The terms on an event hold until the next event on the same subscription.
  select
    subscription_id,
    customer_id,
    booked_date as valid_from,
    lead(booked_date, 1, date '9999-12-31') over (partition by subscription_id order by step) as valid_to,
    plan_code,
    billing_interval,
    billing_term,
    seats,
    unit_price,
    discount_pct,
    coalesce(discount_ends, date '9999-12-31') as discount_ends,
    is_paying,
    event_type,
    cancel_reason
  from ordered
),
pieces as (
  -- A discount stops on its end date, which can fall inside a stretch. The stretch is cut in two there:
  -- the part with the discount, then the part without.
  select
    subscription_id, customer_id, valid_from, least(valid_to, discount_ends) as valid_to,
    plan_code, billing_interval, billing_term, seats, unit_price, discount_pct, is_paying, event_type, cancel_reason
  from stretches
  where discount_pct > 0
    and discount_ends > valid_from
  union all
  select
    subscription_id, customer_id, greatest(valid_from, discount_ends) as valid_from, valid_to,
    plan_code, billing_interval, billing_term, seats, unit_price, 0 as discount_pct, is_paying, event_type, cancel_reason
  from stretches
  where discount_pct > 0
    and discount_ends < valid_to
  union all
  select
    subscription_id, customer_id, valid_from, valid_to,
    plan_code, billing_interval, billing_term, seats, unit_price, discount_pct, is_paying, event_type, cancel_reason
  from stretches
  where discount_pct = 0
)
select
  subscription_id,
  customer_id,
  valid_from,
  valid_to,
  plan_code as plan_key,
  billing_term,
  seats,
  unit_price,
  discount_pct,
  -- Seats times price after discount, a yearly price spread over twelve months, before tax.
  case
    when is_paying then cast(round(
      seats * unit_price * (100 - discount_pct) / 100 / (case billing_interval when 'year' then 12 else 1 end), 2
    ) as decimal(18,2))
    else cast(0 as decimal(18,2))
  end as mrr,
  case event_type
    when 'trial_started' then 'Trial'
    when 'trial_expired' then 'Trial ended'
    when 'cancelled' then 'Cancelled'
    else 'Paying'
  end as status,
  case when event_type = 'cancelled' then coalesce(cancel_reason, 'No reason given') end as cancel_reason
from pieces
where valid_from < valid_to

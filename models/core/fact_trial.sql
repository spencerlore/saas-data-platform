-- model: core.fact_trial
-- description: Every finished trial: whether it paid within 30 days of ending, and whether it closed five work orders in its first 14 days.
-- grain: one row per finished trial
-- depends: staging.stg_subscription_events, staging.stg_billing_customers, staging.stg_usage_daily, core.xref_customer, core.refunded_sale, core.as_of
with trials as (
  select
    subscription_id,
    customer_id,
    min(effective_date) filter (where event_type = 'trial_started') as trial_start_date,
    min(effective_date) filter (where event_type = 'trial_expired') as expired_on,
    min(effective_date) filter (where event_type = 'subscription_started') as paid_on
  from staging.stg_subscription_events
  group by subscription_id, customer_id
),
finished as (
  -- A trial ends when it is paid for or when it runs out, whichever comes first.
  select
    t.subscription_id,
    t.customer_id,
    t.trial_start_date,
    least(t.expired_on, t.paid_on) as trial_end_date,
    -- A sale refunded in full within 14 days was never a sale.
    case when r.customer_id is null then t.paid_on end as paid_on
  from trials as t
  left join core.refunded_sale as r
    on r.customer_id = t.customer_id
  where t.trial_start_date is not null
    and least(t.expired_on, t.paid_on) is not null
),
work_done as (
  select
    f.subscription_id,
    sum(u.work_orders_closed) as closed_in_14_days
  from finished as f
  join staging.stg_billing_customers as b
    on b.customer_id = f.customer_id
  join staging.stg_usage_daily as u
    on u.workspace_id = b.workspace_id
   and u.usage_date between f.trial_start_date and f.trial_start_date + 13
  group by f.subscription_id
)
select
  f.subscription_id,
  f.trial_start_date,
  f.trial_end_date,
  coalesce(f.paid_on <= f.trial_end_date + 30, false) as converted_30d,
  -- Thirty days have passed since the trial ended, so whether it converted is settled.
  f.trial_end_date + 30 <= a.as_of as window_closed,
  coalesce(w.closed_in_14_days >= 5, false) as activated,
  -- The usage export starts on 1 September 2025 and a few customers have no workspace on file.
  b.workspace_id is not null
    and f.trial_start_date >= (select min(usage_date) from staging.stg_usage_daily) as activation_known,
  x.customer_key
from finished as f
cross join core.as_of as a
join staging.stg_billing_customers as b
  on b.customer_id = f.customer_id
 and not b.is_test
join core.xref_customer as x
  on x.source = 'billing'
 and x.source_id = f.customer_id
left join work_done as w
  on w.subscription_id = f.subscription_id

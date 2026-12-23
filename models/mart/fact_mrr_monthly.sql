-- model: mart.fact_mrr_monthly
-- description: What each paying company brought in at the end of every month since it first paid, with what changed from the month before and where it stood a year earlier.
-- grain: one row per company per month, from its first paid month on, kept at zero after it cancels
-- depends: core.subscription_state, core.xref_customer, core.dim_customer, core.dim_plan, core.refunded_sale, core.as_of
with months as (
  -- Every month from the first subscription to the one we are in. The open month ends today.
  select
    cast(t.month_start as date) as month_start,
    least(last_day(cast(t.month_start as date)), a.as_of) as month_end,
    last_day(cast(t.month_start as date)) < a.as_of as is_closed_month
  from generate_series(
    (select date_trunc('month', min(valid_from)) from core.subscription_state),
    (select date_trunc('month', as_of) from core.as_of),
    interval 1 month
  ) as t(month_start)
  cross join core.as_of as a
),
standing as (
  -- The terms each subscription was on at each month end. Terms carry forward until an event changes them.
  select
    m.month_start,
    m.month_end,
    m.is_closed_month,
    x.customer_key,
    s.subscription_id,
    s.plan_key,
    s.billing_term,
    s.seats,
    s.mrr,
    s.valid_from,
    s.cancel_reason
  from months as m
  join core.subscription_state as s
    on s.valid_from <= m.month_end
   and m.month_end < s.valid_to
  join core.xref_customer as x
    on x.source = 'billing'
   and x.source_id = s.customer_id
  join core.dim_customer as c
    on c.customer_key = x.customer_key
   and not c.is_test
  where s.customer_id not in (select customer_id from core.refunded_sale)
),
totals as (
  -- A company with two subscriptions is one customer: its subscriptions are added together.
  select
    month_start,
    month_end,
    is_closed_month,
    customer_key,
    sum(mrr) as mrr,
    sum(case when mrr > 0 then seats else 0 end) as seats,
    arg_max(cancel_reason, valid_from) as cancel_reason
  from standing
  group by month_start, month_end, is_closed_month, customer_key
),
main_subscription as (
  -- The plan and billing term shown for a company are those of its biggest paying subscription.
  select
    month_start,
    customer_key,
    plan_key,
    billing_term
  from standing
  where mrr > 0
  qualify row_number() over (partition by month_start, customer_key order by mrr desc, subscription_id) = 1
),
first_month as (
  select
    customer_key,
    min(month_start) as first_month
  from totals
  where mrr > 0
  group by customer_key
),
carried as (
  -- From the first paid month on. After a cancellation the last paid plan and term stay on the row.
  select
    t.month_start,
    t.month_end,
    t.is_closed_month,
    t.customer_key,
    f.first_month,
    t.mrr,
    t.seats,
    t.cancel_reason,
    last_value(p.plan_key ignore nulls) over history as plan_key,
    last_value(p.billing_term ignore nulls) over history as billing_term
  from totals as t
  join first_month as f
    on f.customer_key = t.customer_key
   and t.month_start >= f.first_month
  left join main_subscription as p
    on p.month_start = t.month_start
   and p.customer_key = t.customer_key
  window history as (partition by t.customer_key order by t.month_start rows between unbounded preceding and current row)
),
compared as (
  select
    *,
    lag(mrr, 1, 0) over by_month as opening_mrr,
    lag(seats) over by_month as seats_before,
    lag(plan_key) over by_month as plan_before,
    lag(mrr, 12, 0) over by_month as mrr_12m_ago,
    lag(plan_key, 12) over by_month as plan_12m_ago
  from carried
  window by_month as (partition by customer_key order by month_start)
),
moved as (
  -- One movement per company per closed month, from the net change. The open month has none yet.
  select
    *,
    case
      when not is_closed_month or mrr = opening_mrr then null
      when opening_mrr = 0 and month_start = first_month then 'New customer'
      when opening_mrr = 0 then 'Came back'
      when mrr = 0 then 'Cancelled'
      when mrr > opening_mrr and plan_key = plan_before and seats = seats_before then 'Price increase'
      when mrr > opening_mrr then 'Upgrade'
      else 'Downgrade'
    end as movement_type
  from compared
)
select
  m.month_end,
  m.customer_key,
  m.plan_key,
  m.billing_term,
  m.seats,
  m.mrr,
  m.opening_mrr,
  m.mrr - m.opening_mrr as mrr_delta,
  m.movement_type,
  case m.movement_type
    when 'New customer' then 1
    when 'Upgrade' then 2
    when 'Price increase' then 3
    when 'Came back' then 4
    when 'Downgrade' then 5
    when 'Cancelled' then 6
  end as movement_sort,
  case
    when m.movement_type = 'Cancelled' then coalesce(m.cancel_reason, 'No reason given')
    else 'Not cancelled'
  end as churn_reason,
  m.mrr_12m_ago,
  case
    when m.mrr_12m_ago > 0 then 'Was on ' || y.plan_name
    else 'Not a customer then'
  end as plan_year_ago,
  -- The quarter of the first paid month, written 2025 Q3, and how many quarters on this month is.
  cast(year(m.first_month) as varchar) || ' Q' || cast(quarter(m.first_month) as varchar) as signup_cohort,
  year(m.first_month) * 10 + quarter(m.first_month) as cohort_sort,
  date_diff('quarter', m.first_month, m.month_start) as quarters_since_start,
  m.is_closed_month,
  month(m.month_start) in (3, 6, 9, 12) as is_quarter_end
from moved as m
left join core.dim_plan as y
  on y.plan_key = m.plan_12m_ago

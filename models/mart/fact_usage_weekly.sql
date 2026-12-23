-- model: mart.fact_usage_weekly
-- description: What each company did in the product each week, feature by feature, with whether it raised or closed a work order that week.
-- grain: one row per company, week and feature, for every company with any usage that week
-- depends: staging.stg_usage_daily, core.xref_customer, core.dim_customer, core.subscription_state
with weekly as (
  -- Weeks start on Monday. A workspace no billing customer points at cannot be tied to a company and is left out.
  select
    cast(date_trunc('week', u.usage_date) as date) as week_start,
    x.customer_key,
    sum(u.work_orders_created + u.work_orders_closed) > 0 as account_active,
    sum(u.pm_runs) as pm_runs,
    sum(u.mobile_sessions) as mobile_sessions,
    sum(u.parts_moves) as parts_moves,
    sum(u.reports_viewed) as reports_viewed
  from staging.stg_usage_daily as u
  join core.xref_customer as x
    on x.source = 'product'
   and x.source_id = u.workspace_id
  join core.dim_customer as c
    on c.customer_key = x.customer_key
   and not c.is_test
  group by cast(date_trunc('week', u.usage_date) as date), x.customer_key
),
plans as (
  -- The plan the company was on, or trying, at the end of the week.
  select
    w.week_start,
    w.customer_key,
    s.plan_key
  from weekly as w
  join core.xref_customer as x
    on x.source = 'billing'
   and x.customer_key = w.customer_key
  join core.subscription_state as s
    on s.customer_id = x.source_id
   and s.valid_from <= w.week_start + 6
   and w.week_start + 6 < s.valid_to
  qualify row_number() over (partition by w.week_start, w.customer_key order by s.mrr desc, s.valid_from desc, s.subscription_id) = 1
),
features as (
  select *
  from (values ('Preventive schedules'), ('Mobile app'), ('Spare parts'), ('Reporting')) as f(feature)
)
select
  w.week_start,
  w.customer_key,
  coalesce(p.plan_key, 'none') as plan_key,
  f.feature,
  -- A row for every feature, used or not, so the share of companies using one can be worked out.
  case f.feature
    when 'Preventive schedules' then w.pm_runs
    when 'Mobile app' then w.mobile_sessions
    when 'Spare parts' then w.parts_moves
    else w.reports_viewed
  end as events,
  w.account_active
from weekly as w
cross join features as f
left join plans as p
  on p.week_start = w.week_start
 and p.customer_key = w.customer_key

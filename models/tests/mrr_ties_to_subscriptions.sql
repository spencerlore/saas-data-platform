-- MRR at each month end should equal the subscriptions paying that day, with test accounts and sales
-- refunded in full left out. Returns the month ends where the two totals differ.
with from_subscriptions as (
  select
    m.month_end,
    sum(s.mrr) as mrr
  from (select distinct month_end from mart.fact_mrr_monthly) as m
  join core.subscription_state as s
    on s.valid_from <= m.month_end
   and m.month_end < s.valid_to
  join staging.stg_billing_customers as b
    on b.customer_id = s.customer_id
   and not b.is_test
  where s.customer_id not in (select customer_id from core.refunded_sale)
  group by m.month_end
),
from_fact as (
  select
    month_end,
    sum(mrr) as mrr
  from mart.fact_mrr_monthly
  group by month_end
)
select
  f.month_end,
  f.mrr as in_fact,
  s.mrr as in_subscriptions
from from_fact as f
join from_subscriptions as s
  on s.month_end = f.month_end
where f.mrr <> s.mrr
order by f.month_end

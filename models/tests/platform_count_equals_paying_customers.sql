-- The platform row of the customer counts is the same figure as the paying customers measure.
-- Returns the month ends where it is not.
with paying as (
  select
    month_end,
    count(distinct customer_key) filter (where mrr > 0) as customers
  from mart.fact_mrr_monthly
  group by month_end
)
select
  c.month_end,
  c.customers as in_counts,
  p.customers as in_mrr
from mart.fact_customer_count as c
join paying as p
  on p.month_end = c.month_end
where c.counting_rule = 'Platform: paying companies'
  and c.customers <> p.customers
order by c.month_end

-- A company with usage in a week has one row for each of the four features, used or not.
-- Returns the company weeks that do not.
select
  week_start,
  customer_key,
  count(*) as features
from mart.fact_usage_weekly
group by week_start, customer_key
having count(*) <> 4
    or count(distinct account_active) <> 1
order by week_start, customer_key

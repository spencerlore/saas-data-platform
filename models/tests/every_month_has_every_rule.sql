-- Each month end should carry all five counting rules. Returns the month ends that do not.
select
  month_end,
  count(*) as rules
from mart.fact_customer_count
group by month_end
having count(*) <> 5
order by month_end

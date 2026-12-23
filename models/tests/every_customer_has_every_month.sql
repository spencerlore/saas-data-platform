-- Once a company has paid, it has a row for every month after, paying or not, so a balance never loses a
-- customer by accident. Returns the companies with a month missing.
select
  customer_key,
  count(*) as months_present,
  date_diff('month', min(date_trunc('month', month_end)), max(date_trunc('month', month_end))) + 1 as months_expected
from mart.fact_mrr_monthly
group by customer_key
having count(*) <> date_diff('month', min(date_trunc('month', month_end)), max(date_trunc('month', month_end))) + 1
    or max(month_end) <> (select max(month_end) from mart.fact_mrr_monthly)
order by customer_key

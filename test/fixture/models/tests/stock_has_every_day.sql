-- Every product should have exactly one stock row for every day between the first count and the last.
-- Returns the products that do not.
with span as (
  select date_diff('day', min(snapshot_date), max(snapshot_date)) + 1 as days
  from mart.fact_stock_daily
)
select
  p.product_id,
  count(s.snapshot_date) as days_present,
  span.days as days_expected
from core.dim_product as p
cross join span
left join mart.fact_stock_daily as s
  on s.product_key = p.product_key
group by p.product_id, span.days
having count(s.snapshot_date) <> span.days
order by p.product_id

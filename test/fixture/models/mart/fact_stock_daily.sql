-- model: mart.fact_stock_daily
-- description: Stock on hand for every product on every day. A day with no count carries the last count forward.
-- grain: one row per product per day
-- depends: staging.stg_stock_levels, core.dim_product
with days as (
  select cast(d as date) as snapshot_date
  from generate_series(
    (select min(snapshot_date) from staging.stg_stock_levels),
    (select max(snapshot_date) from staging.stg_stock_levels),
    interval 1 day
  ) as t(d)
),
counted as (
  select
    days.snapshot_date,
    p.product_key,
    l.on_hand
  from days
  cross join core.dim_product as p
  left join staging.stg_stock_levels as l
    on l.snapshot_date = days.snapshot_date
   and l.product_id = p.product_id
)
select
  snapshot_date,
  product_key,
  coalesce(
    last_value(on_hand ignore nulls) over (
      partition by product_key
      order by snapshot_date
      rows between unbounded preceding and current row
    ),
    0
  ) as on_hand
from counted

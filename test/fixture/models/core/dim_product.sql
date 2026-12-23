-- model: core.dim_product
-- description: Products at their current cost. The key is handed out in the order products first arrived.
-- grain: one row per product
-- depends: staging.stg_products, raw.shop__products
with first_seen as (
  select
    product_id,
    min(_seq) as first_seq
  from raw.shop__products
  group by product_id
)
select
  row_number() over (order by s.first_seq) as product_key,
  p.product_id,
  p.product_name,
  p.category,
  p.unit_cost
from staging.stg_products as p
join first_seen as s
  on s.product_id = p.product_id

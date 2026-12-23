-- model: core.fact_order_line
-- description: Order lines with their revenue and what the goods cost at the product's current cost.
-- grain: one row per order line
-- depends: staging.stg_orders, core.dim_customer, core.dim_product
select
  o.order_line_id,
  o.order_id,
  o.order_date,
  c.customer_key,
  p.product_key,
  o.quantity,
  o.revenue,
  cast(o.quantity * p.unit_cost as decimal(18,2)) as cost,
  o.status
from staging.stg_orders as o
left join core.dim_customer as c
  on c.customer_id = o.customer_id
left join core.dim_product as p
  on p.product_id = o.product_id

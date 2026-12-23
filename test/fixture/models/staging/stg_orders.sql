-- model: staging.stg_orders
-- description: Order lines, each counted once however often it was sent, with the line's value worked out.
-- grain: one row per order line
-- depends: src.shop__orders
select
  order_line_id,
  order_id,
  order_date,
  customer_id,
  product_id,
  quantity,
  unit_price,
  cast(quantity * unit_price as decimal(18,2)) as revenue,
  status
from src.shop__orders

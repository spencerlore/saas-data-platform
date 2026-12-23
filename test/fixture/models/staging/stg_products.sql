-- model: staging.stg_products
-- description: The product list from the latest Monday file.
-- grain: one row per product
-- depends: src.shop__products
select
  product_id,
  trim(product_name) as product_name,
  category,
  unit_cost
from src.shop__products

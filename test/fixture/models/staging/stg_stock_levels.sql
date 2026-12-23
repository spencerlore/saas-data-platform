-- model: staging.stg_stock_levels
-- description: Stock counts as they arrived: only the products whose level moved on a day.
-- grain: one row per product per day it was counted
-- depends: src.stock__levels
select
  snapshot_date,
  product_id,
  on_hand
from src.stock__levels

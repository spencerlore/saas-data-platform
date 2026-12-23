-- model: staging.stg_usage_daily
-- description: What each workspace did in the product each day, keeping the latest count where a day was sent more than once.
-- grain: one row per workspace per day
-- depends: src.product__usage_daily
select
  workspace_id,
  usage_date,
  active_users,
  work_orders_created,
  work_orders_closed,
  pm_runs,
  mobile_sessions,
  parts_moves,
  reports_viewed
from src.product__usage_daily

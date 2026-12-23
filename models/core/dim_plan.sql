-- model: core.dim_plan
-- description: The four plans from finance's price list, and a No plan row for invoices and usage that belong to none.
-- grain: one row per plan
-- depends: staging.stg_price_list
select
  plan_code as plan_key,
  max(plan_name) as plan_name,
  max(plan_rank) as plan_rank,
  max(motion) as motion
from staging.stg_price_list
group by plan_code
union all
select
  'none' as plan_key,
  'No plan' as plan_name,
  9 as plan_rank,
  cast(null as varchar) as motion

-- model: staging.stg_price_list
-- description: Finance's price list: what each plan cost per seat, and from when.
-- grain: one row per plan, billing interval and price period
-- depends: src.finance__price_list
select
  plan_code,
  plan_name,
  case motion when 'sales-led' then 'Sales-led' else 'Self-serve' end as motion,
  billing_interval,
  unit_amount,
  effective_from,
  coalesce(effective_to, date '9999-12-31') as effective_to,
  plan_rank
from src.finance__price_list

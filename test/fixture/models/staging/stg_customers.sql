-- model: staging.stg_customers
-- description: Customers as the shop system has them now, with names tidied.
-- grain: one row per customer
-- depends: src.shop__customers
select
  customer_id,
  trim(customer_name) as customer_name,
  segment,
  region,
  signed_up,
  email,
  updated_at
from src.shop__customers

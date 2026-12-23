-- model: core.dim_customer
-- description: Customers. The key is handed out in the order customers first arrived, so it does not move when a customer changes.
-- grain: one row per customer
-- depends: staging.stg_customers, raw.shop__customers
with first_seen as (
  select
    customer_id,
    min(_seq) as first_seq
  from raw.shop__customers
  group by customer_id
)
select
  row_number() over (order by s.first_seq) as customer_key,
  c.customer_id,
  c.customer_name,
  c.segment,
  c.region,
  c.signed_up
from staging.stg_customers as c
join first_seen as s
  on s.customer_id = c.customer_id

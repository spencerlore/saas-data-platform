-- model: core.fact_cashflow
-- description: Money in and out of the bank accounts. In is positive, out is negative.
-- grain: one row per payment
-- depends: staging.stg_bank_flows
select
  flow_id,
  flow_date,
  account,
  amount
from staging.stg_bank_flows

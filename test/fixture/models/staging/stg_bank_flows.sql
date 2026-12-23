-- model: staging.stg_bank_flows
-- description: Bank payments in and out.
-- grain: one row per payment
-- depends: src.bank__flows
select
  flow_id,
  flow_date,
  account,
  amount,
  memo
from src.bank__flows

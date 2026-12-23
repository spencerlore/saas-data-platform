-- model: staging.stg_customer_map
-- description: Finance's hand-typed list of which CRM account belongs to which billing customer.
-- grain: one row per billing customer on the matching tab
-- depends: src.finance__customer_map
select
  trim(billing_customer_id) as billing_customer_id,
  trim(crm_account_id) as crm_account_id,
  note,
  added_on
from src.finance__customer_map

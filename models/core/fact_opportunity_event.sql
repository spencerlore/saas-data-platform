-- model: core.fact_opportunity_event
-- description: Each deal twice over: once on the day it was opened, and once on the day it was won or lost.
-- grain: one row per deal created and one per deal closed
-- depends: staging.stg_crm_opportunities, core.xref_customer
with deals as (
  select
    o.opportunity_id,
    o.created_date,
    o.closed_date,
    o.outcome,
    -- A deal with no amount typed in still counts as a deal. It adds nothing to the value.
    coalesce(o.amount, 0) as amount,
    o.lead_source,
    o.sales_rep,
    o.deal_type,
    -- A deal whose account has gone from the CRM is kept, under Unmatched.
    coalesce(x.customer_key, 'unmatched') as customer_key
  from staging.stg_crm_opportunities as o
  left join core.xref_customer as x
    on x.source = 'crm'
   and x.source_id = o.account_id
)
select
  opportunity_id,
  created_date as event_date,
  'Created' as event_type,
  amount,
  lead_source,
  sales_rep,
  deal_type,
  customer_key
from deals
union all
select
  opportunity_id,
  closed_date as event_date,
  outcome as event_type,
  amount,
  lead_source,
  sales_rep,
  deal_type,
  customer_key
from deals
where outcome is not null

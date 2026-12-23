-- model: staging.stg_crm_opportunities
-- description: Deals as they stand in the CRM today, with the sales team's codes put into plain words.
-- grain: one row per deal
-- depends: src.crm__opportunities
select
  opportunity_id,
  account_id,
  case opp_type when 'Expansion' then 'Upsell' else 'New deal' end as deal_type,
  stage,
  amount,
  case lead_source when 'Event' then 'Trade show' else lead_source end as lead_source,
  owner_name as sales_rep,
  created_date,
  -- The close date is a forecast by the rep until the deal is closed.
  case when stage in ('Closed won', 'Closed lost') then close_date end as closed_date,
  case stage when 'Closed won' then 'Won' when 'Closed lost' then 'Lost' end as outcome
from src.crm__opportunities

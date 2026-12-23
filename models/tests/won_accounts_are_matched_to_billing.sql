-- A CRM account with a deal won should be a billing customer. A few cannot be tied back without help from
-- finance, and up to 2 in 100 are let through. Returns the unmatched accounts when there are more than that.
with won as (
  select distinct o.account_id
  from staging.stg_crm_opportunities as o
  join staging.stg_crm_accounts as a
    on a.account_id = o.account_id
  cross join core.as_of as t
  where o.outcome = 'Won'
    -- Billing is set up some days after a deal is signed.
    and o.closed_date < t.as_of - 14
),
placed as (
  select
    w.account_id,
    x.match_method
  from won as w
  join core.xref_customer as x
    on x.source = 'crm'
   and x.source_id = w.account_id
)
select
  account_id,
  match_method
from placed
where match_method = 'not in billing'
  and (select count(*) filter (where match_method = 'not in billing') * 100.0 / count(*) from placed) > 2
order by account_id

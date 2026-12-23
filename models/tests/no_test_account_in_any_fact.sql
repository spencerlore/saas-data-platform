-- Internal test accounts are flagged in the customer dimension and kept out of every fact.
-- Returns the facts that hold one, with how many rows.
with facts as (
  select 'mart.fact_mrr_monthly' as fact, customer_key from mart.fact_mrr_monthly
  union all
  select 'mart.fact_usage_weekly', customer_key from mart.fact_usage_weekly
  union all
  select 'core.fact_invoice', customer_key from core.fact_invoice
  union all
  select 'core.fact_opportunity_event', customer_key from core.fact_opportunity_event
  union all
  select 'core.fact_trial', customer_key from core.fact_trial
  union all
  select 'core.fact_ticket', customer_key from core.fact_ticket
)
select
  f.fact,
  count(*) as test_rows
from facts as f
join core.dim_customer as c
  on c.customer_key = f.customer_key
where c.is_test
group by f.fact
order by f.fact

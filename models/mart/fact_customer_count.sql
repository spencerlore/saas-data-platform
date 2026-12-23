-- model: mart.fact_customer_count
-- description: How many customers each team would have counted at each month end, by its own rule, beside the one count they all now accept.
-- grain: one row per month end per counting rule, from the month the usage export begins
-- depends: mart.fact_mrr_monthly, core.subscription_state, staging.stg_crm_opportunities, staging.stg_usage_daily, staging.stg_invoices
with month_ends as (
  select distinct
    month_end,
    cast(date_trunc('month', month_end) as date) as month_start
  from mart.fact_mrr_monthly
  where date_trunc('month', month_end) >= (select date_trunc('month', min(usage_date)) from staging.stg_usage_daily)
),
platform as (
  -- Companies paying at the month end, test accounts out, each company once.
  select
    month_end,
    count(*) filter (where mrr > 0) as customers
  from mart.fact_mrr_monthly
  group by month_end
),
billing as (
  -- The billing dashboard counts live subscriptions: test accounts and second signups are in.
  select
    m.month_end,
    count(distinct s.subscription_id) as customers
  from month_ends as m
  join core.subscription_state as s
    on s.valid_from <= m.month_end
   and m.month_end < s.valid_to
   and s.mrr > 0
  group by m.month_end
),
crm as (
  -- The sales team counts accounts with a deal ever won. Self-serve customers never had a deal.
  select
    m.month_end,
    count(distinct o.account_id) as customers
  from month_ends as m
  join staging.stg_crm_opportunities as o
    on o.outcome = 'Won'
   and o.closed_date <= m.month_end
  group by m.month_end
),
product as (
  -- The product tool counts workspaces used in the month: trials and internal workspaces are in.
  select
    m.month_end,
    count(distinct u.workspace_id) as customers
  from month_ends as m
  join staging.stg_usage_daily as u
    on u.usage_date between m.month_start and m.month_end
  group by m.month_end
),
finance as (
  -- The finance sheet counts anyone invoiced in the last twelve months, whether or not they have since left.
  select
    m.month_end,
    count(distinct i.customer_id) as customers
  from month_ends as m
  join staging.stg_invoices as i
    on i.doc_type = 'invoice'
   and i.invoice_date > m.month_end - interval 12 month
   and i.invoice_date <= m.month_end
  group by m.month_end
),
rules as (
  select month_end, 'Platform: paying companies' as counting_rule, 1 as rule_sort, customers from platform
  union all
  select month_end, 'Billing dashboard: test accounts included', 2, customers from billing
  union all
  select month_end, 'CRM: closed-won accounts only', 3, customers from crm
  union all
  select month_end, 'Product tool: workspaces and trials', 4, customers from product
  union all
  select month_end, 'Finance sheet: invoiced in 12 months', 5, customers from finance
)
select
  r.month_end,
  r.counting_rule,
  r.rule_sort,
  r.customers
from rules as r
join month_ends as m
  on m.month_end = r.month_end

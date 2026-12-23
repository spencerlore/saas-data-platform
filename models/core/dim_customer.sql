-- model: core.dim_customer
-- description: One row for every company known to billing or the CRM, with what each system says about it, and an Unmatched row for anything that fits none.
-- grain: one row per company
-- depends: core.xref_customer, core.subscription_state, core.refunded_sale, core.dim_plan, staging.stg_billing_customers, staging.stg_crm_accounts
with companies as (
  select distinct customer_key
  from core.xref_customer
),
billing as (
  -- The billing row that names the company: its first signup.
  select
    b.customer_id as customer_key,
    b.company_name,
    b.country,
    b.signup_source,
    b.is_test
  from staging.stg_billing_customers as b
  join companies as c
    on c.customer_key = b.customer_id
),
crm as (
  -- One CRM account per company. Where there are duplicates, the oldest.
  select
    x.customer_key,
    a.account_name,
    a.industry,
    a.employees,
    a.country
  from core.xref_customer as x
  join staging.stg_crm_accounts as a
    on a.account_id = x.source_id
  where x.source = 'crm'
  qualify row_number() over (partition by x.customer_key order by a.account_id) = 1
),
subscriptions as (
  select
    x.customer_key,
    s.plan_key,
    s.valid_from,
    s.mrr
  from core.subscription_state as s
  join core.xref_customer as x
    on x.source = 'billing'
   and x.source_id = s.customer_id
  where s.customer_id not in (select customer_id from core.refunded_sale)
),
latest_plan as (
  select
    customer_key,
    plan_key
  from subscriptions
  qualify row_number() over (partition by customer_key order by valid_from desc, mrr desc, plan_key) = 1
),
first_paid as (
  select
    customer_key,
    min(valid_from) as first_paid_date
  from subscriptions
  where mrr > 0
  group by customer_key
),
described as (
  select
    c.customer_key,
    coalesce(b.company_name, crm.account_name) as customer_name,
    -- A company only the sales team knows is one the sales team is working.
    coalesce(p.motion, case when b.customer_key is null then 'Sales-led' else 'Self-serve' end) as sales_motion,
    coalesce(crm.industry, 'Unknown') as industry,
    coalesce(b.country, crm.country) as country,
    crm.employees,
    coalesce(b.signup_source, 'Sales contact') as signup_source,
    f.first_paid_date,
    coalesce(b.is_test, false) as is_test
  from companies as c
  left join billing as b
    on b.customer_key = c.customer_key
  left join crm
    on crm.customer_key = c.customer_key
  left join latest_plan as l
    on l.customer_key = c.customer_key
  left join core.dim_plan as p
    on p.plan_key = l.plan_key
  left join first_paid as f
    on f.customer_key = c.customer_key
)
select
  customer_key,
  customer_name,
  sales_motion,
  industry,
  case
    when country in ('US', 'CA') then 'North America'
    when country in ('GB', 'IE', 'DE', 'NL', 'FR', 'SE', 'PL') then 'Europe'
    when country in ('AU', 'NZ', 'SG') then 'Asia Pacific'
    when country in ('MX', 'BR') then 'Latin America'
  end as region,
  case
    when employees is null then 'Unknown size'
    when employees < 50 then 'Small'
    when employees < 200 then 'Medium'
    when employees < 1000 then 'Large'
    else 'Very large'
  end as size_band,
  case
    when employees is null then 5
    when employees < 50 then 1
    when employees < 200 then 2
    when employees < 1000 then 3
    else 4
  end as size_sort,
  signup_source,
  first_paid_date,
  -- The quarter of the first payment, written 2025 Q3. Empty for a company that has never paid.
  cast(year(first_paid_date) as varchar) || ' Q' || cast(quarter(first_paid_date) as varchar) as signup_cohort,
  year(first_paid_date) * 10 + quarter(first_paid_date) as cohort_sort,
  is_test
from described
union all
select
  'unmatched' as customer_key,
  'Unmatched' as customer_name,
  cast(null as varchar) as sales_motion,
  'Unknown' as industry,
  cast(null as varchar) as region,
  'Unknown size' as size_band,
  5 as size_sort,
  cast(null as varchar) as signup_source,
  cast(null as date) as first_paid_date,
  cast(null as varchar) as signup_cohort,
  cast(null as bigint) as cohort_sort,
  false as is_test

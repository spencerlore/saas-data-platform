-- model: core.xref_customer
-- description: Matched CRM companies and workspaces to billing customers, so one company has one key whatever system it is seen in.
-- grain: one row per id in a source system: a billing customer, a CRM account or a workspace
-- depends: staging.stg_billing_customers, staging.stg_crm_accounts, staging.stg_customer_map
with billing as (
  select
    customer_id,
    created_date,
    name_key,
    country,
    workspace_id,
    is_test,
    -- A shared mailbox provider says nothing about the company, and nor does the domain Tarnbeck itself uses.
    case when not is_free_mail and not is_test then email_domain end as match_domain
  from staging.stg_billing_customers
),
billing_keys as (
  -- A company that signed up twice in billing shares an email domain. Its first signup gives the key.
  select
    customer_id,
    case
      when match_domain is null then customer_id
      else first_value(customer_id) over (partition by match_domain order by created_date, customer_id)
    end as customer_key,
    match_domain,
    name_key,
    country,
    workspace_id,
    is_test
  from billing
),
by_tab as (
  select
    m.crm_account_id as account_id,
    min(k.customer_key) as customer_key
  from staging.stg_customer_map as m
  join billing_keys as k
    on k.customer_id = m.billing_customer_id
  group by m.crm_account_id
),
by_id as (
  select
    a.account_id,
    k.customer_key
  from staging.stg_crm_accounts as a
  join billing_keys as k
    on k.customer_id = a.billing_customer_id
),
by_domain as (
  select
    a.account_id,
    min(k.customer_key) as customer_key
  from staging.stg_crm_accounts as a
  join billing_keys as k
    on k.match_domain = a.website_domain
  group by a.account_id
),
by_name as (
  -- Only when the name and country point at one company and no other.
  select
    a.account_id,
    min(k.customer_key) as customer_key
  from staging.stg_crm_accounts as a
  join billing_keys as k
    on k.name_key = a.name_key
   and k.country = a.country
   and not k.is_test
  group by a.account_id
  having count(distinct k.customer_key) = 1
),
crm_matched as (
  -- The rules in the order they are trusted: the finance tab, the id typed into the CRM, the domain, the name.
  select
    a.account_id,
    a.website_domain,
    a.name_key,
    a.country,
    coalesce(t.customer_key, i.customer_key, d.customer_key, n.customer_key) as customer_key,
    case
      when t.customer_key is not null then 'finance matching tab'
      when i.customer_key is not null then 'billing id in the CRM'
      when d.customer_key is not null then 'website and email domain'
      when n.customer_key is not null then 'name and country'
    end as match_method
  from staging.stg_crm_accounts as a
  left join by_tab as t
    on t.account_id = a.account_id
  left join by_id as i
    on i.account_id = a.account_id
  left join by_domain as d
    on d.account_id = a.account_id
  left join by_name as n
    on n.account_id = a.account_id
),
crm_only as (
  -- Companies billing has never seen. Accounts sharing a website are one company.
  select
    account_id,
    name_key,
    country,
    case
      when website_domain is null then account_id
      else min(account_id) over (partition by website_domain)
    end as domain_key
  from crm_matched
  where customer_key is null
),
crm_only_keys as (
  -- And so are accounts sharing a name and country.
  select
    account_id,
    min(domain_key) over (partition by name_key, country) as customer_key
  from crm_only
)
select
  customer_key,
  'billing' as source,
  customer_id as source_id,
  case
    when customer_key = customer_id then 'billing customer'
    else 'second signup on the same email domain'
  end as match_method
from billing_keys
union all
select
  customer_key,
  'crm' as source,
  account_id as source_id,
  match_method
from crm_matched
where customer_key is not null
union all
select
  customer_key,
  'crm' as source,
  account_id as source_id,
  'not in billing' as match_method
from crm_only_keys
union all
select
  customer_key,
  'product' as source,
  workspace_id as source_id,
  'workspace id in billing' as match_method
from billing_keys
where workspace_id is not null

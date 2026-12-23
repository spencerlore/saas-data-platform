-- model: staging.stg_billing_customers
-- description: Billing customers as they stand today, with internal test accounts flagged and each billing email cut down to its domain.
-- grain: one row per billing customer
-- depends: src.billing__customers
with tidied as (
  select
    customer_id,
    trim(company_name) as company_name,
    lower(split_part(billing_email, '@', 2)) as email_domain,
    upper(country) as country,
    cast(created_at as date) as created_date,
    workspace_id,
    signup_source,
    payment_method
  from src.billing__customers
)
select
  customer_id,
  company_name,
  -- The name with capitals, punctuation and legal endings taken off, for matching against the CRM.
  trim(regexp_replace(
    regexp_replace(
      regexp_replace(lower(company_name), '[^a-z0-9 ]', ' ', 'g'),
      '\b(the|ltd|limited|inc|llc|corp|gmbh|bv|sas|ab|pty|sa)\b', ' ', 'g'
    ),
    '\s+', ' ', 'g'
  )) as name_key,
  nullif(email_domain, '') as email_domain,
  coalesce(email_domain in ('mailbox.example', 'postbox.example', 'inbox.example'), false) as is_free_mail,
  -- Accounts Tarnbeck made for itself: its own email domain, or QA or Demo as a word in the name.
  coalesce(email_domain = 'tarnbeck.example', false)
    or regexp_matches(company_name, '(^|\s)(QA|Demo)(\s|$)') as is_test,
  country,
  created_date,
  workspace_id,
  case signup_source
    when 'website_trial' then 'Website trial'
    when 'marketplace' then 'Marketplace listing'
    when 'referral' then 'Word of mouth'
    when 'sales' then 'Sales contact'
  end as signup_source,
  payment_method
from tidied

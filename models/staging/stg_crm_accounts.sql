-- model: staging.stg_crm_accounts
-- description: CRM companies as they stand today, with each website cut down to its domain and each name tidied for matching.
-- grain: one row per CRM account
-- depends: src.crm__accounts
select
  account_id,
  trim(account_name) as account_name,
  trim(regexp_replace(
    regexp_replace(
      regexp_replace(lower(account_name), '[^a-z0-9 ]', ' ', 'g'),
      '\b(the|ltd|limited|inc|llc|corp|gmbh|bv|sas|ab|pty|sa)\b', ' ', 'g'
    ),
    '\s+', ' ', 'g'
  )) as name_key,
  -- https://www.example.com/contact becomes example.com
  nullif(regexp_extract(lower(trim(website)), '^(?:https?://)?(?:www\.)?([^/]+)', 1), '') as website_domain,
  case industry
    when 'Food & Beverage' then 'Food and drink'
    when 'Metals' then 'Metal fabrication'
    else coalesce(industry, 'Unknown')
  end as industry,
  employees,
  -- Most rows carry a two-letter code. The rest spell the country out.
  case country
    when 'United States' then 'US'
    when 'Canada' then 'CA'
    when 'United Kingdom' then 'GB'
    when 'Germany' then 'DE'
    when 'Netherlands' then 'NL'
    when 'France' then 'FR'
    when 'Ireland' then 'IE'
    when 'Sweden' then 'SE'
    when 'Poland' then 'PL'
    when 'Australia' then 'AU'
    when 'New Zealand' then 'NZ'
    when 'Singapore' then 'SG'
    when 'Mexico' then 'MX'
    when 'Brazil' then 'BR'
    else upper(country)
  end as country,
  trim(billing_customer_id) as billing_customer_id,
  created_date
from src.crm__accounts

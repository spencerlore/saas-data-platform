-- model: core.fact_ticket
-- description: Every support ticket tied to a company: by its workspace, failing that by the sender's email domain, failing that under Unmatched.
-- grain: one row per ticket
-- depends: staging.stg_tickets, staging.stg_billing_customers, core.xref_customer, core.dim_customer
with domains as (
  select distinct
    b.email_domain,
    x.customer_key
  from staging.stg_billing_customers as b
  join core.xref_customer as x
    on x.source = 'billing'
   and x.source_id = b.customer_id
  where not b.is_free_mail
    and not b.is_test
    and b.email_domain is not null
),
placed as (
  select
    t.ticket_id,
    t.opened_date,
    t.ticket_category,
    t.priority,
    coalesce(w.customer_key, d.customer_key, 'unmatched') as customer_key
  from staging.stg_tickets as t
  left join core.xref_customer as w
    on w.source = 'product'
   and w.source_id = t.workspace_id
  left join domains as d
    on d.email_domain = t.email_domain
  where not t.is_internal
)
select
  p.ticket_id,
  p.opened_date,
  p.ticket_category,
  p.priority,
  p.customer_key
from placed as p
join core.dim_customer as c
  on c.customer_key = p.customer_key
 and not c.is_test

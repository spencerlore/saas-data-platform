-- model: core.fact_invoice
-- description: Every invoice and credit note at its amount before tax, tied to the company and to the plan it was for.
-- grain: one row per invoice or credit note
-- depends: staging.stg_invoices, core.xref_customer, core.dim_customer, core.subscription_state
select
  i.invoice_id,
  i.invoice_date,
  i.doc_type,
  i.invoice_reason,
  -- The full amount on the day it was issued: a yearly plan lands in one month here, unlike in MRR.
  i.amount,
  x.customer_key,
  -- A one-off fee belongs to no plan.
  coalesce(s.plan_key, 'none') as plan_key
from staging.stg_invoices as i
join core.xref_customer as x
  on x.source = 'billing'
 and x.source_id = i.customer_id
join core.dim_customer as c
  on c.customer_key = x.customer_key
 and not c.is_test
left join core.subscription_state as s
  on s.subscription_id = i.subscription_id
 and s.valid_from <= i.invoice_date
 and i.invoice_date < s.valid_to

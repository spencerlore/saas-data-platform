-- model: core.refunded_sale
-- description: Billing customers whose first payment was refunded in full within 14 days. The sale is treated as if it never happened.
-- grain: one row per billing customer refunded in full
-- depends: staging.stg_invoices
with first_invoice as (
  select
    customer_id,
    invoice_date,
    amount
  from staging.stg_invoices
  where doc_type = 'invoice'
    and subscription_id is not null
  qualify row_number() over (partition by customer_id order by invoice_date, invoice_id) = 1
)
select
  f.customer_id,
  f.invoice_date as paid_on,
  min(r.invoice_date) as refunded_on
from first_invoice as f
join staging.stg_invoices as r
  on r.customer_id = f.customer_id
 and r.doc_type = 'credit_note'
 and r.invoice_reason = 'Refund'
 and r.amount = -f.amount
 and r.invoice_date between f.invoice_date and f.invoice_date + 14
group by f.customer_id, f.invoice_date

-- model: staging.stg_invoices
-- description: Invoices and credit notes as they stand today, with voided ones dropped.
-- grain: one row per invoice or credit note
-- depends: src.billing__invoices
select
  invoice_id,
  doc_type,
  customer_id,
  subscription_id,
  invoice_date,
  period_start,
  period_end,
  -- Before tax. A credit note is already negative in the export.
  subtotal as amount,
  tax,
  total,
  amount_paid,
  status,
  cast(paid_at as date) as paid_date,
  case reason
    when 'new' then 'New subscription'
    when 'renewal' then 'Renewal'
    when 'proration' then 'Mid-period change'
    when 'one_off' then 'One-off fee'
    when 'refund' then 'Refund'
    else 'Unknown'
  end as invoice_reason
from src.billing__invoices
where status <> 'void'

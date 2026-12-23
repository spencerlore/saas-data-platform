-- model: core.as_of
-- description: The latest day any source has data for. The models use it as today, so nothing depends on the clock.
-- grain: one row
-- depends: staging.stg_subscription_events, staging.stg_invoices, staging.stg_usage_daily, staging.stg_tickets
select
  greatest(
    (select max(recorded_date) from staging.stg_subscription_events),
    (select max(invoice_date) from staging.stg_invoices),
    (select max(usage_date) from staging.stg_usage_daily),
    (select max(opened_date) from staging.stg_tickets)
  ) as as_of

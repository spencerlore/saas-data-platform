-- The movements should account for every change in MRR. Returns rows where the opening figure is not last
-- month's closing figure, where opening plus change is not closing, or where a closed month changed
-- without a movement to say why.
with checked as (
  select
    customer_key,
    month_end,
    mrr,
    opening_mrr,
    mrr_delta,
    movement_type,
    is_closed_month,
    lag(mrr, 1, 0) over (partition by customer_key order by month_end) as previous_mrr
  from mart.fact_mrr_monthly
)
select
  customer_key,
  month_end,
  mrr,
  opening_mrr,
  mrr_delta,
  movement_type
from checked
where opening_mrr <> previous_mrr
   or opening_mrr + mrr_delta <> mrr
   or (is_closed_month and mrr_delta <> 0 and movement_type is null)
   or (mrr_delta = 0 and movement_type is not null)
order by customer_key, month_end

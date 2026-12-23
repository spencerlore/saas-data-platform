-- The signup quarter on the monthly fact should be the quarter of the first payment held on the company,
-- so the cohort table and the customer table agree on when a customer started. Returns the rows where they differ.
select distinct
  f.customer_key,
  f.signup_cohort,
  c.signup_cohort as on_customer
from mart.fact_mrr_monthly as f
join core.dim_customer as c
  on c.customer_key = f.customer_key
where c.signup_cohort is null
   or c.signup_cohort <> f.signup_cohort
order by f.customer_key

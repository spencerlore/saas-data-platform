-- Every billing customer who has ever paid should resolve to exactly one company, and that company
-- should be in the customer dimension. Returns the billing customers that do not.
with paying as (
  select distinct customer_id
  from core.subscription_state
  where mrr > 0
)
select
  p.customer_id,
  count(distinct x.customer_key) as keys_found,
  count(c.customer_key) as rows_in_dimension
from paying as p
left join core.xref_customer as x
  on x.source = 'billing'
 and x.source_id = p.customer_id
left join core.dim_customer as c
  on c.customer_key = x.customer_key
group by p.customer_id
having count(distinct x.customer_key) <> 1
    or count(c.customer_key) <> 1
order by p.customer_id

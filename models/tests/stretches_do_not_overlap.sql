-- A subscription has one set of terms on any day. Returns stretches that start before the one before them ends.
with ordered as (
  select
    subscription_id,
    valid_from,
    valid_to,
    lag(valid_to) over (partition by subscription_id order by valid_from) as previous_to
  from core.subscription_state
)
select
  subscription_id,
  valid_from,
  previous_to
from ordered
where previous_to is not null
  and previous_to <> valid_from
order by subscription_id, valid_from

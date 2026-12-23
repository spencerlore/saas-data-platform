-- Notice of a cancellation is not a cancellation: the subscription pays until it is cancelled.
-- Returns notice events after which the subscription shows no revenue although it had some just before.
select
  e.event_id,
  e.subscription_id,
  e.booked_date
from staging.stg_subscription_events as e
join core.subscription_state as before
  on before.subscription_id = e.subscription_id
 and before.valid_to = e.booked_date
join core.subscription_state as after
  on after.subscription_id = e.subscription_id
 and after.valid_from = e.booked_date
where e.event_type = 'cancel_scheduled'
  and before.mrr > 0
  and after.mrr = 0
  and after.status <> 'Cancelled'
order by e.event_id

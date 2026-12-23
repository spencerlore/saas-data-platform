-- model: staging.stg_tickets
-- description: Support tickets as they stand today, with a topic on every one and the sender cut down to an email domain.
-- grain: one row per ticket
-- depends: src.support__tickets
select
  ticket_id,
  nullif(lower(split_part(requester_email, '@', 2)), '') as email_domain,
  coalesce(lower(split_part(requester_email, '@', 2)) = 'tarnbeck.example', false) as is_internal,
  workspace_id,
  coalesce(category, 'Uncategorised') as ticket_category,
  priority,
  cast(opened_at as date) as opened_date,
  status
from src.support__tickets

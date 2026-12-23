// The headline measures, each against SQL written by hand that goes back to staging where it can, so the
// semantic layer and the marts are both on trial.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { Q3, start } from './start.ts';
import type { Started } from './start.ts';

const same = (a: number | null, b: number): boolean => a !== null && Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));

/** Subscriptions paying on a day, test accounts and refunded sales left out, straight from the subscription terms. */
const PAYING_ON = (day: string): string => `
  select x.customer_key, sum(st.mrr) as mrr, sum(st.seats) as seats
  from core.subscription_state st
  join staging.stg_billing_customers b on b.customer_id = st.customer_id and not b.is_test
  join core.xref_customer x on x.source = 'billing' and x.source_id = st.customer_id
  where st.valid_from <= date '${day}' and date '${day}' < st.valid_to and st.mrr > 0
    and st.customer_id not in (select customer_id from core.refunded_sale)
  group by x.customer_key`;

for (const scale of ['small', 'full'] as const) {
  describe(`headline measures at ${scale}`, () => {
    let s: Started;
    before(async () => {
      s = await start(scale);
    });
    after(async () => {
      await s.close();
    });

    test('MRR, ARR, paying customers and seats, as of the first day', async () => {
      const mrr = await s.value(`select sum(mrr) from (${PAYING_ON('2026-10-28')})`);
      assert.ok(same(await s.measure('mrr'), mrr));
      assert.ok(same(await s.measure('arr'), mrr * 12));
      assert.equal(await s.measure('paying_customers'), await s.value(`select count(*) from (${PAYING_ON('2026-10-28')})`));
      assert.equal(await s.measure('seats'), await s.value(`select sum(seats) from (${PAYING_ON('2026-10-28')})`));
    });

    test('MRR at a closed month end, and MRR worked out from the raw events without the models', async () => {
      const september = { from: '2026-09-01', to: '2026-09-30' };
      const viaState = await s.value(`select sum(mrr) from (${PAYING_ON('2026-09-30')})`);
      assert.ok(same(await s.measure('mrr', september), viaState));
      // The same figure from the billing export itself: the last event booked on or before the day, per subscription.
      const viaEvents = await s.value(`
        with booked as (
          select e.*, cast(e.effective_at as date) as effective_date, cast(e.created_at as date) as recorded_date
          from src.billing__subscription_events e
        ),
        ordered as (
          select *, case when recorded_date > last_day(effective_date) + 3 then recorded_date else effective_date end as booked_date
          from booked
        ),
        latest as (
          select * from ordered where booked_date <= date '2026-09-30'
          qualify row_number() over (partition by subscription_id order by booked_date desc, effective_at desc, event_id desc) = 1
        )
        select sum(round(seats * unit_amount * (100 - case when discount_ends_at is null or date '2026-09-30' < discount_ends_at then coalesce(discount_pct, 0) else 0 end) / 100
                         / case billing_interval when 'year' then 12 else 1 end, 2))
        from latest l
        join staging.stg_billing_customers b on b.customer_id = l.customer_id and not b.is_test
        where l.event_type not in ('trial_started', 'trial_expired', 'cancelled')
          and l.customer_id not in (select customer_id from core.refunded_sale)`);
      assert.ok(Math.abs(viaEvents - viaState) < 0.01, `${viaEvents} against ${viaState}`);
    });

    test('the movements of a month add up to the change in MRR, type by type', async () => {
      const month = { from: '2026-09-01', to: '2026-09-30' };
      const byType = await s.split('mrr_change', 'movement', month);
      assert.deepEqual(Object.keys(byType).sort(), ['Cancelled', 'Came back', 'Downgrade', 'New customer', 'Price increase', 'Upgrade'].filter((k) => k in byType).sort());
      const total = Object.values(byType).reduce((sum, v) => sum + v, 0);
      const change = (await s.value(`select sum(mrr) from (${PAYING_ON('2026-09-30')})`)) - (await s.value(`select sum(mrr) from (${PAYING_ON('2026-08-31')})`));
      assert.ok(Math.abs(total - change) < 0.01, `${total} against ${change}`);
      assert.ok(same(await s.measure('mrr_change', month), change));
      // Each type against the two month ends compared customer by customer.
      const rows = await s.rows(`
        with now as (${PAYING_ON('2026-09-30')}), was as (${PAYING_ON('2026-08-31')}), ever as (
          select x.customer_key, min(st.valid_from) as first_paid from core.subscription_state st
          join core.xref_customer x on x.source = 'billing' and x.source_id = st.customer_id
          where st.mrr > 0 and st.customer_id not in (select customer_id from core.refunded_sale) group by x.customer_key)
        select
          sum(case when was.mrr is null and ever.first_paid >= date '2026-09-01' then now.mrr end) as new_customer,
          sum(case when was.mrr is null and ever.first_paid < date '2026-09-01' then now.mrr end) as came_back,
          -sum(case when now.mrr is null then was.mrr end) as cancelled,
          sum(case when now.mrr < was.mrr then now.mrr - was.mrr end) as downgrade,
          sum(case when now.mrr > was.mrr then now.mrr - was.mrr end) as went_up
        from now full join was using (customer_key) join ever using (customer_key)`);
      assert.ok(same(byType['New customer'], Number(rows[0].new_customer)));
      assert.ok(same(byType.Cancelled, Number(rows[0].cancelled)));
      assert.ok(same(byType.Downgrade ?? 0, Number(rows[0].downgrade ?? 0)));
      assert.ok(same((byType.Upgrade ?? 0) + (byType['Price increase'] ?? 0), Number(rows[0].went_up ?? 0)));
      assert.ok(same(byType['Came back'] ?? 0, Number(rows[0].came_back ?? 0)));
      assert.ok(same(await s.measure('churned_mrr', month), -Number(rows[0].cancelled)));
    });

    test('net and gross revenue retention at the end of September', async () => {
      const rows = await s.rows(`
        with now as (${PAYING_ON('2026-09-30')}), was as (${PAYING_ON('2025-09-30')})
        select sum(coalesce(now.mrr, 0)) / sum(was.mrr) as nrr, sum(least(coalesce(now.mrr, 0), was.mrr)) / sum(was.mrr) as grr
        from was left join now using (customer_key)`);
      const september = { from: '2026-09-01', to: '2026-09-30' };
      assert.ok(same(await s.measure('nrr', september), Number(rows[0].nrr)));
      assert.ok(same(await s.measure('grr', september), Number(rows[0].grr)));
    });

    test('customers lost per month', async () => {
      const lost = await s.value(`
        with now as (${PAYING_ON('2026-08-31')}), was as (${PAYING_ON('2026-07-31')})
        select avg(case when now.customer_key is null then 1.0 else 0.0 end) from was left join now using (customer_key)`);
      assert.ok(same(await s.measure('logo_churn_rate', { from: '2026-08-01', to: '2026-08-31' }), lost));
    });

    test('win rate, deals, bookings and pipeline last quarter, from the CRM export', async () => {
      const rows = await s.rows(`
        select
          count(*) filter (where stage = 'Closed won' and close_date between date '2026-07-01' and date '2026-09-30') as won,
          count(*) filter (where stage = 'Closed lost' and close_date between date '2026-07-01' and date '2026-09-30') as lost,
          sum(amount) filter (where stage = 'Closed won' and close_date between date '2026-07-01' and date '2026-09-30') as booked,
          sum(amount) filter (where created_date between date '2026-07-01' and date '2026-09-30') as pipeline
        from src.crm__opportunities`);
      const won = Number(rows[0].won);
      const lost = Number(rows[0].lost);
      assert.equal(await s.measure('deals_won', Q3), won);
      assert.equal(await s.measure('deals_lost', Q3), lost);
      assert.ok(same(await s.measure('win_rate', Q3), won / (won + lost)));
      assert.ok(same(await s.measure('bookings', Q3), Number(rows[0].booked)));
      assert.ok(same(await s.measure('pipeline_created', Q3), Number(rows[0].pipeline)));
    });

    test('support tickets and invoiced in September, from the exports', async () => {
      const tickets = await s.value(`
        select count(*) from src.support__tickets t
        where cast(t.opened_at as date) between date '2026-09-01' and date '2026-09-30'
          and coalesce(t.requester_email, '') not like '%@tarnbeck.example'
          and not exists (select 1 from staging.stg_billing_customers b where b.workspace_id = t.workspace_id and b.is_test)`);
      assert.equal(await s.measure('tickets', { from: '2026-09-01', to: '2026-09-30' }), tickets);
      const invoiced = await s.value("select sum(subtotal) from src.billing__invoices where status <> 'void' and invoice_date between date '2026-09-01' and date '2026-09-30'");
      assert.ok(same(await s.measure('invoiced', { from: '2026-09-01', to: '2026-09-30' }), invoiced));
    });

    test('customers active in a week and the share using the mobile app', async () => {
      const week = { from: '2026-10-19', to: '2026-10-25' };
      const rows = await s.rows(`
        with used as (
          select x.customer_key, sum(u.work_orders_created + u.work_orders_closed) as work, sum(u.mobile_sessions) as mobile
          from src.product__usage_daily u
          join staging.stg_billing_customers b on b.workspace_id = u.workspace_id and not b.is_test
          join core.xref_customer x on x.source = 'billing' and x.source_id = b.customer_id
          where u.usage_date between date '2026-10-19' and date '2026-10-25'
          group by x.customer_key)
        select count(*) filter (where work > 0) as active, avg(case when mobile > 0 then 1.0 else 0.0 end) filter (where work > 0) as mobile from used`);
      assert.equal(await s.measure('active_customers', week), Number(rows[0].active));
      const adoption = await s.split('feature_adoption', 'feature', week);
      assert.ok(same(adoption['Mobile app'], Number(rows[0].mobile)));
    });

    test('trials that became paying and trials that activated', async () => {
      const span = { from: '2026-07-01', to: '2026-08-31' };
      const rows = await s.rows(`
        with trials as (
          select e.subscription_id, e.customer_id,
            min(cast(e.effective_at as date)) filter (where e.event_type = 'trial_started') as started,
            min(cast(e.effective_at as date)) filter (where e.event_type = 'trial_expired') as expired,
            min(cast(e.effective_at as date)) filter (where e.event_type = 'subscription_started') as paid
          from src.billing__subscription_events e group by 1, 2),
        ended as (
          select t.*, least(expired, paid) as ended from trials t
          join staging.stg_billing_customers b on b.customer_id = t.customer_id and not b.is_test
          where started is not null and least(expired, paid) between date '2026-07-01' and date '2026-08-31')
        select avg(case when paid <= ended + 30 and customer_id not in (select customer_id from core.refunded_sale) then 1.0 else 0.0 end) as converted from ended`);
      assert.ok(same(await s.measure('trial_conversion', span), Number(rows[0].converted)));
      const activated = await s.rows(`
        select avg(case when coalesce(done.closed, 0) >= 5 then 1.0 else 0.0 end) as activated
        from core.fact_trial t
        join staging.stg_subscription_events e on e.subscription_id = t.subscription_id and e.event_type = 'trial_started'
        join staging.stg_billing_customers b on b.customer_id = e.customer_id
        left join lateral (
          select sum(u.work_orders_closed) as closed from src.product__usage_daily u
          where u.workspace_id = b.workspace_id and u.usage_date between t.trial_start_date and t.trial_start_date + 13) as done on true
        where t.trial_end_date between date '2026-07-01' and date '2026-08-31' and b.workspace_id is not null`);
      assert.ok(same(await s.measure('activation_rate', span), Number(activated[0].activated)));
    });
  });
}

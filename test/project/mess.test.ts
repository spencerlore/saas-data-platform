// The mess planted in the sources, and what the models do about each piece of it.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { start } from './start.ts';
import type { Started } from './start.ts';

for (const scale of ['small', 'full'] as const) {
  describe(`the planted mess at ${scale}`, () => {
    let s: Started;
    before(async () => {
      s = await start(scale);
    });
    after(async () => {
      await s.close();
    });

    test('internal test accounts are flagged, pay like anyone in billing, and reach no fact', async () => {
      const flagged = await s.value('select count(*) from core.dim_customer where is_test');
      assert.equal(flagged, scale === 'full' ? 26 : 7);
      // Both ways of spotting one are needed: the email domain alone and the name alone each miss some.
      const byDomainOnly = await s.value("select count(*) from staging.stg_billing_customers where is_test and email_domain = 'tarnbeck.example' and not regexp_matches(company_name, '(^|\\s)(QA|Demo)(\\s|$)')");
      const byNameOnly = await s.value("select count(*) from staging.stg_billing_customers where is_test and email_domain <> 'tarnbeck.example'");
      assert.ok(byDomainOnly > 0 && byNameOnly > 0);
      // Left in, they would add to MRR.
      const theirs = await s.value("select sum(s.mrr) from core.subscription_state s join staging.stg_billing_customers b on b.customer_id = s.customer_id where b.is_test and s.valid_from <= date '2026-10-28' and date '2026-10-28' < s.valid_to");
      assert.ok(theirs > 0);
      for (const fact of ['mart.fact_mrr_monthly', 'mart.fact_usage_weekly', 'core.fact_invoice', 'core.fact_opportunity_event', 'core.fact_trial', 'core.fact_ticket']) {
        const inFact = await s.value(`select count(*) from ${fact} f join core.dim_customer c on c.customer_key = f.customer_key where c.is_test`);
        assert.equal(inFact, 0, fact);
      }
      // Their workspaces are in the usage export, which is part of why the product tool counts more customers.
      const used = await s.value('select count(distinct u.workspace_id) from staging.stg_usage_daily u join staging.stg_billing_customers b on b.workspace_id = u.workspace_id where b.is_test');
      assert.ok(used > 0);
    });

    test('CRM accounts are tied to billing customers by all four rules, in the order they are trusted', async () => {
      const methods = await s.rows("select match_method, count(*) as n from core.xref_customer where source = 'crm' group by match_method order by match_method");
      const by = Object.fromEntries(methods.map((row) => [String(row.match_method), Number(row.n)]));
      for (const method of ['finance matching tab', 'billing id in the CRM', 'website and email domain', 'name and country', 'not in billing']) assert.ok(by[method] > 0, method);
      // Finance's tab wins even where the CRM carries an id of its own.
      const overruled = await s.value(
        "select count(*) from core.xref_customer x join staging.stg_customer_map m on m.crm_account_id = x.source_id join staging.stg_billing_customers b on b.customer_id = m.billing_customer_id where x.source = 'crm' and x.match_method <> 'finance matching tab'",
      );
      assert.equal(overruled, 0);
      // A billing id typed wrong in the CRM matches nothing, and the account is still placed by another rule.
      const mistyped = await s.rows(
        "select x.match_method from staging.stg_crm_accounts a join core.xref_customer x on x.source = 'crm' and x.source_id = a.account_id where a.billing_customer_id is not null and a.billing_customer_id not in (select customer_id from staging.stg_billing_customers)",
      );
      if (scale === 'full') assert.ok(mistyped.length > 0);
      for (const row of mistyped) assert.notEqual(row.match_method, 'billing id in the CRM');
      // The row on the matching tab with an id that does not exist is ignored, not loaded as a match.
      const strays = await s.value('select count(*) from staging.stg_customer_map where billing_customer_id not in (select customer_id from staging.stg_billing_customers)');
      assert.equal(strays, 1);
    });

    test('every paying customer in billing has a CRM account matched to it, bar the few nobody can place', async () => {
      const paying = await s.value('select count(distinct x.customer_key) from core.subscription_state s join core.xref_customer x on x.source = \'billing\' and x.source_id = s.customer_id join core.dim_customer c on c.customer_key = x.customer_key where s.mrr > 0 and not c.is_test');
      const withAccount = await s.value(
        "select count(distinct x.customer_key) from core.subscription_state s join core.xref_customer x on x.source = 'billing' and x.source_id = s.customer_id join core.xref_customer a on a.source = 'crm' and a.customer_key = x.customer_key join core.dim_customer c on c.customer_key = x.customer_key where s.mrr > 0 and not c.is_test",
      );
      const missing = paying - withAccount;
      assert.ok(missing >= 1 && missing <= (scale === 'full' ? 8 : 3), `${missing} of ${paying} have no CRM account matched`);
    });

    test('a company that signed up twice in billing is one customer with its subscriptions added together', async () => {
      const second = await s.rows("select customer_key, source_id from core.xref_customer where source = 'billing' and match_method = 'second signup on the same email domain' order by source_id");
      assert.equal(second.length, scale === 'full' ? 10 : 3);
      for (const row of second) {
        const perMonth = await s.value(`select max(n) from (select count(*) as n from mart.fact_mrr_monthly where customer_key = '${row.customer_key}' group by month_end)`);
        assert.equal(perMonth, 1);
      }
      // Where both sites pay, the company's MRR is the two subscriptions together.
      const both = await s.rows(
        `select x.customer_key, sum(st.mrr) as mrr, count(*) as subs from core.subscription_state st join core.xref_customer x on x.source = 'billing' and x.source_id = st.customer_id
         where st.valid_from <= date '2026-10-28' and date '2026-10-28' < st.valid_to and st.mrr > 0 group by x.customer_key having count(*) > 1 order by x.customer_key`,
      );
      assert.ok(both.length > 0);
      for (const row of both) {
        const inFact = await s.value(`select mrr from mart.fact_mrr_monthly where customer_key = '${row.customer_key}' and month_end = date '2026-10-28'`);
        assert.equal(inFact, row.mrr);
      }
    });

    test('duplicate CRM accounts collapse to one company', async () => {
      const accounts = await s.value("select count(*) from core.xref_customer where source = 'crm'");
      const companies = await s.value("select count(distinct customer_key) from core.xref_customer where source = 'crm'");
      assert.ok(accounts > companies);
      const names = await s.value('select count(*) - count(distinct customer_name) from core.dim_customer');
      assert.equal(names, 0);
    });

    test('a sale refunded in full within 14 days never counts', async () => {
      const refunded = await s.rows('select customer_id from core.refunded_sale order by customer_id');
      assert.equal(refunded.length, scale === 'full' ? 12 : 3);
      const list = refunded.map((row) => `'${row.customer_id}'`).join(', ');
      assert.equal(await s.value(`select count(*) from mart.fact_mrr_monthly f join core.xref_customer x on x.customer_key = f.customer_key where x.source = 'billing' and x.source_id in (${list})`), 0);
      assert.equal(await s.value(`select count(*) from core.fact_trial t join staging.stg_subscription_events e on e.subscription_id = t.subscription_id where e.customer_id in (${list}) and t.converted_30d`), 0);
      // The invoice and its credit note both stay in what was invoiced, and cancel out.
      assert.equal(await s.value(`select sum(amount) from staging.stg_invoices where customer_id in (${list})`), 0);
      // A partial refund to a customer who stays is not one of these.
      const goodwill = await s.value("select count(*) from staging.stg_invoices where invoice_reason = 'Refund' and customer_id not in (select customer_id from core.refunded_sale)");
      if (scale === 'full') assert.ok(goodwill > 0);
    });

    test('notice of a cancellation ends nothing, and some who gave notice stayed', async () => {
      const notices = await s.value("select count(*) from staging.stg_subscription_events where event_type = 'cancel_scheduled'");
      assert.ok(notices > 0);
      const stillPaying = await s.value(
        "select count(*) from staging.stg_subscription_events e join core.subscription_state st on st.subscription_id = e.subscription_id and st.valid_from = e.booked_date where e.event_type = 'cancel_scheduled' and st.mrr > 0",
      );
      assert.ok(stillPaying > 0);
      const stayed = await s.value(
        "select count(*) from staging.stg_subscription_events e where e.event_type = 'cancel_scheduled' and not exists (select 1 from staging.stg_subscription_events c where c.subscription_id = e.subscription_id and c.event_type = 'cancelled' and c.effective_at > e.effective_at)",
      );
      assert.ok(stayed > 0);
    });

    test('a billing event typed in late counts from the day it was typed', async () => {
      const late = await s.rows('select effective_date, recorded_date, booked_date from staging.stg_subscription_events where booked_date <> effective_date order by event_id');
      assert.ok(late.length > 0);
      for (const row of late) {
        assert.equal(row.booked_date, row.recorded_date);
        assert.ok(String(row.recorded_date).slice(0, 7) > String(row.effective_date).slice(0, 7));
      }
      // An event recorded in its own month keeps its effective day.
      assert.equal(await s.value("select count(*) from staging.stg_subscription_events where date_trunc('month', recorded_date) = date_trunc('month', effective_date) and booked_date <> effective_date"), 0);
    });

    test('yearly plans are invoiced up front and spread over twelve months in MRR', async () => {
      const yearly = await s.rows(
        `select i.amount, st.mrr from staging.stg_invoices i join core.subscription_state st on st.subscription_id = i.subscription_id and st.valid_from <= i.invoice_date and i.invoice_date < st.valid_to
         where i.invoice_reason = 'Renewal' and st.billing_term = 'Billed yearly' order by i.invoice_id limit 50`,
      );
      assert.ok(yearly.length > 0);
      for (const row of yearly) assert.ok(Math.abs(Number(row.amount) - Number(row.mrr) * 12) < 0.06, JSON.stringify(row));
      // The check that ties invoices to subscriptions has plenty to look at.
      assert.ok((await s.value("select count(*) from staging.stg_invoices where invoice_reason in ('New subscription', 'Renewal')")) > (scale === 'full' ? 5000 : 1200));
      // Changes part way through a period come as a credit and a charge, and one-off fees have no plan.
      assert.ok((await s.value("select count(*) from staging.stg_invoices where invoice_reason = 'Mid-period change' and amount < 0")) > 0);
      assert.ok((await s.value("select count(*) from core.fact_invoice where plan_key = 'none' and invoice_reason = 'One-off fee'")) > 0);
      // Voided invoices are in the export and not in the models.
      assert.ok((await s.value("select count(*) from src.billing__invoices where status = 'void'")) > 0);
      assert.equal(await s.value("select count(*) from core.fact_invoice f join src.billing__invoices i on i.invoice_id = f.invoice_id where i.status = 'void'"), 0);
    });

    test('a discount running out shows as a price increase, in months with no change to the price list', async () => {
      const spring = await s.value("select count(*) from mart.fact_mrr_monthly where movement_type = 'Price increase' and month_end between date '2026-01-31' and date '2026-05-31'");
      assert.ok(spring > 0);
    });

    test('tickets and deals that match no company are kept, under Unmatched', async () => {
      const tickets = await s.value("select count(*) from core.fact_ticket where customer_key = 'unmatched'");
      assert.ok(tickets > 0);
      // Every ticket that did not come from Tarnbeck itself is in the fact.
      const expected = await s.value(
        `select count(*) from staging.stg_tickets t where not t.is_internal and not exists (
           select 1 from staging.stg_billing_customers b where b.workspace_id = t.workspace_id and b.is_test)`,
      );
      assert.equal(await s.value('select count(*) from core.fact_ticket'), expected);
      // Tickets with no workspace on them are still placed by the sender's domain.
      const byDomain = await s.value("select count(*) from core.fact_ticket f join staging.stg_tickets t on t.ticket_id = f.ticket_id where t.workspace_id is null and f.customer_key <> 'unmatched'");
      assert.ok(byDomain > 0);
      if (scale === 'full') assert.ok((await s.value("select count(*) from core.fact_opportunity_event where customer_key = 'unmatched'")) > 0);
      // Pipeline is whole whichever way it is split: a deal with no amount is counted and adds nothing.
      assert.equal(await s.value("select count(*) from core.fact_opportunity_event where event_type = 'Created'"), await s.value('select count(*) from staging.stg_crm_opportunities'));
      assert.ok((await s.value('select count(*) from staging.stg_crm_opportunities where amount is null')) > 0);
      assert.equal(await s.value("select sum(amount) from core.fact_opportunity_event where event_type = 'Created'"), await s.value('select sum(amount) from staging.stg_crm_opportunities'));
    });

    test('the four old customer counts are rebuilt beside the agreed one, and each is off for its own reason', async () => {
      const counts = await s.split('customers_by_rule', 'counting_rule');
      const agreed = counts['Platform: paying companies'];
      assert.equal(agreed, await s.measure('paying_customers'));
      assert.ok(counts['Billing dashboard: test accounts included'] > agreed);
      assert.ok(counts['CRM: closed-won accounts only'] < agreed / 3);
      assert.ok(counts['Product tool: workspaces and trials'] > agreed);
      assert.ok(counts['Finance sheet: invoiced in 12 months'] > agreed);
      // The billing dashboard is over by exactly the test accounts, the second signups and the refunded sales paying that day.
      const extra = await s.value(
        `select count(*) from core.subscription_state st join staging.stg_billing_customers b on b.customer_id = st.customer_id
         join core.xref_customer x on x.source = 'billing' and x.source_id = st.customer_id
         where st.valid_from <= date '2026-10-28' and date '2026-10-28' < st.valid_to and st.mrr > 0
           and (b.is_test or st.customer_id in (select customer_id from core.refunded_sale) or exists (
             select 1 from core.subscription_state o join core.xref_customer ox on ox.source = 'billing' and ox.source_id = o.customer_id
             where ox.customer_key = x.customer_key and o.customer_id < st.customer_id and o.valid_from <= date '2026-10-28' and date '2026-10-28' < o.valid_to and o.mrr > 0))`,
      );
      assert.equal(counts['Billing dashboard: test accounts included'] - agreed, extra);
    });
  });
}

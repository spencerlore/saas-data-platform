// The three things that happen in 2026, at the figures the design gives.
//
// Tolerances, at the full size: counts that are planted are exact; money is within 10% of the design's
// round figure unless a test says otherwise; retention is within 1.5 points, and within 0.6 points on the
// two month ends the alert turns on. The small size plants fixed counts and is checked on those and on
// the direction of each move.
//
// What the question box says about each one is asserted twice: through queries (which value moved, and by
// how much of the total) and in the words of the answer, which names that value first.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { Q2, Q3, near, start } from './start.ts';
import type { Started } from './start.ts';

const month = (m: string): { from: string; to: string } => {
  const last = m === '02' ? '28' : ['04', '06', '09', '11'].includes(m) ? '30' : '31';
  return { from: `2026-${m}-01`, to: `2026-${m}-${last}` };
};
const pct = (x: number | null): number => Math.round((x ?? 0) * 1000) / 10;
/** The value with the biggest change between two splits, and the share of the whole change it accounts for. */
function mover(before: Record<string, number>, after: Record<string, number>): { value: string; change: number; share: number } {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const total = keys.reduce((sum, k) => sum + (after[k] ?? 0) - (before[k] ?? 0), 0);
  const [value] = keys.sort((a, b) => Math.abs((after[b] ?? 0) - (before[b] ?? 0)) - Math.abs((after[a] ?? 0) - (before[a] ?? 0)));
  const change = (after[value] ?? 0) - (before[value] ?? 0);
  return { value, change, share: change / total };
}
const crewMonthly = "plan_key = 'crew' and billing_term = 'Billed monthly'";

describe('the stories at the full size', () => {
  let s: Started;
  before(async () => {
    s = await start('full');
  });
  after(async () => {
    await s.close();
  });

  // ---------------------------------------------------------------------------------------------- where the business stands

  test('the headline: about USD 3.4M of ARR from about 570 paying customers', async () => {
    assert.ok(near((await s.measure('arr')) as number, 3_400_000, 0.03));
    assert.ok(near((await s.measure('paying_customers')) as number, 570, 0.03));
  });

  test('the four rival customer counts come out of the data near the figures the board was given', async () => {
    const counts = await s.split('customers_by_rule', 'counting_rule');
    assert.ok(near(counts['Platform: paying companies'], 570, 0.03), `platform ${counts['Platform: paying companies']}`);
    assert.ok(near(counts['Billing dashboard: test accounts included'], 604, 0.03), `billing ${counts['Billing dashboard: test accounts included']}`);
    assert.ok(near(counts['CRM: closed-won accounts only'], 148, 0.03), `crm ${counts['CRM: closed-won accounts only']}`);
    assert.ok(near(counts['Product tool: workspaces and trials'], 655, 0.07), `product ${counts['Product tool: workspaces and trials']}`);
    assert.ok(near(counts['Finance sheet: invoiced in 12 months'], 718, 0.03), `finance ${counts['Finance sheet: invoiced in 12 months']}`);
  });

  // ---------------------------------------------------------------------------------------------- A. the Crew price rise

  test('A. Crew on monthly billing stood at about 230 customers and USD 72k of MRR on 30 June', async () => {
    const rows = await s.rows(`select count(*) filter (where mrr > 0) as customers, sum(mrr) as mrr from mart.fact_mrr_monthly where month_end = date '2026-06-30' and ${crewMonthly}`);
    assert.ok(near(Number(rows[0].customers), 230, 0.05), String(rows[0].customers));
    assert.ok(near(Number(rows[0].mrr), 72_000, 0.08), String(rows[0].mrr));
  });

  test('A. it loses 7 customers a month to June, then 16, 17 and 12', async () => {
    const rows = await s.rows(`select month(month_end) as month, count(*) as lost from mart.fact_mrr_monthly where movement_type = 'Cancelled' and ${crewMonthly} and month_end between date '2026-04-30' and date '2026-09-30' group by 1 order by 1`);
    assert.deepEqual(rows.map((r) => Number(r.lost)), [7, 7, 7, 16, 17, 12]);
    // The price list carries the rise, and every Crew subscription on monthly billing is on the new price by the end of July.
    assert.equal(await s.value("select unit_amount from staging.stg_price_list where plan_code = 'crew' and billing_interval = 'month' and effective_from = date '2026-07-01'"), 49);
    assert.equal(await s.value("select count(*) from core.subscription_state where plan_key = 'crew' and billing_term = 'Billed monthly' and mrr > 0 and unit_price < 49 and valid_from <= date '2026-07-31' and date '2026-07-31' < valid_to"), 0);
  });

  test('A. MRR lost to cancellations: Crew about 7k then 17k, the other plans about 5k in both quarters', async () => {
    const q2 = await s.split('churned_mrr', 'plan', Q2);
    const q3 = await s.split('churned_mrr', 'plan', Q3);
    assert.ok(near(q2.Crew, 7_000, 0.1), `Crew Q2 ${q2.Crew}`);
    assert.ok(near(q3.Crew, 17_000, 0.1), `Crew Q3 ${q3.Crew}`);
    const others = (split: Record<string, number>): number => Object.entries(split).filter(([plan]) => plan !== 'Crew').reduce((sum, [, v]) => sum + v, 0);
    assert.ok(near(others(q2), 5_000, 0.25), `others Q2 ${others(q2)}`);
    assert.ok(near(others(q3), 5_000, 0.25), `others Q3 ${others(q3)}`);
    assert.ok(near((await s.measure('churned_mrr', Q2)) as number, 12_000, 0.1));
    assert.ok(near((await s.measure('churned_mrr', Q3)) as number, 22_000, 0.1));
  });

  test('A. Too expensive goes from about 1k to about 9k while Payment failed stays flat', async () => {
    const q2 = await s.split('churned_mrr', 'churn_reason', Q2);
    const q3 = await s.split('churned_mrr', 'churn_reason', Q3);
    assert.ok(near(q2['Too expensive'], 1_000, 0.15), String(q2['Too expensive']));
    assert.ok(near(q3['Too expensive'], 9_000, 0.1), String(q3['Too expensive']));
    assert.ok(Math.abs(q3['Payment failed'] - q2['Payment failed']) < 400);
  });

  test('A. Crew downgrades go from about 1.5k to about 5k, and the July price increase is about 17k', async () => {
    const downgrades = async (from: string, to: string): Promise<number> =>
      s.value(`select -sum(f.mrr_delta) from mart.fact_mrr_monthly f join mart.fact_mrr_monthly p on p.customer_key = f.customer_key and p.month_end = last_day(f.month_end - interval 1 month)
               where f.movement_type = 'Downgrade' and p.plan_key = 'crew' and f.month_end between date '${from}' and date '${to}'`);
    assert.ok(near(await downgrades(Q2.from, Q2.to), 1_500, 0.25));
    assert.ok(near(await downgrades(Q3.from, Q3.to), 5_000, 0.15));
    const july = await s.split('mrr_change', 'movement', month('07'));
    assert.ok(near(july['Price increase'], 17_000, 0.1), String(july['Price increase']));
  });

  test('A. net retention looks fine (103% in June, 104% in September) while gross retention falls from 85% to 80.5%', async () => {
    assert.ok(Math.abs(pct(await s.measure('nrr', month('06'))) - 103) <= 1.5);
    assert.ok(Math.abs(pct(await s.measure('nrr', month('09'))) - 104) <= 1.5);
    assert.ok(Math.abs(pct(await s.measure('grr', month('06'))) - 85) <= 1.5);
    const september = (await s.measure('grr', month('09'))) as number;
    assert.ok(Math.abs(pct(september) - 80.5) <= 0.6 && september >= 0.8, String(september));
  });

  test('A. the answer to "Why did cancelled revenue go up last quarter?": Crew accounts for nearly all of the rise', async () => {
    const plan = mover(await s.split('churned_mrr', 'plan', Q2), await s.split('churned_mrr', 'plan', Q3));
    assert.equal(plan.value, 'Crew');
    assert.ok(plan.share >= 0.85 && plan.share <= 1.05, String(plan.share));
    const reason = mover(await s.split('churned_mrr', 'churn_reason', Q2), await s.split('churned_mrr', 'churn_reason', Q3));
    assert.equal(reason.value, 'Too expensive');
    assert.ok(reason.share >= 0.5);
    const turn = await s.platform.ask('Why did cancelled revenue go up last quarter?');
    assert.equal(turn.answer.kind, 'drivers');
    assert.deepEqual(turn.answer.query?.measures, ['churned_mrr']);
    assert.deepEqual(turn.answer.query?.time, Q3);
    assert.match(
      turn.answer.text,
      /^MRR lost to cancellations rose \$\d+\.\dK \(\d+\.\d%\), from \$1[12]\.\dK in Q2 2026 to \$2[123]\.\dK in Q3 2026\. By plan, Crew accounts for \$(9|10)\.\dK of it\. By billing term it is Billed monthly, up \$\d+\.\dK; by sales motion, Self-serve, up \$\d+\.\dK\.$/,
    );
    // The chart is the plans, Crew first.
    assert.equal(turn.answer.tile?.kind, 'bar');
    assert.deepEqual(turn.answer.query?.dimensions, ['plan']);
    assert.equal(turn.answer.result?.rows[0].plan, 'Crew');
    assert.equal(turn.answer.sources[0].title, 'Interview: Dermot Vasko, head of customer success: Crew price letter');
  });

  // ---------------------------------------------------------------------------------------------- B. outbound

  test('B. outbound pipeline goes from 0.5M to 1.2M and the total from 2.0M to 2.7M', async () => {
    const q2 = await s.split('pipeline_created', 'lead_source', Q2);
    const q3 = await s.split('pipeline_created', 'lead_source', Q3);
    assert.ok(near(q2.Outbound, 500_000, 0.02));
    assert.ok(near(q3.Outbound, 1_200_000, 0.02));
    assert.ok(near((await s.measure('pipeline_created', Q2)) as number, 2_000_000, 0.02));
    assert.ok(near((await s.measure('pipeline_created', Q3)) as number, 2_700_000, 0.02));
  });

  test('B. the other sources close 72 deals a quarter and win 24; outbound closes 6 and wins none, then 57 and wins 5', async () => {
    for (const [quarter, outbound] of [[Q2, { won: 0, lost: 6 }], [Q3, { won: 5, lost: 52 }]] as const) {
      const won = await s.split('deals_won', 'lead_source', quarter);
      const lost = await s.split('deals_lost', 'lead_source', quarter);
      assert.deepEqual({ won: won.Outbound, lost: lost.Outbound }, outbound);
      const others = (split: Record<string, number>): number => Object.entries(split).filter(([source]) => source !== 'Outbound').reduce((sum, [, v]) => sum + v, 0);
      assert.deepEqual([others(won), others(lost)], [24, 48]);
    }
    assert.equal(await s.measure('deals_lost', Q2), 54);
    assert.equal(await s.measure('deals_lost', Q3), 100);
    assert.equal(pct(await s.measure('win_rate', Q2)), 30.8);
    assert.equal(pct(await s.measure('win_rate', Q3)), 22.5);
  });

  test('B. the two outbound reps started on 4 May, and their lost deals go within weeks', async () => {
    const reps = await s.rows("select sales_rep, min(event_date) as first_deal, count(*) as deals from core.fact_opportunity_event where event_type = 'Created' and sales_rep in ('Kasimir Orlund', 'Yusra Feldhane') group by sales_rep order by sales_rep");
    assert.deepEqual(reps.map((r) => r.sales_rep), ['Kasimir Orlund', 'Yusra Feldhane']);
    for (const rep of reps) assert.ok(String(rep.first_deal) >= '2026-05-04' && String(rep.first_deal) <= '2026-05-15');
    assert.equal(await s.value("select count(distinct sales_rep) from core.fact_opportunity_event"), 7);
    // They open four outbound deals in five, and every deal they own is an outbound one.
    const theirs = await s.value("select avg(case when sales_rep in ('Kasimir Orlund', 'Yusra Feldhane') then 1.0 else 0.0 end) from core.fact_opportunity_event where event_type = 'Created' and lead_source = 'Outbound' and event_date >= date '2026-05-04'");
    assert.ok(theirs > 0.75 && theirs < 0.95, String(theirs));
    assert.equal(await s.value("select count(*) from core.fact_opportunity_event where sales_rep in ('Kasimir Orlund', 'Yusra Feldhane') and lead_source <> 'Outbound'"), 0);
    // Neither of them lost half of the extra deals alone: it is the lead source that explains the rise, not a rep.
    const q2 = await s.split('deals_lost', 'sales_rep', Q2);
    const q3 = await s.split('deals_lost', 'sales_rep', Q3);
    for (const rep of ['Kasimir Orlund', 'Yusra Feldhane']) assert.ok((q3[rep] - q2[rep]) / 46 < 0.45, rep);
    const days = await s.value("select median(date_diff('day', created_date, closed_date)) from staging.stg_crm_opportunities where lead_source = 'Outbound' and outcome = 'Lost' and closed_date between date '2026-07-01' and date '2026-09-30'");
    assert.ok(days >= 20 && days <= 45, String(days));
  });

  test('B. the answer to "Why did we lose more deals last quarter?": outbound accounts for all 46', async () => {
    const q2 = await s.split('deals_lost', 'lead_source', Q2);
    const q3 = await s.split('deals_lost', 'lead_source', Q3);
    const source = mover(q2, q3);
    assert.deepEqual([source.value, source.change, source.share], ['Outbound', 46, 1]);
    for (const other of ['Inbound', 'Referral', 'Partner', 'Trade show']) assert.equal(q3[other], q2[other], other);
    const turn = await s.platform.ask('Why did we lose more deals last quarter?');
    assert.equal(turn.answer.kind, 'drivers');
    assert.equal(turn.answer.text, 'Deals lost rose 46 (85.2%), from 54 in Q2 2026 to 100 in Q3 2026. By lead source, Outbound accounts for all of it. By deal type it is New deal, up 52; by sales motion, Sales-led, up 46.');
    assert.equal(turn.answer.result?.rows[0].lead_source, 'Outbound');
    assert.equal(turn.answer.sources[0].title, 'Interview: Marisol Quennell, head of sales: Outbound hires');
    // The follow-up the design offers: outbound wins 9% and the rest win a third.
    const byWon = await s.split('deals_won', 'lead_source', Q3);
    assert.equal(pct(byWon.Outbound / (byWon.Outbound + q3.Outbound)), 8.8);
    const next = await s.platform.ask('Win rate by lead source last quarter');
    const rates = Object.fromEntries((next.answer.result?.rows ?? []).map((row) => [String(row.lead_source), pct(row.win_rate as number)]));
    assert.equal(rates.Outbound, 8.8);
    for (const other of ['Inbound', 'Referral', 'Partner', 'Trade show']) assert.ok(rates[other] >= 30 && rates[other] <= 38, `${other} ${rates[other]}`);
  });

  // ---------------------------------------------------------------------------------------------- C. the mobile release

  test('C. tickets go from about 250 in August to about 410 in September, Mobile sync from 28 to 185', async () => {
    const august = await s.split('tickets', 'ticket_category', month('08'));
    const september = await s.split('tickets', 'ticket_category', month('09'));
    assert.ok(near((await s.measure('tickets', month('08'))) as number, 250, 0.04));
    assert.ok(near((await s.measure('tickets', month('09'))) as number, 410, 0.04));
    assert.ok(Math.abs(august['Mobile sync'] - 28) <= 3, String(august['Mobile sync']));
    assert.ok(near(september['Mobile sync'], 185, 0.04), String(september['Mobile sync']));
    // Most of September's sync tickets were opened while the release was broken, 8 to 29 September.
    const during = await s.value("select count(*) from core.fact_ticket where ticket_category = 'Mobile sync' and opened_date between date '2026-09-08' and date '2026-09-29'");
    assert.ok(during / september['Mobile sync'] > 0.85);
  });

  test('C. mobile app use falls from 62% to 44% of active customers in the weeks of 14 and 21 September and is back at 60% by 12 October', async () => {
    const week = async (start: string): Promise<number> => pct((await s.split('feature_adoption', 'feature', { from: start, to: start }))['Mobile app']);
    for (const before of ['2026-08-17', '2026-08-24', '2026-08-31']) assert.ok(Math.abs((await week(before)) - 62) <= 3, before);
    for (const broken of ['2026-09-14', '2026-09-21']) assert.ok(Math.abs((await week(broken)) - 44) <= 2.5, broken);
    assert.ok(Math.abs((await week('2026-10-12')) - 60) <= 3);
    // The other features do not move with it.
    const schedules = async (start: string): Promise<number> => pct((await s.split('feature_adoption', 'feature', { from: start, to: start }))['Preventive schedules']);
    assert.ok(Math.abs((await schedules('2026-09-14')) - (await schedules('2026-08-24'))) <= 4);
  });

  test('C. the answer to "Why did support tickets jump last month?": up about 160, nearly all Mobile sync', async () => {
    const topic = mover(await s.split('tickets', 'ticket_category', month('08')), await s.split('tickets', 'ticket_category', month('09')));
    assert.equal(topic.value, 'Mobile sync');
    assert.ok(topic.share >= 0.9 && topic.share <= 1.02, String(topic.share));
    const rise = ((await s.measure('tickets', month('09'))) as number) - ((await s.measure('tickets', month('08'))) as number);
    assert.ok(near(rise, 160, 0.06), String(rise));
    const turn = await s.platform.ask('Why did support tickets jump last month?');
    assert.equal(turn.answer.kind, 'drivers');
    assert.match(turn.answer.text, /^Support tickets rose 1\d\d \(6\d\.\d%\), from 2\d\d in Aug 2026 to 4\d\d in Sep 2026\. By ticket topic, Mobile sync accounts for 1\d\d of it\./);
    assert.equal(turn.answer.result?.rows[0].ticket_category, 'Mobile sync');
    assert.equal(turn.answer.sources[0].title, 'Interview: Ifeoma Lindqvist, head of product: Mobile release 4.2');
  });

  // ---------------------------------------------------------------------------------------------- the alerts and what comes after the first day

  test('three alerts are waiting on the first day: cancellations for finance, tickets for customer success, win rate for sales', () => {
    assert.deepEqual(s.report.alerts.map((a) => `${a.rule} ${a.notify} ${a.severity}`), ['cancellations-up finance warning', 'tickets-up cs warning', 'win-rate-low sales warning']);
    const [cancellations, tickets, winRate] = s.report.alerts;
    assert.match(
      cancellations.text,
      /^MRR lost to cancellations rose 9\d% last quarter: \$2\d\.\dK against \$1\d\.\dK the quarter before\. The alert is set for a rise of more than 50%\. Too expensive accounts for \$\d\.\dK of the \$1\d\.\dK rise\. By plan it is Crew, up \$\d+\.\dK\.$/,
    );
    assert.match(tickets.text, /^Support tickets rose 6\d% last month: 4\d\d against 2\d\d the month before\. The alert is set for a rise of more than 30%\. Mobile sync accounts for 1\d\d of the 1\d\d rise\.$/);
    assert.equal(winRate.text, 'Win rate was 22.5% last quarter, under the alert line of 25.0%.');
  });

  test('when October closes: gross retention is about 79%, 11 more Crew customers have gone, and tickets are back to about 265', async () => {
    await s.runTo('2026-11-01');
    const october = (await s.measure('grr', month('10'))) as number;
    assert.ok(Math.abs(pct(october) - 79) <= 0.6 && october < 0.8, String(october));
    assert.equal(await s.value(`select count(*) from mart.fact_mrr_monthly where movement_type = 'Cancelled' and ${crewMonthly} and month_end = date '2026-10-31'`), 11);
    const tickets = await s.split('tickets', 'ticket_category', month('10'));
    assert.ok(near((await s.measure('tickets', month('10'))) as number, 265, 0.04));
    assert.ok(Math.abs(tickets['Mobile sync'] - 40) <= 3);
  });
});

describe('the stories at the small size', () => {
  let s: Started;
  before(async () => {
    s = await start('small');
  });
  after(async () => {
    await s.close();
  });

  test('a quarter of the customers', async () => {
    assert.ok(near((await s.measure('paying_customers')) as number, 570 / 4, 0.15));
    const counts = await s.split('customers_by_rule', 'counting_rule');
    assert.ok(counts['CRM: closed-won accounts only'] < counts['Platform: paying companies']);
    assert.ok(counts['Platform: paying companies'] < counts['Billing dashboard: test accounts included']);
    assert.ok(counts['Billing dashboard: test accounts included'] < counts['Product tool: workspaces and trials']);
    assert.ok(counts['Product tool: workspaces and trials'] < counts['Finance sheet: invoiced in 12 months']);
  });

  test('A. Crew on monthly billing loses 5 customers in the second quarter and 12 in the third', async () => {
    const rows = await s.rows(`select quarter(month_end) as quarter, count(*) as lost from mart.fact_mrr_monthly where movement_type = 'Cancelled' and ${crewMonthly} and month_end between date '2026-04-30' and date '2026-09-30' group by 1 order by 1`);
    assert.deepEqual(rows.map((r) => Number(r.lost)), [5, 12]);
    const plan = mover(await s.split('churned_mrr', 'plan', Q2), await s.split('churned_mrr', 'plan', Q3));
    assert.equal(plan.value, 'Crew');
    assert.ok(plan.share >= 0.85);
    assert.equal(mover(await s.split('churned_mrr', 'churn_reason', Q2), await s.split('churned_mrr', 'churn_reason', Q3)).value, 'Too expensive');
    // Net retention holds near 100% while gross retention falls by more than five points over the quarter.
    assert.ok(((await s.measure('nrr', month('09'))) as number) >= 1);
    assert.ok(pct(await s.measure('grr', month('06'))) - pct(await s.measure('grr', month('09'))) >= 5);
  });

  test('B. outbound closes 14 deals in the third quarter and wins 1; deals lost go from 14 to 25', async () => {
    const won = await s.split('deals_won', 'lead_source', Q3);
    const lost = await s.split('deals_lost', 'lead_source', Q3);
    assert.deepEqual([won.Outbound, lost.Outbound], [1, 13]);
    assert.equal(await s.measure('deals_lost', Q2), 14);
    assert.equal(await s.measure('deals_lost', Q3), 25);
    const source = mover(await s.split('deals_lost', 'lead_source', Q2), lost);
    assert.deepEqual([source.value, source.change, source.share], ['Outbound', 11, 1]);
    assert.ok(((await s.measure('win_rate', Q3)) as number) < 0.25);
    assert.ok(((await s.measure('win_rate', Q2)) as number) >= 0.25);
  });

  test('C. tickets jump by more than half in September, nearly all of it Mobile sync, and app use dips while sync is broken', async () => {
    const august = await s.split('tickets', 'ticket_category', month('08'));
    const september = await s.split('tickets', 'ticket_category', month('09'));
    const topic = mover(august, september);
    assert.equal(topic.value, 'Mobile sync');
    assert.ok(topic.share >= 0.9);
    assert.ok(((await s.measure('tickets', month('09'))) as number) / ((await s.measure('tickets', month('08'))) as number) > 1.5);
    const week = async (start: string): Promise<number> => pct((await s.split('feature_adoption', 'feature', { from: start, to: start }))['Mobile app']);
    assert.ok((await week('2026-08-24')) - (await week('2026-09-14')) >= 10);
    assert.ok((await week('2026-10-12')) - (await week('2026-09-21')) >= 10);
  });

  test('the same three alerts wait on the first day, and each why question is answered from the right note', async () => {
    assert.deepEqual(s.report.alerts.map((a) => a.rule), ['cancellations-up', 'tickets-up', 'win-rate-low']);
    const expected: [string, string][] = [
      ['Why did cancelled revenue go up last quarter?', 'Crew price letter'],
      ['Why did we lose more deals last quarter?', 'Outbound hires'],
      ['Why did support tickets jump last month?', 'Mobile release 4.2'],
    ];
    for (const [question, heading] of expected) {
      const turn = await s.platform.ask(question);
      assert.equal(turn.answer.kind, 'drivers', question);
      assert.ok(turn.answer.sources[0].title.endsWith(`: ${heading}`), `${question}: ${turn.answer.sources[0].title}`);
      assert.doesNotMatch(turn.answer.text, /could not match/);
    }
    // And each names the plan, the lead source and the ticket topic before anything else.
    const said = async (question: string): Promise<string> => (await s.platform.ask(question)).answer.text;
    assert.match(await said(expected[0][0]), /Q3 2026\. By plan, Crew accounts for all of it\. By billing term it is Billed monthly, up \$\d\.\dK/);
    assert.match(await said(expected[1][0]), /^Deals lost rose 11 \(78\.6%\), from 14 in Q2 2026 to 25 in Q3 2026\. By lead source, Outbound accounts for all of it\./);
    assert.match(await said(expected[2][0]), /Sep 2026\. By ticket topic, Mobile sync accounts for (all|\d+) of it\./);
  });

  test('gross retention is at or above 80% for September and under it once October closes, so the alert waits for 1 November', async () => {
    assert.ok(((await s.measure('grr', month('09'))) as number) >= 0.8);
    const reports = await s.runTo('2026-11-01');
    assert.ok(((await s.measure('grr', month('10'))) as number) < 0.8);
    assert.deepEqual(reports.map((r) => r.alerts.map((a) => a.rule).join(',')), ['', '', '', 'retention-low']);
  });
});

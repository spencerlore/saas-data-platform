// Every day from the first export to the end of the calendar: the files load, the models build, the checks
// pass, and what the design schedules in that window arrives and shows in the numbers. Then the same days
// with the deliveries going wrong.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { weekday } from '../../platform/text.ts';
import type { Alert, Digest, RunReport } from '../../platform/types.ts';
import { start } from './start.ts';
import type { Started } from './start.ts';

for (const scale of ['small', 'full'] as const) {
  describe(`the calendar to its end at ${scale}`, () => {
    let s: Started;
    let reports: RunReport[];
    let september = 0;
    let wonUnmatched = 0;
    before(async () => {
      s = await start(scale);
      september = await s.value("select sum(mrr) from mart.fact_mrr_monthly where month_end = date '2026-09-30'");
      wonUnmatched = await unmatchedWonAccounts(s);
      reports = await s.runTo(s.project.info.calendar.end);
    });
    after(async () => {
      await s.close();
    });

    test('33 days run, one after the other, up to 30 November', () => {
      assert.equal(reports.length, 33);
      assert.equal(reports[0].day, '2026-10-29');
      assert.equal(reports[32].day, '2026-11-30');
      assert.equal(s.platform.today, '2026-11-30');
    });

    test('every file loads whole, every model builds and every check passes, every day', () => {
      for (const report of reports) {
        for (const load of report.loads) assert.equal(`${load.status} ${load.rowsRejected}`, 'loaded 0', `${report.day} ${load.file}: ${load.reason}`);
        const broken = report.steps.filter((step) => step.status === 'failed' || (step.kind === 'model' && step.status !== 'ok'));
        assert.deepEqual(broken, [], report.day);
        assert.deepEqual(report.tests.filter((t) => !t.passed).map((t) => t.name), [], report.day);
      }
    });

    test('the only alert in a clean run is gross retention dropping under 80% on the day October closes', () => {
      const raised: Alert[] = reports.flatMap((r) => r.alerts);
      assert.deepEqual(raised.map((a) => `${a.day} ${a.rule}`), ['2026-11-01 retention-low']);
      assert.equal(raised[0].notify, 'ceo');
      assert.match(raised[0].text, /^Revenue kept with upgrades left out \(GRR\) was 7[89]\.\d% at the end of last month, under the alert line of 80\.0%\.$/);
    });

    test('the monthly notes go out on 1 November and the weekly ones on each Monday', () => {
      const sent: Digest[] = reports.flatMap((r) => r.digests);
      assert.deepEqual(sent.filter((d) => d.rule.endsWith('-month')).map((d) => `${d.day} ${d.to}`), ['2026-11-01 ceo', '2026-11-01 finance']);
      const weekly = sent.filter((d) => d.rule.endsWith('-week'));
      assert.equal(weekly.length, 10);
      for (const note of weekly) assert.equal(weekday(note.day), 0, note.day);
      for (const note of sent) {
        assert.ok(note.lines.length >= 3, `${note.day} ${note.rule}`);
        // Every figure is there. The one exception is a week at the small size in which no deal was won:
        // the sales note then says bookings has no figure, where it means none.
        const quietWeek = scale === 'small' && note.rule === 'sales-week';
        for (const line of note.lines) if (!quietWeek) assert.doesNotMatch(line, /ha(s|ve) no figure/, `${note.day} ${note.rule}: ${line}`);
      }
      // The chief executive's note on 1 November carries the alert raised that morning.
      const board = sent.find((d) => d.rule === 'ceo-month') as Digest;
      assert.match(board.lines[board.lines.length - 1], /Gross retention under 80% \(1 Nov\)/);
    });

    test('October closes on 1 November: its movements appear and a November row opens', async () => {
      const october = await s.rows("select bool_and(is_closed_month) as closed, count(*) filter (where movement_type = 'Cancelled') as cancelled from mart.fact_mrr_monthly where month_end = date '2026-10-31'");
      assert.equal(october[0].closed, true);
      assert.ok(Number(october[0].cancelled) > 0);
      const open = await s.rows('select max(month_end) as month_end, bool_or(is_closed_month) as closed from mart.fact_mrr_monthly where month_end > date \'2026-10-31\'');
      assert.equal(open[0].month_end, '2026-11-30');
      assert.equal(open[0].closed, false);
    });

    test('a closed month does not move: September is to the cent what it was on the first day', async () => {
      const now = await s.value("select sum(mrr) from mart.fact_mrr_monthly where month_end = date '2026-09-30'");
      assert.equal(now, september);
      // Late entries did arrive in the window, so this is not true for want of trying.
      const late = await s.value("select count(*) from staging.stg_subscription_events where booked_date <> effective_date and recorded_date > date '2026-10-28'");
      assert.ok(late >= (scale === 'full' ? 1 : 0));
    });

    test('the Crew cancellations planned for the rest of October and for November arrive', async () => {
      const lost = await s.rows(
        "select month(effective_date) as month, count(*) as n from staging.stg_subscription_events where event_type = 'cancelled' and plan_code = 'crew' and billing_interval = 'month' and recorded_date > date '2026-10-28' group by 1 order by 1",
      );
      assert.ok(lost.some((row) => row.month === 11 && Number(row.n) >= (scale === 'full' ? 7 : 2)), JSON.stringify(lost));
      const october = await s.value("select count(*) from mart.fact_mrr_monthly where month_end = date '2026-10-31' and movement_type = 'Cancelled' and plan_key = 'crew' and billing_term = 'Billed monthly'");
      assert.equal(october, scale === 'full' ? 11 : 3);
    });

    test('finance settles the hard cases on 5 November and the matching follows', async () => {
      const arrived = reports.find((r) => r.day === '2026-11-05') as RunReport;
      assert.ok(arrived.loads.some((load) => load.table === 'customer_map' && load.status === 'loaded'));
      const after = await unmatchedWonAccounts(s);
      if (scale === 'full') {
        assert.equal(wonUnmatched, 2);
        assert.equal(after, 0);
      } else {
        assert.equal(after, 0);
      }
    });

    test('tickets, usage and deals keep arriving to the last day', async () => {
      assert.equal((await s.rows('select as_of from core.as_of'))[0].as_of, '2026-11-30');
      assert.ok((await s.value("select count(*) from core.fact_ticket where opened_date >= date '2026-11-01'")) > (scale === 'full' ? 200 : 50));
      assert.equal((await s.rows('select max(week_start) as w from mart.fact_usage_weekly'))[0].w, '2026-11-30');
      assert.ok((await s.value("select count(*) from core.fact_opportunity_event where event_date > date '2026-10-28'")) > (scale === 'full' ? 60 : 10));
    });

    test('the usage export sent each day three times and each day is counted once', async () => {
      const raw = await s.value('select count(*) from raw.product__usage_daily');
      const days = await s.value('select count(*) from (select distinct workspace_id, usage_date from raw.product__usage_daily)');
      const staged = await s.value('select count(*) from staging.stg_usage_daily');
      assert.ok(raw > days);
      assert.equal(staged, days);
      // Still the largest table, and still well inside what a browser is asked to hold.
      assert.ok(raw < 300_000, String(raw));
    });
  });
}

async function unmatchedWonAccounts(s: Started): Promise<number> {
  return s.value(
    "select count(distinct o.account_id) from staging.stg_crm_opportunities o join core.xref_customer x on x.source = 'crm' and x.source_id = o.account_id where o.outcome = 'Won' and x.match_method = 'not in billing' and o.closed_date <= date '2026-10-14'",
  );
}

describe('deliveries going wrong, on the days the page uses', () => {
  let clean: Started;
  let s: Started;
  let reports: RunReport[];
  before(async () => {
    clean = await start('small');
    await clean.runTo('2026-11-05');
    s = await start('small');
    reports = await s.runTo('2026-11-05', {
      '2026-10-29': [{ kind: 'duplicate', source: 'product', table: 'usage_daily' }],
      '2026-10-30': [{ kind: 'rename_column', source: 'crm', table: 'opportunities', column: 'amount', to: 'amount_usd' }],
      '2026-10-31': [{ kind: 'bad_values', source: 'product', table: 'usage_daily', column: 'active_users', share: 0.08 }],
      '2026-11-03': [{ kind: 'missing', source: 'support', table: 'tickets' }],
      '2026-11-04': [{ kind: 'missing', source: 'support', table: 'tickets' }],
    });
  });
  after(async () => {
    await clean.close();
    await s.close();
  });
  const on = (day: string): RunReport => reports.find((r) => r.day === day) as RunReport;

  test('29 October, the usage file arrives twice: the copy is skipped and nothing is counted twice', async () => {
    const loads = on('2026-10-29').loads.filter((load) => load.table === 'usage_daily');
    assert.deepEqual(loads.map((load) => load.status), ['loaded', 'skipped']);
    assert.equal(loads[1].reason, 'same file already loaded');
    const alert = on('2026-10-29').alerts.find((a) => a.rule === 'file-problems') as Alert;
    assert.equal(alert.severity, 'info');
    assert.match(alert.text, /has the same contents as .* so it was skipped\. Nothing was counted twice\./);
    const total = "select sum(work_orders_closed) from staging.stg_usage_daily where usage_date <= date '2026-10-29'";
    assert.equal(await s.value(total), await clean.value(total));
  });

  test('30 October, the deal amount column is renamed: the alert names the column', () => {
    // The amount is allowed to be empty, so the loader takes the file and reports the column. A renamed
    // column that the contract requires is refused outright: the next test.
    const load = on('2026-10-30').loads.find((l) => l.table === 'opportunities');
    assert.equal(load?.status, 'loaded');
    assert.match(load?.reason ?? '', /new column ignored: amount_usd; optional column missing, loaded as null: amount/);
    const alert = on('2026-10-30').alerts.find((a) => a.rule === 'file-problems') as Alert;
    assert.equal(alert.severity, 'warning');
    assert.equal(alert.notify, 'finance');
    assert.match(alert.text, /amount_usd/);
  });

  test('a renamed column the contract requires is quarantined, and the deals stand as they were', async () => {
    const other = await start('small');
    try {
      const before = await other.rows("select count(*) as deals, sum(amount) as amount from staging.stg_crm_opportunities");
      const [, second] = await other.runTo('2026-10-30', { '2026-10-30': [{ kind: 'rename_column', source: 'crm', table: 'opportunities', column: 'stage', to: 'deal_stage' }] });
      const load = second.loads.find((l) => l.table === 'opportunities');
      assert.equal(load?.status, 'quarantined');
      const alert = second.alerts.find((a) => a.rule === 'file-problems') as Alert;
      assert.equal(alert.severity, 'problem');
      assert.match(alert.text, /It has no stage column, which the crm\.opportunities contract requires\..*deal_stage.*Nothing from it reached the warehouse\./);
      assert.deepEqual(await other.rows("select count(*) as deals, sum(amount) as amount from staging.stg_crm_opportunities"), before);
      assert.deepEqual(second.tests.filter((t) => !t.passed), []);
    } finally {
      await other.close();
    }
  });

  test('31 October, one usage row in twelve cannot be read: the rest loads, and the next file puts it right', async () => {
    const load = on('2026-10-31').loads.find((l) => l.table === 'usage_daily');
    assert.equal(load?.status, 'loaded');
    assert.ok((load?.rowsRejected ?? 0) > 0);
    const alert = on('2026-10-31').alerts.find((a) => a.rule === 'file-problems') as Alert;
    assert.equal(alert.severity, 'warning');
    assert.match(alert.text, /broke the contract and (was|were) kept out/);
    assert.match(alert.text, /active_users is not a whole number/);
    // The export sends each day again for two more nights, so by 2 November nothing is missing.
    const usage = "select count(*) as n, sum(active_users) as users from staging.stg_usage_daily where usage_date <= date '2026-10-31'";
    assert.deepEqual(await s.rows(usage), await clean.rows(usage));
  });

  test('3 and 4 November, no ticket file: the freshness alert comes on the second day', () => {
    assert.equal(on('2026-11-03').alerts.filter((a) => a.rule === 'late-files').length, 0);
    const alert = on('2026-11-04').alerts.find((a) => a.rule === 'late-files') as Alert;
    assert.equal(alert.title, 'Source file late: support.tickets');
    assert.match(alert.text, /No usable support\.tickets file \(support desk\) has come in since 2 Nov 2026, 2 days ago\./);
    // When the desk sends again the missed tickets come with it.
    assert.equal(on('2026-11-05').alerts.filter((a) => a.rule === 'late-files').length, 0);
  });

  test('the checks pass on every one of those days', () => {
    for (const report of reports) assert.deepEqual(report.tests.filter((t) => !t.passed).map((t) => t.name), [], report.day);
  });
});

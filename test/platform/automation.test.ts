import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestDue, evaluateAlerts, wholePeriods, writeDigests } from '../../platform/automation.ts';
import { openNodeEngine } from '../../platform/engine-node.ts';
import { applyFaults } from '../../platform/faults.ts';
import { formatValue } from '../../platform/format.ts';
import { loadFiles, prepareWarehouse } from '../../platform/ingest.ts';
import { buildModels, runTests } from '../../platform/models.ts';
import { loadProject } from '../../platform/project.ts';
import { checkQuery, runQuery } from '../../platform/semantic.ts';
import { addDays, weekday } from '../../platform/text.ts';
import type { Alert, AlertRule, Digest, DigestRule, Engine, Fault, LoadRecord, Project, Result, Row, TestResult } from '../../platform/types.ts';
import { fixtureFiles, startedFixture } from './fixture.ts';

// ------------------------------------------------------------------------------------------------ a small daily job

interface World {
  engine: Engine;
  project: Project;
  day(): string;
  loads(): LoadRecord[];
  /** Move on one day: load what arrives (with faults), rebuild, test. */
  next(faults?: Fault[]): Promise<void>;
  alerts(): Promise<Alert[]>;
  digests(): Promise<Digest[]>;
  close(): Promise<void>;
}

/** The test project on its first day, with the tests run. The rules can be swapped for a test's own. */
async function openWorld(rules: { alerts?: AlertRule[]; digests?: DigestRule[] } = {}): Promise<World> {
  const started = await startedFixture();
  const engine = started.engine;
  const project: Project = { ...started.project, alerts: rules.alerts ?? started.project.alerts, digests: rules.digests ?? started.project.digests };
  let day = project.info.calendar.today;
  let loads = started.loads;
  let tests: TestResult[] = await runTests(engine, project, day);
  return {
    engine,
    project,
    day: () => day,
    loads: () => loads,
    async next(faults = []) {
      day = addDays(day, 1);
      loads = await loadFiles(engine, project, applyFaults(started.source.filesFor(day), faults, project), day);
      await buildModels(engine, project);
      tests = await runTests(engine, project, day);
    },
    alerts: () => evaluateAlerts({ engine, project, today: day }, day, { loads, tests }),
    digests: () => writeDigests({ engine, project, today: day }, day),
    close: () => engine.close(),
  };
}

/** Revenue between two days, straight from the fact table. */
async function revenueBetween(engine: Engine, from: string, to: string, where = ''): Promise<number> {
  const result = await engine.query(
    `select sum(f.revenue) filter (where f.status <> 'returned') as v
     from core.fact_order_line as f
     join core.dim_customer as c on c.customer_key = f.customer_key
     where f.order_date between date '${from}' and date '${to}' ${where}`,
  );
  return Number(result.rows[0].v);
}

const usd = (n: number): string => formatValue(n, 'currency', 'USD');

// ------------------------------------------------------------------------------------------------ periods

test('the latest whole period is the one that ended before the day', () => {
  // 2026-03-31 is a Tuesday.
  assert.deepEqual(wholePeriods('2026-03-31', 'week'), {
    current: { from: '2026-03-23', to: '2026-03-29' },
    previous: { from: '2026-03-16', to: '2026-03-22' },
  });
  // On a Monday the week just ended is whole.
  assert.deepEqual(wholePeriods('2026-04-06', 'week').current, { from: '2026-03-30', to: '2026-04-05' });
  // On a Sunday its own week is not whole yet.
  assert.deepEqual(wholePeriods('2026-04-05', 'week').current, { from: '2026-03-23', to: '2026-03-29' });
  assert.deepEqual(wholePeriods('2026-03-31', 'month'), {
    current: { from: '2026-02-01', to: '2026-02-28' },
    previous: { from: '2026-01-01', to: '2026-01-31' },
  });
  assert.deepEqual(wholePeriods('2026-04-01', 'month').current, { from: '2026-03-01', to: '2026-03-31' });
  assert.deepEqual(wholePeriods('2026-04-01', 'quarter'), {
    current: { from: '2026-01-01', to: '2026-03-31' },
    previous: { from: '2025-10-01', to: '2025-12-31' },
  });
  assert.deepEqual(wholePeriods('2026-01-15', 'year').current, { from: '2025-01-01', to: '2025-12-31' });
  assert.deepEqual(wholePeriods('2026-03-01', 'day'), { current: { from: '2026-02-28', to: '2026-02-28' }, previous: { from: '2026-02-27', to: '2026-02-27' } });
});

test('a weekly digest is due on Mondays and a monthly one on the first', () => {
  const weekly: DigestRule = { id: 'w', to: 'owner', title: 'W', every: 'week', measures: ['revenue'] };
  const monthly: DigestRule = { id: 'm', to: 'owner', title: 'M', every: 'month', measures: ['revenue'] };
  assert.equal(digestDue(weekly, '2026-04-06'), true);
  assert.equal(digestDue(weekly, '2026-04-07'), false);
  assert.equal(digestDue(weekly, '2026-04-05'), false);
  assert.equal(digestDue(monthly, '2026-04-01'), true);
  assert.equal(digestDue(monthly, '2026-04-02'), false);
  assert.equal(digestDue(monthly, '2026-03-31'), false);
  // 2026-06-01 is both.
  assert.equal(digestDue(weekly, '2026-06-01'), true);
  assert.equal(digestDue(monthly, '2026-06-01'), true);
});

// ------------------------------------------------------------------------------------------------ five weeks with nothing going wrong

test('over five quiet weeks: the revenue alert fires once per bad week, the stock alert on the day the line is crossed, digests on their days', async () => {
  const world = await openWorld();
  try {
    const engine = world.engine;
    const alerts = new Map<string, Alert[]>();
    const digests = new Map<string, Digest[]>();
    const step = async (): Promise<void> => {
      alerts.set(world.day(), await world.alerts());
      // The same day again raises nothing: every alert is on record.
      assert.deepEqual(await world.alerts(), [], world.day());
      const written = await world.digests();
      assert.deepEqual(await world.digests(), written, 'asking twice gives the same notes');
      digests.set(world.day(), written);
    };
    await step();
    // Figures for the first day's alert, taken now: a customer who changes region later takes their past
    // sales with them, so the split by region is only this on the day.
    const last = await revenueBetween(engine, '2026-03-23', '2026-03-29');
    const before = await revenueBetween(engine, '2026-03-16', '2026-03-22');
    const falls: { region: string; delta: number }[] = [];
    for (const region of ['North', 'South', 'East', 'West']) {
      const where = `and c.region = '${region}'`;
      falls.push({ region, delta: (await revenueBetween(engine, '2026-03-23', '2026-03-29', where)) - (await revenueBetween(engine, '2026-03-16', '2026-03-22', where)) });
    }
    falls.sort((a, b) => a.delta - b.delta);
    // March's margin as it stood on 1 April. Cost is the latest price list's, so it moves when a price does.
    let marchMargin: number | null = null;
    while (world.day() < '2026-05-04') {
      await world.next();
      await step();
      if (world.day() === '2026-04-01') {
        const margin = await runQuery(engine, world.project.semantic, { measures: ['margin_pct'], time: { from: '2026-03-01', to: '2026-03-31' } }, world.day());
        marchMargin = Number(margin.rows[0].margin_pct);
      }
    }
    const days = [...alerts.keys()];
    assert.equal(days.length, 35);
    const fired = (rule: string): string[] => days.filter((d) => (alerts.get(d) as Alert[]).some((a) => a.rule === rule));

    // ---- the first day: last week against the week before
    const first = alerts.get('2026-03-31') as Alert[];
    assert.equal(first.length, 1);
    const drop = first[0];
    assert.ok(last / before - 1 < -0.1);
    assert.equal(drop.rule, 'revenue-drop');
    assert.equal(drop.day, '2026-03-31');
    assert.equal(drop.severity, 'warning');
    assert.equal(drop.title, 'Revenue fell week on week');
    assert.equal(drop.notify, 'owner');
    const share = Math.round((1 - last / before) * 100);
    const opening = `Revenue fell ${share}% last week: ${usd(last)} against ${usd(before)} the week before. The alert is set for a fall of more than 10%.`;
    assert.equal(drop.text.slice(0, opening.length), opening);

    // Revenue adds up across regions, so the alert names the region that explains the fall, worked out here
    // from the fact table. That week one region fell by more than the whole (this used to read "By region, the
    // biggest falls were A (down x) and B (down y)", which hid that another region rose by more than either).
    const total = last - before;
    const [furthest] = falls;
    const rose = falls[falls.length - 1];
    assert.ok(furthest.delta / total > 1 && usd(-furthest.delta) !== usd(-total), 'one region fell by more than the total');
    assert.ok(rose.delta >= -total / 4, 'and another rose by at least a quarter of the size of the fall');
    assert.ok(
      drop.text.endsWith(` ${furthest.region} fell ${usd(-furthest.delta)}, more than the whole ${usd(-total)} fall. Against that, ${rose.region} rose ${usd(rose.delta)}.`),
      drop.text,
    );
    assert.deepEqual(drop.detail?.map((r) => [r.dimension, r.value]), [['region', furthest.region], ['region', rose.region]]);
    assert.ok(Math.abs(Number(drop.detail?.[0].change) - furthest.delta) < 0.005);

    // What it rests on can be opened: the two weeks side by side.
    assert.deepEqual(drop.query, { measures: ['revenue'], time: { grain: 'week', from: '2026-03-16', to: '2026-03-29' } });
    assert.deepEqual(checkQuery(world.project.semantic, drop.query as NonNullable<Alert['query']>), []);

    // ---- once per week that fell by more than a tenth, on the first day that week is whole
    const expected: string[] = ['2026-03-31'];
    for (const day of days) {
      if (weekday(day) !== 0) continue;
      const now = await revenueBetween(engine, addDays(day, -7), addDays(day, -1));
      const then = await revenueBetween(engine, addDays(day, -14), addDays(day, -8));
      if (now / then - 1 < -0.1) expected.push(day);
    }
    assert.deepEqual(fired('revenue-drop'), expected);
    assert.deepEqual(expected, ['2026-03-31', '2026-04-20']);

    // ---- stock: the day it goes under the line, and not again while it stays under
    const stock = await engine.query('select snapshot_date as day, sum(on_hand) as units from mart.fact_stock_daily group by snapshot_date order by snapshot_date');
    const units = new Map(stock.rows.map((r) => [String(r.day), Number(r.units)]));
    const crossings = days.filter((d) => (units.get(d) as number) < 5500 && (units.get(addDays(d, -1)) as number) >= 5500);
    assert.ok(crossings.length >= 2, 'the line is crossed more than once in the test data');
    assert.ok(days.filter((d) => (units.get(d) as number) < 5500).length > crossings.length, 'it stays under for more than a day');
    assert.deepEqual(fired('low-stock'), crossings);
    const low = (alerts.get(crossings[0]) as Alert[]).find((a) => a.rule === 'low-stock') as Alert;
    assert.equal(low.text, `Stock on hand is ${formatValue(units.get(crossings[0]) as number, 'integer', '')}, under the alert line of 5,500.`);
    assert.equal(low.severity, 'warning');
    assert.equal(low.notify, 'warehouse');
    assert.deepEqual(low.query, { measures: ['stock_on_hand'], time: { to: crossings[0] } });

    // ---- nothing else fired: no file was late or bad and every check passed
    assert.deepEqual(fired('late-files'), []);
    assert.deepEqual(fired('failed-checks'), []);
    assert.deepEqual(fired('file-problems'), []);

    // ---- every alert is in ops.alerts, once
    const logged = await engine.query('select cast(day as varchar) as day, rule, severity, title, text, notify, period from ops.alerts order by day, rule');
    const all = days.flatMap((d) => alerts.get(d) as Alert[]);
    assert.deepEqual(
      logged.rows.map((r) => [r.day, r.rule, r.severity, r.title, r.text, r.notify]),
      all.map((a) => [a.day, a.rule, a.severity, a.title, a.text, a.notify]).sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1)),
    );
    assert.equal(logged.rows.find((r) => r.rule === 'revenue-drop')?.period, 'week:2026-03-23');
    assert.equal(new Set(logged.rows.map((r) => `${r.rule} ${r.period}`)).size, logged.rows.length);

    // ---- digests: the owner's on Mondays, the finance lead's on the first of the month
    const sent = (rule: string): string[] => days.filter((d) => (digests.get(d) as Digest[]).some((g) => g.rule === rule));
    assert.deepEqual(sent('owner-week'), ['2026-04-06', '2026-04-13', '2026-04-20', '2026-04-27', '2026-05-04']);
    assert.deepEqual(sent('finance-month'), ['2026-04-01', '2026-05-01']);
    for (const day of days) {
      for (const digest of digests.get(day) as Digest[]) {
        assert.equal(digest.day, day);
        assert.ok(digest.lines.length >= 3 && digest.lines.length <= 5, `${digest.rule} on ${day} has ${digest.lines.length} lines`);
        for (const line of digest.lines) assert.ok(line.length > 10 && line.length < 200 && /[.]$/.test(line), line);
        assert.ok(digest.queries.length >= 2);
        for (const q of digest.queries) assert.deepEqual(checkQuery(world.project.semantic, q), [], JSON.stringify(q));
      }
    }

    const monday = (digests.get('2026-04-06') as Digest[])[0];
    assert.equal(monday.to, 'owner');
    assert.equal(monday.title, 'The week in sales: w/c 30 Mar 2026');
    const week = await revenueBetween(engine, '2026-03-30', '2026-04-05');
    const up = Math.round((week / last - 1) * 100);
    assert.equal(monday.lines[0], `Revenue was ${usd(week)} last week, up ${up}% on the week before.`);
    assert.match(monday.lines[1], /^There were \d+ orders last week, (up|down) [\d.]+% on the week before\.$/);
    assert.match(monday.lines[2], /^There were \d+ active customers last week, /);
    assert.match(monday.lines[3], /^By region, the biggest move in revenue was (North|South|East|West), (up|down) \$[\d.]+K?\. By segment it was (Retail|Trade|Online), (up|down) \$[\d.]+K?\.$/);
    // The alert raised for her on the first day is in her first note, and only there.
    assert.equal(monday.lines[4], '1 alert for you since the last note: Revenue fell week on week (31 Mar).');
    assert.equal((digests.get('2026-04-13') as Digest[])[0].lines[4], 'No alerts for you since the last note.');
    // An alert raised on the Monday itself goes in that morning's note, and is not repeated a week later.
    assert.equal((digests.get('2026-04-20') as Digest[])[0].lines[4], '1 alert for you since the last note: Revenue fell week on week (20 Apr).');
    assert.equal((digests.get('2026-04-27') as Digest[])[0].lines[4], 'No alerts for you since the last note.');
    // The queries behind it: this week, last week, and the split along each dimension.
    assert.deepEqual(monday.queries, [
      { measures: ['revenue', 'orders', 'customers'], time: { from: '2026-03-30', to: '2026-04-05' } },
      { measures: ['revenue', 'orders', 'customers'], time: { from: '2026-03-23', to: '2026-03-29' } },
      { measures: ['revenue'], dimensions: ['region'], time: { from: '2026-03-30', to: '2026-04-05' } },
      { measures: ['revenue'], dimensions: ['segment'], time: { from: '2026-03-30', to: '2026-04-05' } },
    ]);

    // Five measures fit in three lines: two in full and the rest in one.
    const april = (digests.get('2026-04-01') as Digest[])[0];
    assert.equal(april.to, 'finance');
    assert.equal(april.title, 'The month in figures: Mar 2026');
    assert.equal(april.lines.length, 5);
    const march = await revenueBetween(engine, '2026-03-01', '2026-03-31');
    assert.ok(april.lines[0].startsWith(`Revenue was ${usd(march)} last month, up `), april.lines[0]);
    assert.match(april.lines[1], /^Gross margin was \$[\d.]+K last month, /);
    assert.match(april.lines[2], /^Also margin % [\d.]+% \((up|down) [\d.]+ points?\), returned revenue \$[\d.]+K \((up|down) [\d.]+%\) and net cash flow -?\$[\d.]+K \((up|down) [\d.]+%\)\.$/);
    assert.match(april.lines[3], /^By category, the biggest move in revenue was (Paint|Fixings|Hand tools|Electrical), (up|down) \$[\d.]+K?\.$/);
    assert.equal(april.lines[4], 'No alerts for you since the last note.');
    // The margin in the note is the margin a query gives.
    assert.ok(april.lines[2].includes(`margin % ${formatValue(marchMargin, 'percent', 'USD')} (`));
  } finally {
    await world.close();
  }
});

// ------------------------------------------------------------------------------------------------ deliveries that go wrong

test('a duplicate file, a renamed column and bad rows each raise the loads alert that fits', async () => {
  const world = await openWorld();
  try {
    const only = async (): Promise<Alert[]> => {
      const raised = (await world.alerts()).filter((a) => a.rule === 'file-problems');
      assert.deepEqual(await world.alerts(), []);
      return raised;
    };
    await only();

    // The same file twice: the second is skipped, and it is worth a word but no more.
    await world.next([{ kind: 'duplicate', source: 'shop', table: 'orders' }]);
    let raised = await only();
    assert.equal(raised.length, 1);
    const skipped = world.loads().find((l) => l.status === 'skipped') as LoadRecord;
    const kept = world.loads().find((l) => l.status === 'loaded' && l.table === 'orders') as LoadRecord;
    assert.equal(raised[0].severity, 'info');
    assert.equal(raised[0].title, 'File problem: shop.orders');
    assert.equal(raised[0].notify, 'finance');
    assert.equal(raised[0].text, `${skipped.file} has the same contents as ${kept.file}, loaded the same day, so it was skipped. Nothing was counted twice.`);
    assert.deepEqual([skipped.file, kept.file].sort(), ['landing/shop/orders/2026-04-01-copy.csv', 'landing/shop/orders/2026-04-01.csv']);

    // A renamed column: the file is kept out, and the alert says which column and what turned up in its place.
    await world.next([{ kind: 'rename_column', source: 'shop', table: 'orders', column: 'quantity', to: 'qty' }]);
    raised = await only();
    assert.equal(raised.length, 1);
    assert.equal(raised[0].severity, 'problem');
    assert.equal(
      raised[0].text,
      'landing/shop/orders/2026-04-02.csv was not loaded. It has no quantity column, which the shop.orders contract requires. ' +
        'It does have a column the contract does not know (qty), so a column may have been renamed. Nothing from it reached the warehouse.',
    );

    // A few bad values: the good rows load, and the alert counts the rest and shows the first.
    await world.next([{ kind: 'bad_values', source: 'shop', table: 'orders', column: 'quantity', share: 0.1 }]);
    raised = await only();
    assert.equal(raised.length, 1);
    const partial = world.loads().find((l) => l.table === 'orders') as LoadRecord;
    assert.ok(partial.status === 'loaded' && partial.rowsRejected > 0);
    assert.equal(raised[0].severity, 'warning');
    const rejected = await world.engine.query(`select file_row, reason from ops.rejected_rows where file = '${partial.file}' order by file_row`);
    assert.equal(rejected.rows.length, partial.rowsRejected);
    assert.equal(
      raised[0].text,
      `${partial.file} loaded ${partial.rowsLoaded} of ${partial.rowsRead} rows. ${partial.rowsRejected} ${partial.rowsRejected === 1 ? 'row' : 'rows'} broke the contract and ` +
        `${partial.rowsRejected === 1 ? 'was' : 'were'} kept out. ${partial.rowsRejected === 1 ? 'It was' : 'The first was'} row ${rejected.rows[0].file_row}: quantity is not a whole number: n/a.`,
    );
    assert.deepEqual(raised[0].detail?.map((r) => r.file_row), rejected.rows.slice(0, 5).map((r) => r.file_row));

    // Too many bad values: the whole file is kept out.
    await world.next([{ kind: 'bad_values', source: 'shop', table: 'orders', column: 'unit_price', share: 0.5 }]);
    raised = await only();
    assert.equal(raised.length, 1);
    const refused = world.loads().find((l) => l.table === 'orders') as LoadRecord;
    assert.equal(refused.status, 'quarantined');
    assert.equal(raised[0].severity, 'problem');
    assert.match(raised[0].text, /was not loaded\. \d+ rows? of \d+ broke the contract, which is more than the fifth that is let through\. The first was row \d+: unit_price is not an amount: n\/a\. Nothing from it reached the warehouse\.$/);

    // A day when nothing is wrong raises nothing.
    await world.next();
    assert.deepEqual(await only(), []);

    // An optional column gone: the file loads, with a note. The same Monday the product list arrives twice.
    // It is the whole table each week, so one that matches the last is skipped as a matter of course, and
    // that is not news.
    await world.next([
      { kind: 'drop_column', source: 'bank', table: 'flows', column: 'memo' },
      { kind: 'duplicate', source: 'shop', table: 'products' },
    ]);
    assert.equal(world.day(), '2026-04-06');
    assert.deepEqual(world.loads().filter((l) => l.table === 'products').map((l) => l.status).sort(), ['loaded', 'skipped']);
    raised = await only();
    assert.equal(raised.length, 1);
    assert.equal(raised[0].severity, 'warning');
    assert.equal(raised[0].title, 'File problem: bank.flows');
    assert.equal(
      raised[0].text,
      'landing/bank/flows/2026-04-06.csv loaded, but not as the bank.flows contract describes it. The optional column memo was missing and loaded as empty.',
    );

    // One row in ops.alerts for each, with the file as what it was raised for.
    const logged = await world.engine.query("select period from ops.alerts where rule = 'file-problems' order by day, period");
    assert.equal(logged.rows.length, 5);
    assert.equal(logged.rows[0].period, `2026-04-01 ${skipped.file}`);
  } finally {
    await world.close();
  }
});

test('a source that goes quiet is reported once it is late, and again only after it has come back', async () => {
  const freshness: AlertRule[] = [{ id: 'late', kind: 'freshness', title: 'Source file late', notify: 'finance' }];
  const world = await openWorld({ alerts: freshness });
  try {
    const missing: Fault[] = [{ kind: 'missing', source: 'stock', table: 'levels' }];
    assert.deepEqual(await world.alerts(), []);
    // The stock count is late after three days. Three days without one is not late yet.
    for (let i = 0; i < 3; i++) {
      await world.next(missing);
      assert.deepEqual(await world.alerts(), [], world.day());
    }
    await world.next(missing);
    const raised = await world.alerts();
    assert.equal(raised.length, 1);
    assert.equal(raised[0].title, 'Source file late: stock.levels');
    assert.equal(raised[0].severity, 'warning');
    assert.equal(raised[0].text, 'No usable stock.levels file (warehouse stock count) has come in since 31 Mar 2026, 4 days ago. It is due daily and counts as late after 3 days.');
    assert.deepEqual(raised[0].detail, [{ source: 'stock', table: 'levels', last_loaded: '2026-03-31', days: 4 }]);
    // Still missing: already said.
    await world.next(missing);
    assert.deepEqual(await world.alerts(), []);
    // It comes back, then goes quiet again: a new stretch, so a new alert.
    await world.next();
    assert.deepEqual(await world.alerts(), []);
    for (let i = 0; i < 3; i++) {
      await world.next(missing);
      assert.deepEqual(await world.alerts(), [], world.day());
    }
    await world.next(missing);
    const again = await world.alerts();
    assert.equal(again.length, 1);
    assert.match(again[0].text, /has come in since 6 Apr 2026, 4 days ago\./);

    // A file that is quarantined is no use, so it does not count as arriving.
    const broken: Fault[] = [{ kind: 'drop_column', source: 'bank', table: 'flows', column: 'amount' }];
    let late: Alert[] = [];
    for (let i = 0; i < 8 && late.length === 0; i++) {
      await world.next([...broken, ...missing]);
      late = (await world.alerts()).filter((a) => a.title.endsWith('bank.flows'));
    }
    assert.equal(late.length, 1, 'the bank file was late within eight days of being broken');
    assert.match(late[0].text, /^No usable bank\.flows file \(bank statement download\) has come in since \d+ Apr 2026, 6 days ago\. It is due daily and counts as late after 5 days\.$/);
  } finally {
    await world.close();
  }
});

test('a source that has never sent a file is reported as such', async () => {
  const project: Project = { ...loadProject(fixtureFiles()), alerts: [{ id: 'late', kind: 'freshness', title: 'Late', notify: 'finance' }] };
  const engine = await openNodeEngine();
  try {
    await prepareWarehouse(engine, project);
    const raised = await evaluateAlerts({ engine, project, today: '2026-03-31' }, '2026-03-31', { loads: [], tests: [] });
    assert.deepEqual(raised.map((a) => a.title), ['Late: bank.flows', 'Late: shop.customers', 'Late: shop.orders', 'Late: shop.products', 'Late: stock.levels']);
    assert.equal(raised[2].text, "No usable shop.orders file (shop system's order lines) has ever come in. It is due daily and counts as late after 3 days.");
    assert.match(raised[1].text, /It is sent when something changes and counts as late after 30 days\.$/);
    assert.deepEqual(await evaluateAlerts({ engine, project, today: '2026-04-01' }, '2026-04-01', { loads: [], tests: [] }), []);
  } finally {
    await engine.close();
  }
});

// ------------------------------------------------------------------------------------------------ failing tests

test('a failing check is reported with its count when it starts to fail, not every day it stays broken', async () => {
  const started = await startedFixture();
  const engine = started.engine;
  const project: Project = { ...started.project, alerts: started.project.alerts.filter((a) => a.kind === 'tests' || a.kind === 'change') };
  try {
    const at = async (day: string): Promise<Alert[]> => {
      const tests = await runTests(engine, project, day);
      const raised = await evaluateAlerts({ engine, project, today: day }, day, { loads: [], tests });
      assert.deepEqual(await evaluateAlerts({ engine, project, today: day }, day, { loads: [], tests }), []);
      return raised.filter((a) => a.rule === 'failed-checks');
    };
    assert.deepEqual(await at('2026-03-31'), []);

    // Three order lines turn up twice.
    await engine.exec('insert into core.fact_order_line select * from core.fact_order_line order by order_line_id limit 3');
    let raised = await at('2026-04-01');
    assert.equal(raised.length, 1);
    assert.equal(raised[0].severity, 'problem');
    assert.equal(raised[0].title, 'Check failed: unique(order_line_id) on core.fact_order_line');
    assert.equal(raised[0].text, 'The check unique(order_line_id) on core.fact_order_line failed: 3 rows break it.');
    assert.equal(raised[0].notify, 'finance');
    assert.equal(raised[0].detail?.length, 3);
    assert.equal(raised[0].detail?.[0].times, 2);

    // Still broken the next two days: nothing new to say.
    assert.deepEqual(await at('2026-04-02'), []);
    assert.deepEqual(await at('2026-04-03'), []);

    // Mended, then broken again: that is a new failure.
    await buildModels(engine, project);
    assert.deepEqual(await at('2026-04-04'), []);
    await engine.exec('insert into core.fact_order_line select * from core.fact_order_line order by order_line_id limit 1');
    raised = await at('2026-04-05');
    assert.equal(raised.length, 1);
    assert.equal(raised[0].text, 'The check unique(order_line_id) on core.fact_order_line failed: 1 row breaks it.');
    const logged = await engine.query("select period from ops.alerts where rule = 'failed-checks' order by day");
    assert.deepEqual(logged.rows.map((r) => r.period), ['core.fact_order_line unique(order_line_id) since 2026-04-01', 'core.fact_order_line unique(order_line_id) since 2026-04-05']);

    // A table that is gone: its checks cannot run, and the revenue rule is passed over rather than stopping the rest.
    await buildModels(engine, project);
    assert.deepEqual(await at('2026-04-06'), []);
    await engine.exec('drop table core.fact_order_line');
    raised = await at('2026-04-07');
    assert.equal(raised.length, project.tests.filter((t) => t.model === 'core.fact_order_line').length);
    assert.equal(raised.length, 5);
    for (const alert of raised) {
      assert.equal(alert.severity, 'problem');
      assert.match(alert.text, /^The check .+ on core\.fact_order_line could not run: .*fact_order_line.*\.$/);
    }
  } finally {
    await engine.close();
  }
});

// ------------------------------------------------------------------------------------------------ thresholds, good news, wording

test('thresholds fire once per period or per crossing; a move in the good direction is only information', async () => {
  const alerts: AlertRule[] = [
    { id: 'thin', kind: 'threshold', title: 'Margin is thin', measure: 'margin_pct', op: '<', value: 0.5, grain: 'month', notify: 'finance' },
    { id: 'low', kind: 'threshold', title: 'Stock is low', measure: 'stock_on_hand', op: '<', value: 1000000, notify: 'warehouse' },
    { id: 'in', kind: 'threshold', title: 'Revenue is in', measure: 'revenue', op: '>', value: 1, grain: 'week', notify: 'owner' },
    { id: 'never', kind: 'threshold', title: 'Never', measure: 'orders', op: '>', value: 1000000, grain: 'week', notify: 'owner' },
    { id: 'up', kind: 'change', title: 'Revenue jumped', measure: 'revenue', grain: 'week', threshold: 0.1, notify: 'owner' },
    { id: 'units-up', kind: 'threshold', title: 'Units', measure: 'units', op: '<', value: 1000000, grain: 'week', notify: 'warehouse' },
  ];
  const digests: DigestRule[] = [
    { id: 'solo', to: 'owner', title: 'Revenue', every: 'week', measures: ['revenue'] },
    { id: 'shelf', to: 'warehouse', title: 'The shelves', every: 'week', measures: ['stock_on_hand', 'units'], by: ['category'] },
  ];
  const world = await openWorld({ alerts, digests });
  try {
    const engine = world.engine;
    const model = world.project.semantic;
    const value = async (measure: string, time: { from?: string; to: string }): Promise<number> =>
      Number((await runQuery(engine, model, { measures: [measure], time }, world.day())).rows[0][measure]);

    // ---- the first day
    let raised = await world.alerts();
    assert.deepEqual(raised.map((a) => a.rule), ['thin', 'low', 'in', 'units-up']);
    const feb = await value('margin_pct', { from: '2026-02-01', to: '2026-02-28' });
    assert.equal(raised[0].text, `Margin % was ${formatValue(feb, 'percent', 'USD')} last month, under the alert line of 50.0%.`);
    assert.equal(raised[0].severity, 'warning');
    assert.deepEqual(raised[0].query, { measures: ['margin_pct'], time: { from: '2026-02-01', to: '2026-02-28' } });
    const onHand = await value('stock_on_hand', { to: '2026-03-31' });
    assert.equal(raised[1].text, `Stock on hand is ${formatValue(onHand, 'integer', '')}, under the alert line of 1,000,000.`);
    // Revenue is good when it is up, so being over a line is not a warning.
    assert.equal(raised[2].severity, 'info');
    assert.equal(raised[2].text, `Revenue was ${usd(await revenueBetween(engine, '2026-03-23', '2026-03-29'))} last week, over the alert line of $1.`);
    // A whole number of things is said as things.
    assert.match(raised[3].text, /^There were [\d,]+ units sold last week, under the alert line of 1,000,000\.$/);
    assert.deepEqual(await world.alerts(), []);

    // ---- the next day is a new month, the same week, and the stock is still under
    await world.next();
    raised = await world.alerts();
    assert.deepEqual(raised.map((a) => a.rule), ['thin']);
    assert.match(raised[0].text, /^Margin % was [\d.]+% last month, /);
    await world.next();
    assert.deepEqual(await world.alerts(), []);

    // ---- on to Monday: last week was well up on the week before
    while (world.day() < '2026-04-06') {
      await world.next();
      if (world.day() < '2026-04-06') assert.deepEqual(await world.alerts(), [], world.day());
    }
    raised = await world.alerts();
    assert.deepEqual(raised.map((a) => a.rule), ['in', 'up', 'units-up']);
    const week = await revenueBetween(engine, '2026-03-30', '2026-04-05');
    const before = await revenueBetween(engine, '2026-03-23', '2026-03-29');
    assert.equal(raised[1].text, `Revenue rose ${Math.round((week / before - 1) * 100)}% last week: ${usd(week)} against ${usd(before)} the week before. The alert is set for a rise of more than 10%.`);
    assert.equal(raised[1].severity, 'info');
    assert.equal(raised[1].detail, undefined);

    // ---- the notes that Monday
    const notes = await world.digests();
    assert.deepEqual(notes.map((n) => n.rule), ['solo', 'shelf']);
    // One measure and nothing to split by: the year so far fills it out.
    const year = await revenueBetween(engine, '2026-01-01', '2026-04-05');
    assert.deepEqual(notes[0].lines, [
      `Revenue was ${usd(week)} last week, up ${Math.round((week / before - 1) * 100)}% on the week before.`,
      `Revenue for 2026 so far is ${usd(year)}.`,
      '3 alerts for you since the last note: Revenue is in (31 Mar), Revenue is in (6 Apr) and Revenue jumped (6 Apr).',
    ]);
    assert.deepEqual(notes[0].queries[2], { measures: ['revenue'], time: { from: '2026-01-01', to: '2026-04-05' } });
    // A balance is a figure at the end of the week, and it is compared like any other.
    const shelf = await value('stock_on_hand', { to: '2026-04-05' });
    assert.match(notes[1].lines[0], new RegExp(`^Stock on hand was ${formatValue(shelf, 'integer', '')} at the end of last week, (level with|(up|down) [\\d.]+% on) the week before\\.$`));
    assert.match(notes[1].lines[1], /^There were [\d,]+ units sold last week, (up|down) [\d.]+% on the week before\.$/);
    assert.match(notes[1].lines[2], /^By category, the biggest move in stock on hand was (Paint|Fixings|Hand tools|Electrical), (up|down) [\d,]+\.$/);
    assert.match(notes[1].lines[3], /^3 alerts for you since the last note: Stock is low \(31 Mar\), Units \(31 Mar\) and Units \(6 Apr\)\.$/);
  } finally {
    await world.close();
  }
});

// ------------------------------------------------------------------------------------------------ how a change is worded

/** An engine that answers from a list, one result for each query in turn, and takes any statement. */
function canned(results: Row[][]): Engine {
  let at = 0;
  return {
    exec: async () => {},
    query: async (): Promise<Result> => {
      const rows = results[at++] ?? [];
      return { columns: Object.keys(rows[0] ?? {}).map((name) => ({ name, type: 'VARCHAR' })), rows };
    },
    putFile: async () => {},
    dropFile: async () => {},
    close: async () => {},
  };
}

/** One change rule on the test project, run for Monday 6 April 2026 against figures given here. */
async function changeText(rule: Partial<Extract<AlertRule, { kind: 'change' }>>, results: Row[][], relabel: Record<string, string> = {}): Promise<Alert[]> {
  const base = loadProject(fixtureFiles());
  const semantic = { ...base.semantic, measures: base.semantic.measures.map((m) => (relabel[m.name] !== undefined ? { ...m, label: relabel[m.name] } : m)) };
  const full: AlertRule = { id: 'rule', kind: 'change', title: 'A change', measure: 'revenue', grain: 'week', threshold: -0.1, notify: 'owner', ...rule };
  const project: Project = { ...base, semantic, alerts: [full] };
  // The first query reads the alerts already raised: none.
  return evaluateAlerts({ engine: canned([[], ...results]), project, today: '2026-04-06' }, '2026-04-06', { loads: [], tests: [] });
}
const figure = (measure: string, current: number | null, previous: number | null): Row[][] => [[{ [measure]: current }], [{ [measure]: previous }]];
/** One dimension's rows for the latest period and the one before, from [value, before, after] triples. */
const splitBy = (dimension: string, measure: string, rows: [string | null, number, number][]): Row[][] => [
  rows.map(([value, , after]) => ({ [dimension]: value, [measure]: after })),
  rows.map(([value, before]) => ({ [dimension]: value, [measure]: before })),
];

test('a change alert names the value that explains the move, the way the question box does', async () => {
  // One customer is $300 of a $400 fall. Their region fell by more. The customers are the finer split, so the
  // customer is named, and the region is given as where it is.
  const [fall] = await changeText({ by: ['region', 'customer'] }, [
    ...figure('revenue', 600, 1000),
    ...splitBy('region', 'revenue', [['North', 550, 200], ['South', 450, 400]]),
    ...splitBy('customer', 'revenue', [['Alder Hardware', 300, 0], ['Birch Supplies', 200, 180], ['Cedar Trading', 500, 420]]),
  ]);
  assert.equal(
    fall.text,
    'Revenue fell 40% last week: $600 against $1.0K the week before. The alert is set for a fall of more than 10%. Alder Hardware accounts for $300 of the $400 fall. By region it is North, down $350.',
  );
  assert.deepEqual(fall.detail, [
    { dimension: 'customer', value: 'Alder Hardware', current: 0, previous: 300, change: -300 },
    { dimension: 'region', value: 'North', current: 200, previous: 550, change: -350 },
  ]);

  // No one value is half of it: the largest part, said with its dimension when it is not the finest split, and
  // the value that went hard the other way.
  const [mixed] = await changeText({ threshold: 0.05, by: ['customer', 'region'] }, [
    ...figure('revenue', 1100, 1000),
    ...splitBy('customer', 'revenue', [['Alder Hardware', 200, 240], ['Birch Supplies', 200, 230], ['Cedar Trading', 200, 230], ['Dale Stores', 200, 230], ['Elm and Sons', 200, 170]]),
    ...splitBy('region', 'revenue', [['North', 400, 445], ['South', 300, 330], ['East', 300, 325]]),
  ]);
  assert.equal(
    mixed.text,
    'Revenue rose 10% last week: $1.1K against $1.0K the week before. The alert is set for a rise of more than 5%. No one value explains most of the $100 rise. By region, the largest part is North, up $45. Against that, Elm and Sons fell $30.',
  );

  // Spread evenly: nothing is named.
  const [spread] = await changeText({ by: ['region'] }, [
    ...figure('revenue', 80, 100),
    ...splitBy('region', 'revenue', [['East', 25, 20], ['North', 25, 20], ['South', 25, 20], ['West', 25, 20]]),
  ]);
  assert.equal(spread.text, 'Revenue fell 20% last week: $80 against $100 the week before. The alert is set for a fall of more than 10%. Split by region, no one value stands out.');
  assert.equal(spread.detail, undefined);

  // All of it, and a dimension the measure cannot be split by is left out without sinking the rule.
  const [all] = await changeText({ by: ['account', 'region'] }, [...figure('revenue', 60, 100), ...splitBy('region', 'revenue', [['North', 70, 30], ['South', 30, 30]])]);
  assert.equal(all.text, 'Revenue fell 40% last week: $60 against $100 the week before. The alert is set for a fall of more than 10%. North accounts for all of the $40 fall.');
});

test('a measure whose parts do not add up still gets each dimension\'s own biggest movers', async () => {
  const [ratio] = await changeText({ measure: 'margin_pct', by: ['region'] }, [
    ...figure('margin_pct', 0.3, 0.4),
    ...splitBy('region', 'margin_pct', [['North', 0.45, 0.2], ['South', 0.35, 0.34]]),
  ]);
  assert.equal(
    ratio.text,
    'Margin % fell 25% last week: 30.0% against 40.0% the week before. The alert is set for a fall of more than 10%. By region, the biggest falls were North (down 25 points) and South (down 1 point).',
  );
});

test('a percentage that would mislead is left out of an alert, and the two figures are given', async () => {
  // Across zero. This read "Net cash flow fell 270% last week: -$68 against $40 the week before."
  const [crossed] = await changeText({ measure: 'net_flow', threshold: -0.5, by: ['account'] }, [
    ...figure('net_flow', -68, 40),
    ...splitBy('account', 'net_flow', [['Operating', 30, -70], ['Savings', 10, 2]]),
  ]);
  assert.equal(
    crossed.text,
    'Net cash flow was -$68 last week, against $40 the week before. The alert is set for a fall of more than 50%. Operating accounts for $100 of the $108 fall.',
  );
  // Many times over. This read "Revenue rose 2,445% last week".
  const [leap] = await changeText({ threshold: 0.5 }, figure('revenue', 2800, 110));
  assert.equal(leap.text, 'Revenue was $2.8K last week, against $110 the week before. The alert is set for a rise of more than 50%.');
  // Three times over is still a percentage.
  const [triple] = await changeText({ threshold: 0.5 }, figure('revenue', 400, 100));
  assert.equal(triple.text, 'Revenue rose 300% last week: $400 against $100 the week before. The alert is set for a rise of more than 50%.');
  // A handful of whole things: "2 against 1" says more than "rose 100%".
  const [few] = await changeText({ measure: 'orders', threshold: 0.25, by: ['region'] }, [
    ...figure('orders', 2, 1),
    ...splitBy('region', 'orders', [['North', 0, 1], ['South', 1, 1]]),
  ]);
  assert.equal(few.text, 'There were 2 orders last week, against 1 the week before. The alert is set for a rise of more than 25%. By region, the biggest rise was North (up 1).');
  const [one] = await changeText({ measure: 'orders', threshold: -0.25 }, figure('orders', 1, 3));
  assert.equal(one.text, 'There was 1 order last week, against 3 the week before. The alert is set for a fall of more than 25%.');
  // Enough of them, and it is a percentage again.
  const [many] = await changeText({ measure: 'orders', threshold: -0.25 }, figure('orders', 60, 95));
  assert.equal(many.text, 'Orders fell 37% last week: 60 against 95 the week before. The alert is set for a fall of more than 25%.');
});

test('a label that is itself a change is not said to rise or fall, and "in the period" is not said beside a period', async () => {
  const [change] = await changeText({ measure: 'net_flow' }, figure('net_flow', 30, 40), { net_flow: 'Change in cash (net)' });
  assert.equal(change.text, 'Change in cash (net) was $30 last week, against $40 the week before: 25% lower. The alert is set for a fall of more than 10%.');
  const [paid] = await changeText({ threshold: 0.5 }, figure('revenue', 2800, 110), { revenue: 'Sales made in the period' });
  assert.equal(paid.text, 'Sales made were $2.8K last week, against $110 the week before. The alert is set for a rise of more than 50%.');
  const [plain] = await changeText({}, figure('revenue', 80, 100), { revenue: 'Sales made in the period' });
  assert.equal(plain.text, 'Sales made fell 20% last week: $80 against $100 the week before. The alert is set for a fall of more than 10%.');
  // A balance is a figure at the end of the period.
  const [stock] = await changeText({ measure: 'stock_on_hand', threshold: -0.5 }, figure('stock_on_hand', 4, 9));
  assert.equal(stock.text, 'Stock on hand was 4 at the end of last week, against 9 the week before. The alert is set for a fall of more than 50%.');
});

test('a digest says a misleading change in figures, owns up to a missing figure, and names no movers for a period with no figure', async () => {
  const base = loadProject(fixtureFiles());
  const rule: DigestRule = { id: 'note', to: 'owner', title: 'The week', every: 'week', measures: ['net_flow', 'orders', 'revenue', 'units', 'customers'], by: ['region', 'account'] };
  const project: Project = { ...base, digests: [rule] };
  const write = async (results: Row[][]): Promise<string[]> => (await writeDigests({ engine: canned(results), project, today: '2026-04-06' }, '2026-04-06'))[0].lines;

  const lines = await write([
    [{ net_flow: -68, orders: 3, revenue: 2800, units: null, customers: 40 }],
    [{ net_flow: 40, orders: 2, revenue: 110, units: 500, customers: 40 }],
    // Net cash flow is split by account only: it cannot be split by region, and that does not stop the note.
    ...figure('net_flow', -68, 40),
    ...splitBy('account', 'net_flow', [['Operating', 30, -70], ['Savings', 10, 2]]),
    [],
  ]);
  assert.deepEqual(lines, [
    'Net cash flow was -$68 last week, against $40 the week before.',
    'There were 3 orders last week, against 2 the week before.',
    'Also revenue $2.8K ($110 before), no figure for units sold and active customers 40 (level).',
    'By account, the biggest move in net cash flow was Operating, down $100.',
    'No alerts for you since the last note.',
  ]);

  // With no figure for the week there is no move to name.
  const empty = await write([[{ net_flow: null, orders: 0, revenue: null, units: null, customers: 0 }], [{ net_flow: 40, orders: 2, revenue: 110, units: 500, customers: 40 }], []]);
  assert.deepEqual(empty, [
    'Net cash flow has no figure for last week.',
    'There were no orders last week, against 2 the week before.',
    'Also no figure for revenue, no figure for units sold and active customers 0 (down 100%).',
    'No alerts for you since the last note.',
  ]);
});

test('with no earlier period to set against, a change rule stays quiet', async () => {
  const world = await openWorld({
    alerts: [
      { id: 'drop', kind: 'change', title: 'Drop', measure: 'revenue', grain: 'week', threshold: -0.0001, by: ['region'], notify: 'owner' },
      { id: 'rise', kind: 'change', title: 'Rise', measure: 'revenue', grain: 'week', threshold: 0.0001, notify: 'owner' },
    ],
    digests: [{ id: 'early', to: 'owner', title: 'Early', every: 'week', measures: ['revenue', 'orders'] }],
  });
  try {
    const ctx = { engine: world.engine, project: world.project, today: world.day() };
    // The data starts on 1 Jan 2025, a Wednesday. On the 8th the week before last has nothing in it.
    assert.deepEqual(await evaluateAlerts(ctx, '2025-01-08', { loads: [], tests: [] }), []);
    // Before the data starts there is nothing at all.
    assert.deepEqual(await evaluateAlerts(ctx, '2024-06-03', { loads: [], tests: [] }), []);
    // The first note has nothing to compare with either, and says so.
    const [note] = await writeDigests(ctx, '2025-01-06');
    assert.match(note.lines[0], /^Revenue was \$[\d.]+K? last week, with nothing from the week before to set it against\.$/);
    assert.match(note.lines[1], /^There were \d+ orders last week, with nothing from the week before to set it against\.$/);
    const [none] = await writeDigests(ctx, '2024-06-03');
    assert.equal(none.lines[0], 'Revenue has no figure for last week.');
    await assert.rejects(evaluateAlerts(ctx, 'yesterday', { loads: [], tests: [] }), /YYYY-MM-DD/);
    await assert.rejects(writeDigests(ctx, '2026-13-01'), /YYYY-MM-DD/);
  } finally {
    await world.close();
  }
});

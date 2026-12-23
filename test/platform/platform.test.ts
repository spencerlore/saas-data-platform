import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { openNodeEngine } from '../../platform/engine-node.ts';
import { lineageOf } from '../../platform/lineage.ts';
import { SQL_ROW_CAP, createPlatform, readOnlySelect } from '../../platform/platform.ts';
import { loadProject } from '../../platform/project.ts';
import { QueryError } from '../../platform/semantic.ts';
import { addDays, weekday } from '../../platform/text.ts';
import type { Engine, Fault, MetricQuery, Platform, Progress, Project, RunReport } from '../../platform/types.ts';
import { fixtureFiles, fixtureSource } from './fixture.ts';

const project: Project = loadProject(fixtureFiles());

async function opened(from: Project = project, options: Parameters<typeof createPlatform>[3] = {}): Promise<{ engine: Engine; platform: Platform }> {
  const engine = await openNodeEngine();
  return { engine, platform: createPlatform(engine, from, fixtureSource, options) };
}

// ------------------------------------------------------------------------------------------------ read-only SQL

const REFUSED: [string, RegExp][] = [
  ['', /no statement/],
  ['   ', /no statement/],
  ['-- only a comment', /no statement/],
  [';', /no statement/],
  // Not a SELECT at all.
  ['drop table core.dim_product', /starts with SELECT or WITH/],
  ['DELETE FROM core.dim_product', /starts with SELECT or WITH/],
  ['  Truncate core.dim_product', /starts with SELECT or WITH/],
  ['update core.dim_product set unit_cost = 0', /starts with SELECT or WITH/],
  ['insert into core.dim_product select * from core.dim_product', /starts with SELECT or WITH/],
  ['create table x as select 1', /starts with SELECT or WITH/],
  ['alter table core.dim_product add column x int', /starts with SELECT or WITH/],
  ["copy core.dim_product to 'out.csv'", /starts with SELECT or WITH/],
  ["COPY (select 1) TO 'out.csv'", /starts with SELECT or WITH/],
  ["attach 'other.db' as other", /starts with SELECT or WITH/],
  ['detach other', /starts with SELECT or WITH/],
  ['pragma database_list', /starts with SELECT or WITH/],
  ['PrAgMa enable_profiling', /starts with SELECT or WITH/],
  ['set threads = 4', /starts with SELECT or WITH/],
  ["call pragma_table_info('core.dim_product')", /starts with SELECT or WITH/],
  ['install httpfs', /starts with SELECT or WITH/],
  ['load httpfs', /starts with SELECT or WITH/],
  ["export database 'out'", /starts with SELECT or WITH/],
  ["import database 'out'", /starts with SELECT or WITH/],
  ['vacuum', /starts with SELECT or WITH/],
  ['checkpoint', /starts with SELECT or WITH/],
  ['explain select 1', /starts with SELECT or WITH/],
  ['describe core.dim_product', /starts with SELECT or WITH/],
  ['from core.dim_product select *', /starts with SELECT or WITH/],
  ['values (1)', /starts with SELECT or WITH/],
  ['(select 1)', /starts with SELECT or WITH/],
  ['selects 1', /starts with SELECT or WITH/],
  ['with_x as (select 1) select 1', /starts with SELECT or WITH/],
  ['/* select */ drop table core.dim_product', /starts with SELECT or WITH/],
  // Two statements.
  ['select 1; drop table core.dim_product', /one statement/],
  ['select 1; select 2', /one statement/],
  ['select 1;;', /one statement/],
  ["select * from core.dim_product; COPY core.dim_product TO 'out.csv'", /one statement/],
  ['select 1; PRAGMA enable_profiling', /one statement/],
  ['select 1; checkpoint;', /one statement/],
  // Comments used to hide the second one, or to hide where the first one ends.
  ['select 1 /* harmless */; /* really */ delete from core.dim_product', /one statement/],
  ['select 1 -- harmless\n; drop table core.dim_product', /one statement/],
  ['select 1 -- a line comment ends at a carriage return too\r; drop table core.dim_product', /one statement/],
  ["select '--'; drop table core.dim_product", /one statement/],
  ["select '/*'; drop table core.dim_product; select '*/'", /one statement/],
  ["select 'a''b'; drop table core.dim_product", /one statement/],
  // A backslash does not escape a quote, so the first text ends where DuckDB says it does.
  ["select 'a\\'; drop table core.dim_product; select '\\'", /one statement/],
  ['select "a"";"; drop table core.dim_product', /one statement/],
  ['select 1 /* /* */ ; drop table core.dim_product -- */', /comment inside a comment/],
  ['select 1 /* never closed', /never closes/],
  ["select 'never closed", /never closes/],
  ['select "never closed', /never closes/],
  // Text that could be read two ways.
  ["select E'\\'; drop table core.dim_product; --'", /letter straight before/],
  ["select e'x'", /letter straight before/],
  ["select x'41'", /letter straight before/],
  ["select $$ ' $$; drop table core.dim_product; --'", /dollar sign/],
  ['select $tag$ text $tag$', /dollar sign/],
  ['select $1', /dollar sign/],
  // A WITH that writes, and other writes tucked inside a SELECT.
  ['with gone as (delete from core.dim_product returning *) select * from gone', /DELETE is not allowed/],
  ['with x as (select 1) insert into core.dim_product select * from x', /INSERT is not allowed/],
  ['WITH x AS (SELECT 1) UpDaTe core.dim_product SET unit_cost = 0', /UPDATE is not allowed/],
  ['with x as (select 1) Merge into core.dim_product using x on true when matched then delete', /MERGE is not allowed/],
  ['select * into copy_of from core.dim_product', /INTO is not allowed/],
  ['select * from (drop table core.dim_product)', /DROP is not allowed/],
  ["select 1 where exists (copy core.dim_product to 'x.csv')", /COPY is not allowed/],
  ["select 1 from (attach 'x.db' as x)", /ATTACH is not allowed/],
  ['select * from (pragma database_list)', /PRAGMA is not allowed/],
  ['select 1 union all (create table x as select 1)', /CREATE is not allowed/],
  ['select 1\nUNION ALL\nselect * from (truncate core.dim_product)', /TRUNCATE is not allowed/],
  ['select set from core.dim_product', /SET is not allowed here.*put it in double quotes/],
  // Brackets that would close the wrapper early.
  ['select 1) as q; drop table core.dim_product; select * from (select 2', /one statement/],
  ['select 1) union all (select 2', /brackets do not match/],
  ['select (1', /brackets do not match/],
  ['select 1)', /brackets do not match/],
];

const ALLOWED: string[] = [
  'select 1 as one',
  '  SELECT count(*) AS n FROM core.dim_product  ;  ',
  'select count(*) as n from core.dim_product; -- done',
  'with p as (select * from core.dim_product) select count(*) as n from p',
  'WITH p AS (SELECT 1 AS x), q AS (SELECT x + 1 AS y FROM p) SELECT * FROM p, q',
  "select 'drop table x; delete from y -- /* $$' as s",
  "select 'it''s' as s, ';' as t",
  'select 1 as "update", 2 as "set", 3 as "a""b;"',
  'select product_id /* the id; really */ from core.dim_product -- trailing; comment',
  "select * from ops.load_log where status = 'loaded'",
  'select 1 as created, 2 as settings, 3 as dropped, 4 as copy_of, 5 as loaded, 6 as callsign',
  "select date '2026-01-01' as d, cast(interval '1 day' as varchar) as i",
  'select (select max(unit_cost) from core.dim_product) as dearest, (1 + (2 * 3)) as n',
  '-- a note first\nselect 1 as one',
];

test('readOnlySelect refuses everything that is not one plain SELECT, with a reason', () => {
  for (const [sql, reason] of REFUSED) {
    assert.throws(() => readOnlySelect(sql), reason, JSON.stringify(sql));
  }
  assert.throws(() => readOnlySelect(42 as unknown as string), /must be text/);
});

test('readOnlySelect lets ordinary selects through, wrapped with a row cap', () => {
  for (const sql of ALLOWED) {
    const guarded = readOnlySelect(sql);
    assert.ok(guarded.startsWith('select *\nfrom (\n') && guarded.endsWith(`\n) as capped\nlimit ${SQL_ROW_CAP}`), sql);
  }
  // The statement goes in as written, less its closing semicolon.
  assert.equal(readOnlySelect("select 'a;b' as s ; "), `select *\nfrom (\nselect 'a;b' as s \n) as capped\nlimit ${SQL_ROW_CAP}`);
  // A closing line comment cannot comment out the wrapper's bracket.
  assert.match(readOnlySelect('select 1 -- note'), /select 1 -- note\n\) as capped/);
});

// ------------------------------------------------------------------------------------------------ the facade, end to end

describe('a platform on the test project', () => {
  let engine: Engine;
  let platform: Platform;
  let first: RunReport;
  const progress: Progress[] = [];
  const reports: RunReport[] = [];

  const FAULTS: Record<number, Fault[]> = {
    2: [{ kind: 'duplicate', source: 'shop', table: 'orders' }],
    5: [{ kind: 'rename_column', source: 'shop', table: 'orders', column: 'quantity', to: 'qty' }],
    9: [{ kind: 'bad_values', source: 'shop', table: 'orders', column: 'quantity', share: 0.1 }],
    12: [{ kind: 'missing', source: 'stock', table: 'levels' }],
    13: [{ kind: 'missing', source: 'stock', table: 'levels' }],
    14: [{ kind: 'missing', source: 'stock', table: 'levels' }],
    15: [{ kind: 'missing', source: 'stock', table: 'levels' }],
    20: [{ kind: 'drop_column', source: 'bank', table: 'flows', column: 'memo' }],
  };

  before(async () => {
    ({ engine, platform } = await opened());
    first = await platform.start((p) => progress.push(p));
  });
  after(() => engine.close());

  test('start loads the first export, builds and tests the models, and says what it is doing', async () => {
    assert.equal(platform.today, '2026-03-31');
    assert.equal(platform.project, project);
    assert.equal(first.day, '2026-03-31');
    assert.deepEqual(first.steps.map((s) => s.kind), [...Array(5).fill('load'), ...Array(10).fill('model'), 'test', 'alert']);
    assert.ok(first.steps.every((s) => s.status === 'ok' || s.kind === 'alert'));
    // No timer was given, so nothing claims to have taken any time.
    assert.ok(first.steps.every((s) => s.ms === 0));
    assert.deepEqual(first.loads.map((l) => [`${l.source}.${l.table}`, l.status]), [
      ['bank.flows', 'loaded'],
      ['shop.customers', 'loaded'],
      ['shop.orders', 'loaded'],
      ['shop.products', 'loaded'],
      ['stock.levels', 'loaded'],
    ]);
    assert.equal(first.tests.length, 19);
    assert.ok(first.tests.every((t) => t.passed));
    assert.deepEqual(first.steps[15], { step: 'tests', kind: 'test', status: 'ok', rows: 19, ms: 0, detail: '19 checks passed' });
    // The alerts for the first day are worked out too. The notes wait for the first day run.
    assert.deepEqual(first.alerts.map((a) => a.rule), ['revenue-drop']);
    assert.deepEqual(first.steps[16], { step: 'alerts', kind: 'alert', status: 'warning', rows: 1, ms: 0, detail: '1 alert: Revenue fell week on week' });
    assert.deepEqual(first.digests, []);
    assert.deepEqual(platform.runs(), [first]);
    platform.runs().pop();
    assert.equal(platform.runs().length, 1, 'runs() hands out a copy');

    // Progress: every step counted, in order, in sentences.
    assert.deepEqual(progress.map((p) => p.phase), ['sources', 'sources', ...Array(5).fill('ingest'), ...Array(10).fill('models'), 'tests', 'semantic', 'semantic', 'dashboards']);
    assert.deepEqual(progress.map((p) => p.done), Array.from({ length: 21 }, (_, i) => i));
    assert.ok(progress.every((p) => p.total === 20));
    const said = progress.map((p) => p.message);
    assert.equal(said[0], 'Writing the source files for Quellmoor Trade Supply');
    assert.equal(said[1], '5 source files ready, with everything up to 31 Mar 2026');
    const orders = first.loads[2].rowsLoaded;
    assert.equal(said[4], `Loaded shop.orders: ${String(orders).replace(/\B(?=(\d{3})+$)/, ',')} rows`);
    assert.match(said[4], /^Loaded shop\.orders: \d,\d{3} rows$/);
    assert.ok(said.includes('Built core.fact_order_line: 6,000 rows'));
    assert.equal(said[17], '19 checks passed');
    assert.equal(said[18], 'Profiled the data along 7 dimensions');
    assert.equal(said[19], '1 alert: Revenue fell week on week');
    assert.match(said[20], /^Laid out 4 dashboards with \d+ tiles$/);

    // The run is on record in the warehouse.
    const logged = await platform.sql("select seq, step, kind, status, rows, detail from ops.run_log where day = date '2026-03-31' order by seq");
    assert.deepEqual(
      logged.rows.map((r) => [r.step, r.kind, r.status, r.rows, r.detail]),
      first.steps.map((s) => [s.step, s.kind, s.status, s.rows ?? null, s.detail]),
    );
  });

  test('the profile, the dashboards, the catalogue and the suggestions are worked out once per run', async () => {
    assert.deepEqual(platform.profile().dimensions.region, { distinct: 4, values: ['East', 'North', 'South', 'West'] });
    assert.equal(platform.profile().time.orders.max, '2026-03-31');
    assert.equal(platform.profile(), platform.profile());
    assert.equal(platform.dashboards(), platform.dashboards());
    assert.deepEqual(platform.dashboards().map((d) => d.id), ['overview', 'person-owner', 'person-finance', 'person-warehouse']);
    assert.equal(platform.suggestions(), platform.suggestions());
    assert.ok(platform.suggestions().length > 0);
    assert.equal(await platform.catalog(), await platform.catalog());
  });

  test('sql runs a plain select, keeps its order, caps its rows and refuses the rest without touching anything', async () => {
    assert.deepEqual((await platform.sql('select count(*) as n from core.dim_product')).rows, [{ n: 24 }]);
    for (const sql of ALLOWED) await platform.sql(sql);
    assert.deepEqual((await platform.sql("select 'drop table x; delete from y' as s")).rows, [{ s: 'drop table x; delete from y' }]);
    assert.deepEqual((await platform.sql('select 1 as "update"')).rows, [{ update: 1 }]);
    const ordered = await platform.sql('select product_key from core.dim_product order by product_key desc');
    assert.deepEqual(ordered.rows.map((r) => r.product_key), Array.from({ length: 24 }, (_, i) => 24 - i));
    const many = await platform.sql('select range as n from range(5000) order by n');
    assert.equal(many.rows.length, SQL_ROW_CAP);
    assert.equal(many.rows[SQL_ROW_CAP - 1].n, SQL_ROW_CAP - 1);
    // The SQL a query compiles to is itself something the table browser will run.
    const q: MetricQuery = { measures: ['revenue'], dimensions: ['region'], time: { grain: 'month', from: '2026-01-01', to: '2026-03-31' } };
    assert.deepEqual((await platform.sql(platform.compile(q)[0])).rows, (await platform.query(q)).rows);

    const before = await platform.catalog();
    for (const [sql, reason] of REFUSED) await assert.rejects(platform.sql(sql), reason, JSON.stringify(sql));
    // Something the check lets through and DuckDB itself turns down is an error too, not a quiet nothing.
    await assert.rejects(platform.sql('select * from no_such_table'));
    const still = await engine.query(
      "select table_schema || '.' || table_name as name from information_schema.tables where table_schema in ('raw','staging','core','mart','ops','main') and table_type = 'BASE TABLE' order by 1",
    );
    assert.deepEqual(still.rows.map((r) => r.name), before.map((t) => t.name).sort());
    for (const table of before) {
      assert.equal((await engine.query(`select count(*) as n from ${table.name}`)).rows[0].n, table.rows, table.name);
    }
  });

  test('thirty days, with a few things going wrong on the way', async () => {
    for (let n = 1; n <= 30; n++) {
      const report = await platform.advance(FAULTS[n]);
      reports.push(report);
      assert.equal(report.day, addDays('2026-03-31', n));
      assert.equal(platform.today, report.day);
    }
    assert.equal(platform.today, '2026-04-30');
    assert.deepEqual(platform.runs(), [first, ...reports]);

    for (const report of reports) {
      // The loader keeps bad files out, so the models build and the checks pass whatever arrives.
      const models = report.steps.filter((s) => s.kind === 'model');
      assert.equal(models.length, 10);
      assert.ok(models.every((s) => s.status === 'ok'), report.day);
      assert.ok(report.tests.length === 19 && report.tests.every((t) => t.passed), report.day);
      assert.deepEqual(report.steps.slice(-3).map((s) => s.step), ['tests', 'alerts', 'digests']);
      assert.equal(report.steps.filter((s) => s.kind === 'load').length, report.loads.length);
      // Notes go out on their days and no others.
      const due = [...(weekday(report.day) === 0 ? ['owner-week'] : []), ...(report.day.endsWith('-01') ? ['finance-month'] : [])];
      assert.deepEqual(report.digests.map((d) => d.rule), due, report.day);
      const digests = report.steps[report.steps.length - 1];
      assert.equal(digests.status, due.length > 0 ? 'ok' : 'skipped');
    }
    const day = (n: number): RunReport => reports[n - 1];
    const problems = (n: number): string[] => day(n).alerts.filter((a) => a.rule === 'file-problems').map((a) => a.severity);

    assert.deepEqual(day(1).digests.map((d) => [d.to, d.title]), [['finance', 'The month in figures: Mar 2026']]);
    assert.equal(day(1).steps[day(1).steps.length - 1].detail, '1 note written, for Tobias Renn');

    assert.deepEqual(day(2).loads.filter((l) => l.table === 'orders').map((l) => l.status).sort(), ['loaded', 'skipped']);
    assert.deepEqual(problems(2), ['info']);
    assert.equal(day(2).steps.find((s) => s.status === 'skipped' && s.kind === 'load')?.detail, 'same file already loaded');
    // Information alone does not mark the alert step as a warning.
    assert.equal(day(2).steps.find((s) => s.kind === 'alert')?.status, day(2).alerts.every((a) => a.severity === 'info') ? 'ok' : 'warning');

    assert.equal(day(5).loads.find((l) => l.table === 'orders')?.status, 'quarantined');
    assert.deepEqual(problems(5), ['problem']);
    const quarantined = day(5).steps.find((s) => s.step === 'landing/shop/orders/2026-04-05.csv');
    assert.equal(quarantined?.status, 'failed');
    assert.match(quarantined?.detail ?? '', /^Quarantined: required column missing: quantity/);
    assert.equal(day(5).steps.find((s) => s.kind === 'alert')?.status, 'warning');

    assert.ok((day(9).loads.find((l) => l.table === 'orders')?.rowsRejected ?? 0) > 0);
    assert.deepEqual(problems(9), ['warning']);
    assert.equal(day(9).steps.find((s) => s.step.includes('/orders/'))?.status, 'warning');

    // Four days without a stock count: late on the fourth, said once.
    const late = reports.flatMap((r) => r.alerts.filter((a) => a.rule === 'late-files').map((a) => [r.day, a.title]));
    assert.deepEqual(late, [['2026-04-15', 'Source file late: stock.levels']]);
    assert.deepEqual(problems(20), ['warning']);
    // Days with no fault raise no file problems.
    for (let n = 1; n <= 30; n++) if (FAULTS[n] === undefined || FAULTS[n][0].kind === 'missing') assert.deepEqual(problems(n), [], `day ${n}`);

    // The orders that were kept out on the 5th are not in the warehouse.
    const gap = await platform.query({ measures: ['orders'], time: { grain: 'day', from: '2026-04-04', to: '2026-04-06' } });
    assert.deepEqual(gap.rows.map((r) => (r.orders as number) > 0), [true, false, true]);

    // Everything the runs did is on record.
    const all = [first, ...reports];
    const count = async (table: string): Promise<number> => Number((await platform.sql(`select count(*) as n from ${table}`)).rows[0].n);
    assert.equal(await count('ops.run_log'), all.reduce((sum, r) => sum + r.steps.length, 0));
    assert.equal(await count('ops.alerts'), all.reduce((sum, r) => sum + r.alerts.length, 0));
    assert.equal(await count('ops.load_log'), all.reduce((sum, r) => sum + r.loads.length, 0));
    assert.equal(await count('ops.test_results'), 19 * 31);
  });

  test('after thirty days: queries, checks and compiled SQL', async () => {
    const byRegion = await platform.query({ measures: ['revenue', 'orders'], dimensions: ['region'], time: { from: '2026-04-01', to: '2026-04-30' } });
    assert.deepEqual(byRegion.columns.map((c) => c.name), ['region', 'revenue', 'orders']);
    assert.equal(byRegion.rows.length, 4);
    const total = await platform.query({ measures: ['revenue'], time: { from: '2026-04-01', to: '2026-04-30' } });
    const sum = byRegion.rows.reduce((s, r) => s + (r.revenue as number), 0);
    assert.ok(Math.abs(sum - (total.rows[0].revenue as number)) < 0.01);
    // "to" is today unless the query says otherwise.
    const open = await platform.query({ measures: ['stock_on_hand'] });
    const asOf = await platform.query({ measures: ['stock_on_hand'], time: { to: '2026-04-30' } });
    assert.deepEqual(open.rows, asOf.rows);

    assert.deepEqual(platform.check({ measures: ['revenue'], dimensions: ['region'] }), []);
    assert.deepEqual(platform.check({ measures: ['profit'] }).map((p) => p.code), ['unknown_measure']);
    assert.deepEqual(platform.check({ measures: ['net_flow'], dimensions: ['region'] }).map((p) => p.code), ['unreachable_dimension']);
    await assert.rejects(platform.query({ measures: ['profit'] }), QueryError);
    const sql = platform.compile({ measures: ['revenue'], dimensions: ['region'] });
    assert.equal(sql.length, 1);
    assert.match(sql[0], /date '2026-04-30'/);
    assert.equal(platform.compile({ measures: ['irr'] }).length, 1);
  });

  test('after thirty days: every tile of every dashboard returns data', async () => {
    const dashboards = platform.dashboards();
    assert.deepEqual(dashboards.map((d) => d.id), ['overview', 'person-owner', 'person-finance', 'person-warehouse']);
    let tiles = 0;
    for (const dashboard of dashboards) {
      assert.ok(dashboard.tiles.length > 0, dashboard.id);
      for (const tile of dashboard.tiles) {
        tiles += 1;
        const data = await platform.tile(tile);
        assert.equal(data.tile, tile);
        assert.ok(data.result.rows.length > 0, `${dashboard.id} ${tile.id} has no rows`);
        assert.ok(data.result.sql.length > 0);
        // Every row has a value for at least one measure.
        const measures = data.result.columns.filter((c) => c.role === 'measure').map((c) => c.name);
        assert.ok(data.result.rows.some((row) => measures.some((m) => row[m] !== null)), `${dashboard.id} ${tile.id} is all empty`);
        if (tile.kind === 'kpi') {
          assert.equal(data.series?.length, 12, tile.id);
          assert.ok(data.previous !== undefined, tile.id);
        }
        // The ranges were laid out for the day the platform is on now.
        if (tile.query.time?.to !== undefined) assert.equal(tile.query.time.to, '2026-04-30', tile.id);
      }
    }
    assert.ok(tiles >= 12);

    // A dashboard filter narrows a tile that can take it and is left off one that cannot.
    const overview = dashboards[0];
    const bySegment = overview.tiles.find((t) => t.query.dimensions?.includes('segment'));
    assert.ok(bySegment !== undefined);
    const north = await platform.tile(bySegment, [{ dimension: 'region', op: 'in', values: ['North'] }]);
    const everywhere = await platform.tile(bySegment);
    const sumOf = (rows: typeof north.result.rows): number => rows.reduce((s, r) => s + ((r.revenue as number) ?? 0), 0);
    assert.ok(sumOf(north.result.rows) < sumOf(everywhere.result.rows));
    const cash = dashboards[2].tiles.find((t) => t.query.measures.includes('net_flow'));
    assert.ok(cash !== undefined);
    assert.deepEqual((await platform.tile(cash, [{ dimension: 'region', op: 'in', values: ['North'] }])).result.rows, (await platform.tile(cash)).result.rows);
  });

  test('after thirty days: the question box answers, and a follow-up builds on the question before', async () => {
    const one = await platform.ask('What was revenue by region last month?');
    assert.equal(one.question, 'What was revenue by region last month?');
    assert.equal(one.answer.kind, 'result');
    assert.deepEqual(one.answer.query?.measures, ['revenue']);
    assert.deepEqual(one.answer.query?.dimensions, ['region']);
    assert.deepEqual(one.answer.query?.time, { from: '2026-03-01', to: '2026-03-31' });
    assert.equal(one.answer.result?.rows.length, 4);
    assert.ok(one.answer.text.length > 20);
    assert.ok(one.steps.length >= 3 && one.steps.every((s) => s.ms === 0));
    assert.ok(one.steps.some((s) => s.tool === 'run_query' && (s.sql ?? []).length > 0));
    // The figures in the answer are the figures a query gives.
    const direct = await platform.query(one.answer.query as MetricQuery);
    assert.deepEqual(one.answer.result?.rows, direct.rows);

    // "and by segment?" means nothing on its own. It keeps the measure and the month.
    const two = await platform.ask('and by segment?');
    assert.equal(two.answer.kind, 'result');
    assert.deepEqual(two.answer.query?.measures, ['revenue']);
    assert.deepEqual(two.answer.query?.dimensions, ['segment']);
    assert.deepEqual(two.answer.query?.time, { from: '2026-03-01', to: '2026-03-31' });
    assert.equal(two.answer.result?.rows.length, 3);

    const meaning = await platform.ask('What does gross margin mean?');
    assert.equal(meaning.answer.kind, 'definition');
    assert.match(meaning.answer.text, /cost/i);
    assert.ok(meaning.answer.sources.some((s) => s.ref === 'term:gross-margin'));

    const from = await platform.ask('Where does revenue come from?');
    assert.equal(from.answer.kind, 'lineage');
    assert.match(from.answer.text, /shop/);

    const trend = await platform.ask('Show me stock on hand by month this year');
    assert.equal(trend.answer.kind, 'result');
    assert.deepEqual(trend.answer.query?.measures, ['stock_on_hand']);
    assert.equal(trend.answer.query?.time?.grain, 'month');
    assert.equal(trend.answer.result?.rows.length, 4);

    const nonsense = await platform.ask('What is the weather in Lisbon?');
    assert.ok(nonsense.answer.kind === 'decline' || nonsense.answer.kind === 'clarify', nonsense.answer.kind);
    assert.equal(nonsense.answer.result, undefined);
  });

  test('after thirty days: the catalogue, lineage, knowledge search and suggestions', async () => {
    const tables = await platform.catalog();
    const rows = (name: string): number | undefined => tables.find((t) => t.name === name)?.rows;
    assert.equal(tables.filter((t) => t.layer === 'raw').length, 5);
    assert.equal(rows('ops.alerts'), [first, ...reports].reduce((sum, r) => sum + r.alerts.length, 0));
    assert.equal(rows('core.dim_product'), 24);
    assert.ok((rows('core.fact_order_line') as number) > 6000);
    assert.ok(tables.find((t) => t.name === 'ops.alerts')?.columns.some((c) => c.name === 'period' && (c.description ?? '').length > 0));
    assert.ok(tables.find((t) => t.name === 'raw.shop__customers')?.columns.some((c) => c.pii === true));

    assert.deepEqual(platform.lineage('margin_pct'), lineageOf(project, 'margin_pct'));
    assert.throws(() => platform.lineage('profit'), /no measure called "profit"/);

    const hits = platform.searchKnowledge('what counts as revenue');
    assert.equal(hits[0].ref, 'term:revenue');
    assert.ok(hits.length <= 5);
    assert.equal(platform.searchKnowledge('revenue', 2).length, 2);
    assert.deepEqual(platform.searchKnowledge('zeppelin'), []);

    const offered = platform.suggestions();
    assert.ok(offered.length >= 3);
    assert.ok(offered.every((q) => typeof q === 'string' && q.length > 5));
    assert.equal(new Set(offered).size, offered.length);
    // A question it offers is one it can answer.
    const answer = await platform.ask(offered[0]);
    assert.ok(answer.answer.kind !== 'decline' && answer.answer.kind !== 'clarify', `${offered[0]} -> ${answer.answer.kind}`);
  });
});

// ------------------------------------------------------------------------------------------------ rules of the road

test('nothing can be asked before start, start happens once, and one run goes at a time', async () => {
  const { engine, platform } = await opened();
  try {
    const early = /Nothing is loaded yet\. Call start\(\) first\./;
    await assert.rejects(platform.query({ measures: ['revenue'] }), early);
    assert.throws(() => platform.profile(), early);
    assert.throws(() => platform.dashboards(), early);
    assert.throws(() => platform.suggestions(), early);
    await assert.rejects(platform.catalog(), early);
    await assert.rejects(platform.tile({ id: 't', kind: 'kpi', title: 'T', query: { measures: ['revenue'] }, width: 3, why: 'A test.' }), early);
    await assert.rejects(platform.sql('select 1'), early);
    await assert.rejects(platform.ask('What was revenue last month?'), early);
    await assert.rejects(platform.advance(), early);
    assert.deepEqual(platform.runs(), []);
    assert.equal(platform.today, '2026-03-31');
    // What only needs the project's files works straight away, and bad SQL is refused either way.
    assert.deepEqual(platform.check({ measures: ['revenue'] }), []);
    assert.equal(platform.compile({ measures: ['revenue'] }).length, 1);
    assert.ok(platform.lineage('revenue').nodes.length > 5);
    assert.ok(platform.searchKnowledge('stock').length > 0);
    await assert.rejects(platform.sql('drop table x'), /starts with SELECT or WITH/);

    const starting = platform.start();
    await assert.rejects(platform.advance(), /A run is already going/);
    await assert.rejects(platform.start(), /A run is already going/);
    await starting;
    await assert.rejects(platform.start(), /Already started/);

    const running = platform.advance();
    await assert.rejects(platform.advance(), /A run is already going/);
    assert.equal((await running).day, '2026-04-01');
    assert.equal((await platform.advance()).day, '2026-04-02');
    assert.equal(platform.runs().length, 3);
  } finally {
    await engine.close();
  }
});

test('the clock stops at the end of the calendar', async () => {
  const short: Project = { ...project, info: { ...project.info, calendar: { ...project.info.calendar, end: '2026-04-02' } } };
  const { engine, platform } = await opened(short);
  try {
    await platform.start();
    await platform.advance();
    await platform.advance();
    assert.equal(platform.today, '2026-04-02');
    await assert.rejects(platform.advance(), /^Error: The calendar ends on 2 Apr 2026\. There are no more days to run\.$/);
    await assert.rejects(platform.advance([{ kind: 'missing', source: 'shop', table: 'orders' }]), /calendar ends/);
    assert.equal(platform.today, '2026-04-02');
    assert.equal(platform.runs().length, 3);
    // It still answers.
    assert.equal((await platform.query({ measures: ['orders'] })).rows.length, 1);
  } finally {
    await engine.close();
  }
});

test('with a timer every step is timed by it, in runs and in the question box', async () => {
  let ticks = 0;
  const { engine, platform } = await opened(project, { timer: () => (ticks += 5) });
  try {
    const first = await platform.start();
    assert.ok(first.steps.every((s) => s.ms > 0 && s.ms % 5 === 0), JSON.stringify(first.steps.map((s) => s.ms)));
    const next = await platform.advance();
    assert.ok(next.steps.every((s) => s.ms > 0 && s.ms % 5 === 0));
    const turn = await platform.ask('What was revenue last month?');
    assert.ok(turn.steps.length > 0 && turn.steps.every((s) => s.ms >= 0 && s.ms % 5 === 0));
    assert.ok(turn.steps.some((s) => s.ms > 0));
    const logged = await platform.sql('select min(ms) as least from ops.run_log');
    assert.ok((logged.rows[0].least as number) >= 5);
  } finally {
    await engine.close();
  }
});

test('a model that will not build is reported, and the rest still runs', async () => {
  const broken: Project = {
    ...project,
    models: project.models.map((m) => (m.name === 'staging.stg_bank_flows' ? { ...m, sql: 'select no_such_column from src.bank__flows' } : m)),
  };
  const { engine, platform } = await opened(broken);
  try {
    const said: string[] = [];
    const report = await platform.start((p) => said.push(p.message));
    const status = (name: string): string | undefined => report.steps.find((s) => s.step === name)?.status;
    assert.equal(status('staging.stg_bank_flows'), 'failed');
    assert.equal(status('core.fact_cashflow'), 'skipped');
    assert.equal(status('core.fact_order_line'), 'ok');
    assert.ok(said.some((m) => /^Could not build staging\.stg_bank_flows: .*no_such_column/.test(m)));
    assert.ok(said.includes('Skipped core.fact_cashflow: Not built: it reads staging.stg_bank_flows, which failed.'));
    // Its checks cannot run. They are reported as failed and raise the alert for failed checks.
    const failed = report.tests.filter((t) => !t.passed);
    assert.deepEqual([...new Set(failed.map((t) => t.model))], ['core.fact_cashflow']);
    assert.equal(report.steps.find((s) => s.kind === 'test')?.status, 'failed');
    assert.match(report.steps.find((s) => s.kind === 'test')?.detail ?? '', /^2 of 19 checks failed: unique\(flow_id\) on core\.fact_cashflow; /);
    assert.deepEqual(report.alerts.filter((a) => a.rule === 'failed-checks').map((a) => a.severity), ['problem', 'problem']);
    // The measures on the tables that did build still answer, and the rest say why they cannot.
    assert.equal((await platform.query({ measures: ['revenue'] })).rows.length, 1);
    await assert.rejects(platform.query({ measures: ['net_flow'] }));
    assert.ok(platform.dashboards().length > 0);
    // The next day runs too, and does not raise the same failure twice.
    const next = await platform.advance();
    assert.equal(next.steps.find((s) => s.step === 'staging.stg_bank_flows')?.status, 'failed');
    assert.deepEqual(next.alerts.filter((a) => a.rule === 'failed-checks'), []);
  } finally {
    await engine.close();
  }
});

// ------------------------------------------------------------------------------------------------ determinism

test('two platforms on the same seed give the same JSON for runs, queries, dashboards and answers', async () => {
  const faults: Record<number, Fault[]> = {
    3: [{ kind: 'duplicate', source: 'shop', table: 'orders' }],
    6: [{ kind: 'bad_values', source: 'shop', table: 'orders', column: 'unit_price', share: 0.15 }],
    8: [{ kind: 'rename_column', source: 'stock', table: 'levels', column: 'on_hand', to: 'units' }],
  };
  const queries: MetricQuery[] = [
    { measures: ['revenue', 'margin_pct', 'orders'], dimensions: ['region'] },
    { measures: ['revenue'], dimensions: ['customer'], limit: 10 },
    { measures: ['stock_on_hand'], dimensions: ['category'], time: { grain: 'week', from: '2026-03-01' } },
    { measures: ['net_flow', 'irr'], dimensions: ['account'] },
    { measures: ['avg_order_value', 'customers', 'revenue_to_date'], time: { grain: 'month' } },
  ];
  const questions = ['What was revenue by region last month?', 'and by segment?', 'Why did revenue change last week?', 'What does stock on hand mean?', 'Where does margin come from?', 'top 5 products by units sold this year'];

  const everything = async (from: Project): Promise<string> => {
    const { engine, platform } = await opened(from);
    try {
      const progress: Progress[] = [];
      await platform.start((p) => progress.push(p));
      for (let n = 1; n <= 10; n++) await platform.advance(faults[n]);
      const out: unknown[] = [progress, platform.runs(), platform.profile(), platform.suggestions()];
      for (const q of queries) out.push(await platform.query(q), platform.compile(q));
      const dashboards = platform.dashboards();
      out.push(dashboards);
      for (const dashboard of dashboards) for (const tile of dashboard.tiles) out.push(await platform.tile(tile));
      for (const question of questions) out.push(await platform.ask(question));
      out.push(await platform.catalog());
      out.push((await platform.sql('select * from ops.alerts order by day, rule, period')).rows);
      out.push((await platform.sql('select * from ops.run_log order by day, seq')).rows);
      return JSON.stringify(out);
    } finally {
      await engine.close();
    }
  };

  const [a, b] = await Promise.all([everything(project), everything(project)]);
  assert.ok(a.length > 100000);
  assert.equal(a, b);
  // And a different seed is a different business.
  const other = await everything({ ...project, info: { ...project.info, seed: project.info.seed + 1 } });
  assert.notEqual(other, a);
});

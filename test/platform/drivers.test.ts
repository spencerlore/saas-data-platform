import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { comparePeriods, concentration, CONTEXT_LIMIT, driversBy, EXPLAINS, explainChange, findDrivers, NO_DIMENSION_VALUE, NOTABLE, partsAddUp, rankByConcentration, totalChange } from '../../platform/drivers.ts';
import type { DriverRow } from '../../platform/drivers.ts';
import { QueryError } from '../../platform/semantic.ts';
import type { Engine, Project, Result, Row, SemanticModel } from '../../platform/types.ts';
import { startedFixture } from './fixture.ts';

let engine: Engine;
let project: Project;
let model: SemanticModel;
let today: string;

before(async () => {
  const started = await startedFixture();
  engine = started.engine;
  project = started.project;
  model = project.semantic;
  today = project.info.calendar.today;
});

after(async () => {
  await engine.close();
});

const JAN = { from: '2026-01-01', to: '2026-01-31' };
const FEB = { from: '2026-02-01', to: '2026-02-28' };
const Q3 = { from: '2025-07-01', to: '2025-09-30' };
const Q4 = { from: '2025-10-01', to: '2025-12-31' };

const close = (a: number | null, b: number | null): boolean => (a === null || b === null ? a === b : Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b)));

/** One value from hand-written SQL. */
async function one(sql: string): Promise<number | null> {
  const result = await engine.query(sql);
  const value = result.rows[0]?.[result.columns[0].name];
  return typeof value === 'number' ? value : null;
}

const between = (range: { from: string; to: string }): string => `l.order_date between date '${range.from}' and date '${range.to}'`;
const ORDER_LINES = 'core.fact_order_line l left join core.dim_customer c on c.customer_key = l.customer_key left join core.dim_product p on p.product_key = l.product_key';

/** An aggregate over order lines by one column in two periods, written out by hand: value, current, previous. */
async function byHand(column: string, aggregate: string, current: { from: string; to: string }, previous: { from: string; to: string }, where = 'true'): Promise<Map<string, { current: number | null; previous: number | null }>> {
  const side = (range: { from: string; to: string }): string =>
    `select ${column} as v, ${aggregate} as x from ${ORDER_LINES} where ${between(range)} and ${where} group by 1`;
  const result = await engine.query(
    `with cur as (${side(current)}), prev as (${side(previous)})
     select coalesce(cur.v, prev.v) as v, cur.x as cur_x, prev.x as prev_x
     from cur full join prev on cur.v is not distinct from prev.v
     order by 1`,
  );
  const out = new Map<string, { current: number | null; previous: number | null }>();
  for (const row of result.rows) {
    out.set(row.v === null ? NO_DIMENSION_VALUE : String(row.v), {
      current: typeof row.cur_x === 'number' ? row.cur_x : null,
      previous: typeof row.prev_x === 'number' ? row.prev_x : null,
    });
  }
  return out;
}

const REVENUE = "sum(l.revenue) filter (where l.status <> 'returned')";
const COST = "sum(l.cost) filter (where l.status <> 'returned')";

function sortedBySize(rows: DriverRow[]): boolean {
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1];
    const b = rows[i];
    if (a.change === null && b.change !== null) return false;
    if (a.change === null || b.change === null) {
      if (a.change === null && b.change === null && a.value > b.value) return false;
      continue;
    }
    if (Math.abs(a.change) < Math.abs(b.change)) return false;
    if (Math.abs(a.change) === Math.abs(b.change) && a.value > b.value) return false;
  }
  return true;
}

/** An engine that answers from a list, one result for each query in turn. It records the SQL it was given. */
function canned(results: Row[][]): { engine: Engine; seen: string[] } {
  const seen: string[] = [];
  let at = 0;
  const fake: Engine = {
    exec: async () => {},
    query: async (sql: string): Promise<Result> => {
      seen.push(sql);
      const rows = results[at++] ?? [];
      return { columns: Object.keys(rows[0] ?? {}).map((name) => ({ name, type: 'VARCHAR' })), rows };
    },
    putFile: async () => {},
    dropFile: async () => {},
    close: async () => {},
  };
  return { engine: fake, seen };
}

describe('partsAddUp', () => {
  test('sums and counts add up, and so do sums added and taken away', () => {
    for (const name of ['revenue', 'cost', 'units', 'returned_revenue', 'net_flow', 'gross_margin', 'revenue_to_date']) {
      assert.equal(partsAddUp(model, name), true, name);
    }
  });

  test('ratios, distinct counts, balances and rates of return do not', () => {
    for (const name of ['margin_pct', 'avg_order_value', 'orders', 'customers', 'stock_on_hand', 'irr']) {
      assert.equal(partsAddUp(model, name), false, name);
    }
  });

  test('a measure the model does not have does not add up', () => {
    assert.equal(partsAddUp(model, 'nothing'), false);
  });

  test('a derived measure adds up only when it is plain adding and taking away of measures that do', () => {
    const copy: SemanticModel = structuredClone(model);
    copy.measures.push(
      { name: 'net_sales', label: 'Net sales', format: 'currency', type: 'derived', expr: '({revenue} - {returned_revenue}) + {cost}', description: 'x' },
      { name: 'doubled', label: 'Doubled', format: 'currency', type: 'derived', expr: '{revenue} * 2', description: 'x' },
      { name: 'plus_fee', label: 'Plus fee', format: 'currency', type: 'derived', expr: '{revenue} + 100', description: 'x' },
      { name: 'with_ratio', label: 'With ratio', format: 'currency', type: 'derived', expr: '{revenue} + {margin_pct}', description: 'x' },
      { name: 'of_itself', label: 'Of itself', format: 'currency', type: 'derived', expr: '{of_itself} + {revenue}', description: 'x' },
      { name: 'row_count', label: 'Rows', format: 'integer', type: 'count', fact: 'orders', expr: '*', description: 'x' },
      { name: 'average_line', label: 'Average line', format: 'currency', type: 'avg', fact: 'orders', expr: 'f.revenue', description: 'x' },
    );
    assert.equal(partsAddUp(copy, 'net_sales'), true);
    assert.equal(partsAddUp(copy, 'doubled'), false);
    assert.equal(partsAddUp(copy, 'plus_fee'), false);
    assert.equal(partsAddUp(copy, 'with_ratio'), false);
    assert.equal(partsAddUp(copy, 'of_itself'), false);
    assert.equal(partsAddUp(copy, 'row_count'), true);
    assert.equal(partsAddUp(copy, 'average_line'), false);
  });
});

describe('concentration', () => {
  const rows = (...changes: (number | null)[]) => changes.map((change) => ({ change }));

  test('is 0 when every value moved by the same amount', () => {
    assert.equal(concentration(rows(-5, -5, -5, -5)), 0);
    assert.equal(concentration(rows(5, -5)), 0);
  });

  test('is 1 when one value moved and the rest stood still', () => {
    assert.equal(concentration(rows(-40, 0, 0, 0)), 1);
    assert.equal(concentration(rows(0, 7)), 1);
  });

  test('is 0 with fewer than two values, or when nothing moved', () => {
    assert.equal(concentration([]), 0);
    assert.equal(concentration(rows(12)), 0);
    assert.equal(concentration(rows(0, 0, 0)), 0);
    assert.equal(concentration(rows(3, null)), 0);
  });

  test('leaves out values with no change to speak of, and takes no notice of scale', () => {
    assert.equal(concentration(rows(-39, -5, -3, -1, null)), concentration(rows(-39, -5, -3, -1)));
    assert.ok(Math.abs(concentration(rows(-39, -5, -3, -1)) - concentration(rows(-390, -50, -30, -10))) < 1e-12);
  });

  test('is higher the more one value carries', () => {
    const spread = concentration(rows(-12, -11, -13, -12));
    const leaning = concentration(rows(-30, -8, -6, -4));
    const single = concentration(rows(-45, -1, -1, -1));
    assert.ok(spread < 0.01);
    assert.ok(spread < leaning && leaning < single && single < 1);
  });

  test('rankByConcentration puts the most concentrated split first and keeps ties in order', () => {
    const even = { dimension: 'even', rows: rows(-5, -5, -5) };
    const sharp = { dimension: 'sharp', rows: rows(-14, -1, 0) };
    const flat = { dimension: 'flat', rows: rows(0, 0) };
    assert.deepEqual(rankByConcentration([even, flat, sharp]).map((s) => s.dimension), ['sharp', 'even', 'flat']);
    assert.deepEqual(rankByConcentration([flat, even]).map((s) => s.dimension), ['flat', 'even']);
  });
});

describe('explainChange', () => {
  /** A split from [value, change] pairs. Before and after are made up to fit: only the change is reasoned about. */
  const split = (dimension: string, ...changes: [string, number | null][]): { dimension: string; rows: DriverRow[] } => ({
    dimension,
    rows: changes.map(([value, change]) => ({ value, previous: 100, current: change === null ? null : 100 + change, change })),
  });
  const named = (mover: { dimension: string; row: DriverRow } | undefined): string | undefined => (mover === undefined ? undefined : `${mover.dimension}=${mover.row.value}`);

  // One company is 9.9 of a 10.8 fall. Its fund fell by more than the whole, because another fund rose.
  const WRITE_DOWN = [
    split('fund', ['Fund I', 0.3], ['Fund II', -11.9], ['Fund III', 0.8]),
    split('company', ['Brackenvolt', -9.9], ['Ushvohir', -1.4], ['Thokakev', 1.3], ['Brifentav', -1.1], ['Briostwem', 1.0], ['Vocidlom', -0.7]),
    split('sector', ['climate hardware', -9.9], ['health software', 1.3], ['fintech', -2.2]),
    split('stage', ['seed', -11.0], ['series A', 0.2]),
  ];

  test('the limits are a half, a quarter and two', () => {
    assert.deepEqual([EXPLAINS, NOTABLE, CONTEXT_LIMIT], [0.5, 0.25, 2]);
  });

  test('the lead is the most specific dimension where one value is at least half of the change', () => {
    const found = explainChange(-10.8, WRITE_DOWN);
    assert.equal(named(found.lead), 'company=Brackenvolt');
    assert.equal(found.explains, true);
    assert.equal(found.lead?.change, -9.9);
    assert.ok(Math.abs((found.lead?.share ?? 0) - 9.9 / 10.8) < 1e-12);
    assert.equal(found.finest, 'company');
    // Concentration, which this replaces for measures that add up, puts the two-value split first.
    assert.equal(rankByConcentration(WRITE_DOWN)[0].dimension, 'stage');
    // Every dimension's top mover in the direction of the total, in the order given. A share can be above 1.
    assert.deepEqual(found.movers.map(named), ['fund=Fund II', 'company=Brackenvolt', 'sector=climate hardware', 'stage=seed']);
    assert.ok(found.movers[0].share > 1);
  });

  test('how specific a dimension is goes by the counts given, or by the values in the split', () => {
    // By the split alone the six companies are the most specific. Told there are forty sectors, the sector is.
    assert.equal(named(explainChange(-10.8, WRITE_DOWN, { sizes: { sector: 40, company: 38 } }).lead), 'sector=climate hardware');
    assert.equal(explainChange(-10.8, WRITE_DOWN, { sizes: { sector: 40, company: 38 } }).finest, 'sector');
    // Equally specific: the larger share leads.
    const tied = [split('a', ['x', -6], ['y', -4]), split('b', ['p', -8], ['q', -2])];
    assert.equal(named(explainChange(-10, tied).lead), 'b=p');
  });

  test('context is up to two other dimensions that also explain half, coarsest first, kin of the lead before the rest', () => {
    // With nothing known about tables: the two coarsest, in the order given when they tie.
    assert.deepEqual(explainChange(-10.8, WRITE_DOWN).context.map(named), ['stage=seed', 'fund=Fund II']);
    assert.deepEqual(explainChange(-10.8, WRITE_DOWN, { sizes: { fund: 3, stage: 3, sector: 6, company: 38 } }).context.map(named), ['fund=Fund II', 'stage=seed']);
    // A company's sector sits on the company's own table, so it is taken before the other coarse splits. Coarsest still reads first.
    const tables = { fund: 'dim_fund', company: 'dim_company', sector: 'dim_company', stage: 'dim_holding' };
    const kin = explainChange(-10.8, WRITE_DOWN, { sizes: { fund: 3, stage: 3, sector: 6, company: 38 }, tables });
    assert.deepEqual(kin.context.map(named), ['fund=Fund II', 'sector=climate hardware']);
    // A dimension whose top mover is under half is no context.
    const weak = [...WRITE_DOWN, split('partner', ['A', -5], ['B', -4], ['C', -1.8])];
    assert.ok(!explainChange(-10.8, weak).context.some((m) => m.dimension === 'partner'));
  });

  test('with no value at half, the largest share leads when it is at least a quarter; under that nothing stands out', () => {
    const rise = [
      split('company', ['Ushvohir', 0.48], ['Tallybrook', -1.7], ['A', 0.4], ['B', 0.4], ['C', 0.4], ['D', 0.4], ['E', 0.4], ['F', 0.4], ['G', 0.4], ['H', 0.4], ['I', 0.4], ['J', 0.4], ['K', 0.42]),
      split('sector', ['security software', 1.1], ['industrial automation', 0.9], ['health software', 0.9], ['fintech', -0.7], ['developer tools', 0.7], ['climate hardware', 0.6]),
    ];
    const found = explainChange(3.5, rise);
    assert.equal(named(found.lead), 'sector=security software');
    assert.equal(found.explains, false);
    assert.deepEqual(found.context, []);
    // The value a net figure hides: at the most specific dimension, the biggest move the other way, when it is a quarter of the total's size.
    assert.equal(named(found.counter), 'company=Tallybrook');
    assert.equal(found.counter?.change, -1.7);
    assert.ok((found.counter?.share ?? 0) < 0);

    const spread = explainChange(-20, [split('region', ['East', -5.5], ['North', -5], ['South', -4.8], ['West', -4.7])]);
    assert.equal(named(spread.lead), 'region=East');
    const thin = explainChange(-20, [split('region', ['A', -4.5], ['B', -4], ['C', -4], ['D', -4], ['E', -3.5])]);
    assert.equal(thin.lead, undefined);
    assert.equal(thin.explains, false);
    assert.equal(thin.finest, 'region');
  });

  test('a counter-mover under a quarter of the total is not named, and it is looked for only at the most specific dimension', () => {
    assert.equal(explainChange(-10.8, WRITE_DOWN).counter, undefined);
    assert.equal(named(explainChange(-4, WRITE_DOWN).counter), 'company=Thokakev');
    // Fund III rose 0.8, more than a quarter of a fall of 3, but funds are not the most specific split here.
    assert.equal(named(explainChange(-3, WRITE_DOWN).counter), 'company=Thokakev');
    assert.equal(explainChange(-3, [WRITE_DOWN[0]]).counter?.row.value, 'Fund III');
  });

  test('two values tied for the largest move are no top mover: neither stands out from the other', () => {
    const even = explainChange(-20, [split('region', ['East', -5], ['North', -5], ['South', -5], ['West', -5])]);
    assert.equal(even.lead, undefined);
    assert.deepEqual(even.movers, []);
    const halves = explainChange(-20, [split('region', ['East', -10], ['North', -10]), split('segment', ['Trade', -14], ['Retail', -6])]);
    assert.equal(named(halves.lead), 'segment=Trade');
  });

  test('only values that moved the way the total did can explain it; a value with no change is passed over', () => {
    const found = explainChange(5, [split('region', ['East', -40], ['North', 4], ['South', null], ['West', 1])]);
    assert.equal(named(found.lead), 'region=North');
    assert.equal(named(found.counter), 'region=East');
    assert.equal(explainChange(5, [split('region', ['East', -40], ['South', null])]).lead, undefined);
  });

  test('with no change in the total there is nothing to explain', () => {
    for (const total of [0, null, Number.NaN]) {
      assert.deepEqual(explainChange(total, WRITE_DOWN), { explains: false, context: [], movers: [] });
    }
    assert.deepEqual(explainChange(-5, []), { explains: false, context: [], movers: [] });
  });
});

describe('findDrivers on the test project', () => {
  test('the totals are the measure in each period', async () => {
    const found = await findDrivers(engine, model, { measure: 'revenue', current: FEB, previous: JAN, dimensions: [] }, today);
    assert.ok(close(found.total.current, await one(`select ${REVENUE} from core.fact_order_line l where ${between(FEB)}`)));
    assert.ok(close(found.total.previous, await one(`select ${REVENUE} from core.fact_order_line l where ${between(JAN)}`)));
    assert.deepEqual(found.by, []);
    assert.equal(found.sql.length, 2);
  });

  test('an additive measure: each value against SQL written by hand, and the changes add up to the total change', async () => {
    const found = await findDrivers(engine, model, { measure: 'revenue', current: FEB, previous: JAN, dimensions: ['region', 'segment', 'category'] }, today);
    assert.deepEqual(found.by.map((b) => b.dimension), ['region', 'segment', 'category']);
    assert.equal(found.sql.length, 8);
    const columns: Record<string, string> = { region: 'c.region', segment: 'c.segment', category: 'p.category' };
    const whole = (found.total.current as number) - (found.total.previous as number);
    for (const split of found.by) {
      const expected = await byHand(columns[split.dimension], REVENUE, FEB, JAN);
      assert.equal(split.rows.length, expected.size, split.dimension);
      for (const row of split.rows) {
        const hand = expected.get(row.value);
        assert.ok(hand !== undefined, `${split.dimension} ${row.value}`);
        assert.ok(close(row.current, hand.current), `${split.dimension} ${row.value} current`);
        assert.ok(close(row.previous, hand.previous), `${split.dimension} ${row.value} previous`);
        assert.ok(close(row.change, (hand.current ?? 0) - (hand.previous ?? 0)), `${split.dimension} ${row.value} change`);
      }
      const sum = split.rows.reduce((total, row) => total + (row.change ?? 0), 0);
      assert.ok(Math.abs(sum - whole) < 0.01, `${split.dimension}: ${sum} against ${whole}`);
      assert.ok(sortedBySize(split.rows), split.dimension);
    }
  });

  test('a derived measure made of sums adds up too', async () => {
    const found = await findDrivers(engine, model, { measure: 'gross_margin', current: Q4, previous: Q3, dimensions: ['category'] }, today);
    const expected = await byHand('p.category', `${REVENUE} - ${COST}`, Q4, Q3);
    for (const row of found.by[0].rows) {
      const hand = expected.get(row.value);
      assert.ok(hand !== undefined && close(row.current, hand.current) && close(row.previous, hand.previous), row.value);
    }
    const sum = found.by[0].rows.reduce((total, row) => total + (row.change ?? 0), 0);
    assert.ok(Math.abs(sum - ((found.total.current as number) - (found.total.previous as number))) < 0.01);
  });

  test('a ratio: each value has its own change, and they are not the total change shared out', async () => {
    const found = await findDrivers(engine, model, { measure: 'margin_pct', current: Q4, previous: Q3, dimensions: ['category'] }, today);
    const expected = await byHand('p.category', `(${REVENUE} - ${COST}) / ${REVENUE}`, Q4, Q3);
    assert.equal(found.by[0].rows.length, 4);
    for (const row of found.by[0].rows) {
      const hand = expected.get(row.value);
      assert.ok(hand !== undefined, row.value);
      assert.ok(close(row.current, hand.current) && close(row.previous, hand.previous), row.value);
      assert.ok(close(row.change, (hand.current as number) - (hand.previous as number)), row.value);
    }
    assert.ok(sortedBySize(found.by[0].rows));
    const total = await one(`select (${REVENUE} - ${COST}) / ${REVENUE} from core.fact_order_line l where ${between(Q4)}`);
    assert.ok(close(found.total.current, total));
  });

  test('a balance is compared at the end of each period', async () => {
    const found = await findDrivers(engine, model, { measure: 'stock_on_hand', current: FEB, previous: JAN, dimensions: ['category'] }, today);
    assert.equal(found.total.current, await one(`select sum(on_hand) from mart.fact_stock_daily where snapshot_date = date '2026-02-28'`));
    assert.equal(found.total.previous, await one(`select sum(on_hand) from mart.fact_stock_daily where snapshot_date = date '2026-01-31'`));
    const paint = found.by[0].rows.find((row) => row.value === 'Paint');
    assert.ok(paint !== undefined);
    const at = (day: string) =>
      one(`select sum(s.on_hand) from mart.fact_stock_daily s join core.dim_product p on p.product_key = s.product_key where p.category = 'Paint' and s.snapshot_date = date '${day}'`);
    assert.equal(paint.current, await at('2026-02-28'));
    assert.equal(paint.previous, await at('2026-01-31'));
    assert.equal(paint.change, (paint.current as number) - (paint.previous as number));
  });

  test('filters are applied to the total and to every split', async () => {
    const filters = [{ dimension: 'segment', op: 'in' as const, values: ['Trade'] }];
    const found = await findDrivers(engine, model, { measure: 'revenue', current: FEB, previous: JAN, dimensions: ['region'], filters }, today);
    assert.ok(close(found.total.current, await one(`select ${REVENUE} from ${ORDER_LINES} where ${between(FEB)} and c.segment = 'Trade'`)));
    const expected = await byHand('c.region', REVENUE, FEB, JAN, "c.segment = 'Trade'");
    for (const row of found.by[0].rows) {
      const hand = expected.get(row.value);
      assert.ok(hand !== undefined && close(row.current, hand.current) && close(row.previous, hand.previous), row.value);
    }
    for (const sql of found.sql) assert.match(sql, /segment in \('Trade'\)/);
  });

  test('a value with nothing in one period counts from zero for a sum, and has no change for a ratio', async () => {
    const day = { from: '2026-03-02', to: '2026-03-02' };
    const dayBefore = { from: '2026-02-27', to: '2026-02-27' };
    const sums = await findDrivers(engine, model, { measure: 'revenue', current: day, previous: dayBefore, dimensions: ['customer'] }, today);
    const oneSided = sums.by[0].rows.filter((row) => (row.current === null) !== (row.previous === null));
    assert.ok(oneSided.length > 0, 'the two days share every customer, so this test shows nothing');
    for (const row of oneSided) assert.ok(close(row.change, (row.current ?? 0) - (row.previous ?? 0)), row.value);

    const ratios = await findDrivers(engine, model, { measure: 'avg_order_value', current: day, previous: dayBefore, dimensions: ['customer'] }, today);
    const missing = ratios.by[0].rows.filter((row) => row.current === null || row.previous === null);
    assert.ok(missing.length > 0);
    for (const row of missing) assert.equal(row.change, null, row.value);
    // Rows with no change come last.
    const firstNull = ratios.by[0].rows.findIndex((row) => row.change === null);
    assert.ok(ratios.by[0].rows.slice(firstNull).every((row) => row.change === null));
    assert.ok(sortedBySize(ratios.by[0].rows));
  });

  test('the same request gives the same answer, and a dimension asked for twice is split once', async () => {
    const request = { measure: 'units', current: Q4, previous: Q3, dimensions: ['category', 'region', 'category'] };
    const first = await findDrivers(engine, model, request, today);
    const second = await findDrivers(engine, model, request, today);
    assert.deepEqual(first, second);
    assert.deepEqual(first.by.map((b) => b.dimension), ['category', 'region']);
  });

  test('a measure or a dimension the model cannot answer is refused', async () => {
    await assert.rejects(findDrivers(engine, model, { measure: 'profit', current: FEB, previous: JAN, dimensions: [] }, today), QueryError);
    await assert.rejects(findDrivers(engine, model, { measure: 'net_flow', current: FEB, previous: JAN, dimensions: ['region'] }, today), QueryError);
  });

  test('comparePeriods and driversBy are the two halves of findDrivers', async () => {
    const request = { measure: 'revenue', current: FEB, previous: JAN };
    const whole = await findDrivers(engine, model, { ...request, dimensions: ['segment'] }, today);
    const totals = await comparePeriods(engine, model, request, today);
    const split = await driversBy(engine, model, request, 'segment', today);
    assert.deepEqual(totals.total, whole.total);
    assert.deepEqual(split.rows, whole.by[0].rows);
    assert.deepEqual([...totals.sql, ...split.sql], whole.sql);
  });
});

describe('findDrivers on canned rows', () => {
  test('rows are ordered by the size of the change, ties by name, and a missing value is named', async () => {
    const { engine: fake, seen } = canned([
      [{ revenue: 100 }],
      [{ revenue: 90 }],
      [
        { region: 'West', revenue: 30 },
        { region: 'East', revenue: 30 },
        { region: null, revenue: 12 },
        { region: 'North', revenue: 28 },
      ],
      [
        { region: 'East', revenue: 20 },
        { region: 'West', revenue: 40 },
        { region: 'South', revenue: 30 },
      ],
    ]);
    const found = await findDrivers(fake, model, { measure: 'revenue', current: FEB, previous: JAN, dimensions: ['region'] }, today);
    assert.deepEqual(found.total, { current: 100, previous: 90 });
    assert.deepEqual(found.by[0].rows, [
      { value: 'South', current: null, previous: 30, change: -30 },
      { value: 'North', current: 28, previous: null, change: 28 },
      { value: NO_DIMENSION_VALUE, current: 12, previous: null, change: 12 },
      { value: 'East', current: 30, previous: 20, change: 10 },
      { value: 'West', current: 30, previous: 40, change: -10 },
    ]);
    assert.equal(seen.length, 4);
    assert.deepEqual(found.sql, seen);
    assert.match(seen[0], /2026-02-01/);
    assert.match(seen[1], /2026-01-01/);
  });

  test('a change is free of the stray digits binary arithmetic leaves', async () => {
    const { engine: fake } = canned([[{ revenue: 74853.39 }], [{ revenue: 71874.19 }], [{ region: 'North', revenue: 0.3 }], [{ region: 'North', revenue: 0.1 }]]);
    const found = await findDrivers(fake, model, { measure: 'revenue', current: FEB, previous: JAN, dimensions: ['region'] }, today);
    assert.equal(found.by[0].rows[0].change, 0.2);
    assert.equal(totalChange(model, 'revenue', found.total), 2979.2);
  });

  test('a value that has nothing in either period has no change, and comes last', async () => {
    const { engine: fake } = canned([
      [{ revenue: 10 }],
      [{ revenue: 10 }],
      [
        { order_status: 'returned', revenue: null },
        { order_status: 'shipped', revenue: 10 },
      ],
      [
        { order_status: 'returned', revenue: null },
        { order_status: 'shipped', revenue: 10 },
      ],
    ]);
    const found = await findDrivers(fake, model, { measure: 'revenue', current: FEB, previous: JAN, dimensions: ['order_status'] }, today);
    assert.deepEqual(found.by[0].rows, [
      { value: 'shipped', current: 10, previous: 10, change: 0 },
      { value: 'returned', current: null, previous: null, change: null },
    ]);
  });

  test('totalChange counts a missing total as zero only for a measure that starts from zero', () => {
    assert.equal(totalChange(model, 'revenue', { current: 50, previous: null }), 50);
    assert.equal(totalChange(model, 'customers', { current: null, previous: 4 }), -4);
    assert.equal(totalChange(model, 'margin_pct', { current: 0.3, previous: null }), null);
    assert.equal(totalChange(model, 'stock_on_hand', { current: null, previous: 10 }), null);
    assert.equal(totalChange(model, 'revenue', { current: null, previous: null }), null);
  });
});

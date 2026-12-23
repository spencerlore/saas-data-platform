import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { openNodeEngine } from '../../platform/engine-node.ts';
import {
  baseMeasures,
  checkQuery,
  compileQuery,
  measureFacts,
  QueryError,
  reachable,
  runQuery,
  sqlName,
  xirr,
} from '../../platform/semantic.ts';
import { addDays, addPeriods, diffDays, endOf, rng, startOf } from '../../platform/text.ts';
import type { Engine, Grain, MeasureDef, MetricQuery, QueryFilter, Row, SemanticModel, Value } from '../../platform/types.ts';
import { CLOSED_DAYS, FIXTURE_TODAY, seedCore, semanticFixture } from './seed-core.ts';

const TODAY = FIXTURE_TODAY;

// ------------------------------------------------------------------------------------------------ models used here

const text = { label: 'x', description: 'Only for tests.' };

/** The fixture's model with more measures, so every kind of measure and every way of treating time is covered. */
function extended(): SemanticModel {
  const model = semanticFixture();
  const more: MeasureDef[] = [
    { ...text, name: 'lines', label: 'Order lines', format: 'integer', type: 'count', fact: 'orders', expr: '*' },
    { ...text, name: 'returned_lines', label: 'Returned lines', format: 'integer', type: 'count', fact: 'orders', expr: '*', where: "f.status = 'returned'" },
    { ...text, name: 'avg_quantity', label: 'Average quantity', format: 'number', type: 'avg', fact: 'orders', expr: 'f.quantity' },
    { ...text, name: 'biggest_line', label: 'Biggest line', format: 'currency', type: 'max', fact: 'orders', expr: 'f.revenue' },
    { ...text, name: 'smallest_kept_line', label: 'Smallest kept line', format: 'currency', type: 'min', fact: 'orders', expr: 'f.revenue', where: "f.status <> 'returned'" },
    { ...text, name: 'customers_to_date', label: 'Customers to date', format: 'integer', type: 'count_distinct', fact: 'orders', expr: 'f.customer_key', time: 'cumulative' },
    { ...text, name: 'avg_stock', label: 'Average stock', format: 'number', type: 'avg', fact: 'stock', expr: 'f.on_hand', time: 'last' },
    { ...text, name: 'lowest_stock', label: 'Lowest stock', format: 'integer', type: 'min', fact: 'stock', expr: 'f.on_hand', time: 'last' },
    { ...text, name: 'flow_to_date', label: 'Cash to date', format: 'currency', type: 'sum', fact: 'cashflow', expr: 'f.amount', time: 'cumulative' },
    { ...text, name: 'money_out', label: 'Money out', format: 'currency', type: 'sum', fact: 'cashflow', expr: 'f.amount', where: 'f.amount < 0' },
    { ...text, name: 'margin_per_unit', label: 'Margin per unit', format: 'currency', type: 'derived', expr: '({revenue} - {cost}) / {units}' },
    { ...text, name: 'return_rate', label: 'Return rate', format: 'percent', type: 'ratio', numerator: 'returned_revenue', denominator: 'revenue' },
    { ...text, name: 'revenue_per_stock', label: 'Revenue per unit in stock', format: 'currency', type: 'ratio', numerator: 'revenue', denominator: 'stock_on_hand' },
    { ...text, name: 'markup_x100', label: 'Markup', format: 'number', type: 'derived', expr: '100 * {gross_margin} / {cost} - 0.5' },
    { ...text, name: 'share_of_margin', label: 'Margin over returns', format: 'number', type: 'ratio', numerator: 'margin_pct', denominator: 'return_rate' },
    { ...text, name: 'bracketed', label: 'Brackets', format: 'number', type: 'derived', expr: '{revenue} - ({cost} - {units}) - -({units} + 1) * ({revenue} / ({cost} / 2)) + 2 * (3 + {units}) * ({units} * 2)' },
  ];
  model.measures.push(...more);
  return model;
}

/** The extended model with an order of their own on two dimensions. */
function sorted(): SemanticModel {
  const model = extended();
  for (const d of model.dimensions) {
    if (d.name === 'product') d.sortBy = 'product_key';
    if (d.name === 'customer') d.sortBy = 'signed_up';
  }
  return model;
}

// ------------------------------------------------------------------------------------------------ comparing

function same(actual: Value | undefined, expected: Value | undefined): boolean {
  if (typeof actual === 'number' && typeof expected === 'number') {
    return Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(actual), Math.abs(expected));
  }
  return actual === expected;
}

/** Rows compared value by value, in order. Numbers may differ in the last few bits, nothing more. */
function assertSameRows(actual: Value[][], expected: Value[][], label: string): void {
  const show = (rows: Value[][]) => JSON.stringify(rows.slice(0, 12));
  assert.equal(actual.length, expected.length, `${label}: ${actual.length} rows, expected ${expected.length}.\n got ${show(actual)}\nwant ${show(expected)}`);
  for (let i = 0; i < actual.length; i++) {
    assert.equal(actual[i].length, expected[i].length, `${label}: row ${i} has ${actual[i].length} values, expected ${expected[i].length}`);
    for (let j = 0; j < actual[i].length; j++) {
      if (!same(actual[i][j], expected[i][j])) {
        assert.fail(`${label}: row ${i}, column ${j}: got ${JSON.stringify(actual[i][j])}, expected ${JSON.stringify(expected[i][j])}.\n got ${JSON.stringify(actual[i])}\nwant ${JSON.stringify(expected[i])}`);
      }
    }
  }
}

const values = (rows: Row[]): Value[][] => rows.map((row) => Object.values(row));

/** A rate of return found by plain bisection, written apart from the one in platform/. */
function rateByBisection(flows: { day: string; amount: number }[]): number | null {
  const kept = flows.filter((f) => f.amount !== 0);
  if (!kept.some((f) => f.amount > 0) || !kept.some((f) => f.amount < 0)) return null;
  const start = kept.reduce((first, f) => (f.day < first ? f.day : first), kept[0].day);
  if (kept.every((f) => f.day === start)) return null;
  const worth = (rate: number) => kept.reduce((total, f) => total + f.amount * Math.exp((-diffDays(start, f.day) / 365) * Math.log1p(rate)), 0);
  let low = -0.9999;
  let high = 1e6;
  if (worth(low) > 0 === worth(high) > 0) return null;
  const rising = worth(high) > 0;
  for (let i = 0; i < 300; i++) {
    const mid = (low + high) / 2;
    if (worth(mid) > 0 === rising) high = mid;
    else low = mid;
  }
  return (low + high) / 2;
}

// ------------------------------------------------------------------------------------------------ the engine

let engine: Engine;

before(async () => {
  engine = await openNodeEngine();
  await seedCore(engine);
});

after(async () => {
  await engine.close();
});

// ------------------------------------------------------------------------------------------------ checkQuery

describe('checkQuery', () => {
  const model = semanticFixture();
  const codes = (q: MetricQuery) => checkQuery(model, q).map((p) => p.code);
  const messages = (q: MetricQuery) => checkQuery(model, q).map((p) => p.message);

  test('a good query has no problems', () => {
    assert.deepEqual(checkQuery(model, { measures: ['revenue'] }), []);
    assert.deepEqual(
      checkQuery(model, {
        measures: ['revenue', 'margin_pct', 'orders'],
        dimensions: ['region', 'category', 'order_status'],
        time: { grain: 'month', from: '2025-01-01', to: '2025-12-31' },
        filters: [
          { dimension: 'segment', op: 'in', values: ['Retail'] },
          { dimension: 'segment', op: 'not in', values: ['Trade'] },
        ],
        orderBy: [
          { field: 'period', dir: 'desc' },
          { field: 'margin_pct', dir: 'asc' },
        ],
        limit: 10,
      }),
      [],
    );
    assert.deepEqual(checkQuery(model, { measures: ['irr', 'net_flow'], dimensions: ['account'] }), []);
    assert.deepEqual(checkQuery(model, { measures: ['stock_on_hand', 'revenue'], dimensions: ['category'], time: { grain: 'week' } }), []);
  });

  test('a measure or dimension the model does not have', () => {
    assert.deepEqual(checkQuery(model, { measures: ['profit'] }), [{ code: 'unknown_measure', message: 'There is no measure called "profit".' }]);
    assert.deepEqual(checkQuery(model, { measures: ['revenue'], dimensions: ['postcode'] }), [
      { code: 'unknown_dimension', message: 'There is no dimension called "postcode".' },
    ]);
    assert.deepEqual(checkQuery(model, { measures: [] }), [{ code: 'unknown_measure', message: 'A query needs at least one measure.' }]);
  });

  test('a dimension the measure cannot reach, said so a person can act on it', () => {
    assert.deepEqual(messages({ measures: ['stock_on_hand'], dimensions: ['region'] }), [
      'Stock on hand cannot be split by Region: the stock table has no link to core.dim_customer.',
    ]);
    assert.deepEqual(messages({ measures: ['stock_on_hand'], dimensions: ['order_status'] }), [
      'Stock on hand cannot be split by Order status: Order status is a column of the orders table, and Stock on hand comes from the stock table.',
    ]);
    assert.deepEqual(messages({ measures: ['margin_pct'], dimensions: ['account'] }), [
      'Margin % cannot be split by Account: Account is a column of the cashflow table, and Revenue comes from the orders table.',
    ]);
    assert.deepEqual(messages({ measures: ['irr'], dimensions: ['category'] }), [
      'Return on cash (IRR) cannot be split by Category: the cashflow table has no link to core.dim_product.',
    ]);
    assert.deepEqual(codes({ measures: ['revenue', 'stock_on_hand', 'net_flow'], dimensions: ['category'] }), ['unreachable_dimension']);
    // One measure that reaches and one that does not: only the one that does not is named.
    assert.deepEqual(messages({ measures: ['revenue', 'stock_on_hand'], dimensions: ['segment'] }), [
      'Stock on hand cannot be split by Segment: the stock table has no link to core.dim_customer.',
    ]);
  });

  test('a derived measure names the part that gets in the way', () => {
    const wide = extended();
    assert.deepEqual(
      checkQuery(wide, { measures: ['revenue_per_stock'], dimensions: ['region'] }).map((p) => p.message),
      ['Revenue per unit in stock cannot be split by Region: it is built from Stock on hand, and the stock table has no link to core.dim_customer.'],
    );
  });

  test('filters must be reachable and well formed', () => {
    assert.deepEqual(checkQuery(model, { measures: ['net_flow'], filters: [{ dimension: 'region', op: 'in', values: ['North'] }] }), [
      { code: 'unreachable_dimension', message: 'Net cash flow cannot be filtered by Region: the cashflow table has no link to core.dim_customer.' },
    ]);
    assert.deepEqual(checkQuery(model, { measures: ['revenue'], filters: [{ dimension: 'colour', op: 'in', values: ['red'] }] }), [
      { code: 'unknown_dimension', message: 'There is no dimension called "colour" to filter by.' },
    ]);
    assert.deepEqual(checkQuery(model, { measures: ['revenue'], filters: [{ dimension: 'region', op: 'in', values: [] }] }), [
      { code: 'bad_filter', message: 'The filter on Region lists no values.' },
    ]);
    assert.deepEqual(codes({ measures: ['revenue'], filters: [{ dimension: 'region', op: 'like' as QueryFilter['op'], values: ['N%'] }] }), ['bad_filter']);
    assert.deepEqual(codes({ measures: ['revenue'], filters: [{ dimension: 'region', op: 'in', values: [3 as unknown as string] }] }), ['bad_filter']);
  });

  test('a rate of return has no time grain', () => {
    assert.deepEqual(checkQuery(model, { measures: ['irr'], time: { grain: 'quarter' } }), [
      {
        code: 'unsupported_grain',
        message: 'Return on cash (IRR) is a rate of return worked out from dated cash flows, so it has no value per quarter. Ask for it without a time grain.',
      },
    ]);
    assert.deepEqual(checkQuery(model, { measures: ['irr'], time: { from: '2025-01-01', to: '2025-12-31' } }), []);
  });

  test('a time range that cannot be read', () => {
    assert.deepEqual(codes({ measures: ['revenue'], time: { grain: 'fortnight' as Grain } }), ['unsupported_grain']);
    assert.deepEqual(messages({ measures: ['revenue'], time: { from: '2025-02-30' } }), ['The time range\'s "from" must be a day written YYYY-MM-DD, not "2025-02-30".']);
    assert.deepEqual(messages({ measures: ['revenue'], time: { from: '2025-06-01', to: '2025-05-31' } }), ['The time range starts on 2025-06-01, after it ends on 2025-05-31.']);
  });

  test('an order or limit that cannot be used', () => {
    assert.deepEqual(checkQuery(model, { measures: ['revenue'], dimensions: ['region'], orderBy: [{ field: 'cost', dir: 'asc' }] }), [
      { code: 'bad_order', message: 'Cannot order by "cost": it is not one of the columns asked for (region, revenue).' },
    ]);
    assert.deepEqual(codes({ measures: ['revenue'], orderBy: [{ field: 'period', dir: 'asc' }] }), ['bad_order']);
    assert.deepEqual(codes({ measures: ['revenue'], orderBy: [{ field: 'revenue', dir: 'up' as 'asc' }] }), ['bad_order']);
    for (const limit of [0, -1, 2.5, Number.NaN]) assert.deepEqual(codes({ measures: ['revenue'], limit }), ['bad_order']);
  });

  test('every problem is reported, not only the first', () => {
    const found = codes({
      measures: ['stock_on_hand', 'nope', 'irr'],
      dimensions: ['region', 'zip'],
      time: { grain: 'month' },
      filters: [{ dimension: 'segment', op: 'in', values: [] }],
      orderBy: [{ field: 'x', dir: 'asc' }],
      limit: 0,
    });
    for (const code of ['unknown_measure', 'unknown_dimension', 'unreachable_dimension', 'unsupported_grain', 'bad_filter', 'bad_order'] as const) {
      assert.ok(found.includes(code), `${code} is missing from ${found.join(', ')}`);
    }
  });

  test('a measure the model defines badly is reported against the measure', () => {
    const broken = semanticFixture();
    broken.measures.push(
      { ...text, name: 'loop_a', format: 'number', type: 'derived', expr: '{loop_b} + 1' },
      { ...text, name: 'loop_b', format: 'number', type: 'ratio', numerator: 'loop_a', denominator: 'revenue' },
      { ...text, name: 'ghost', format: 'number', type: 'derived', expr: '{revenue} / {missing}' },
      { ...text, name: 'garbled', format: 'number', type: 'derived', expr: '{revenue} + sum(1)' },
      { ...text, name: 'on_irr', format: 'number', type: 'ratio', numerator: 'irr', denominator: 'revenue' },
      { ...text, name: 'lost', format: 'number', type: 'sum', fact: 'nowhere', expr: 'f.x' },
      { ...text, name: 'irr_on_irr', format: 'percent', type: 'xirr', fact: 'cashflow', amount: 'f.amount', date: 'flow_date', terminal: 'irr' },
    );
    const said = (name: string) => checkQuery(broken, { measures: [name] });
    assert.match(said('loop_a')[0].message, /defined in terms of itself \(loop_a > loop_b > loop_a\)/);
    assert.match(said('ghost')[0].message, /"ghost" is built from "missing", which is not in the model/);
    assert.match(said('garbled')[0].message, /"garbled" has an expression I cannot read at "sum\(1\)"/);
    assert.match(said('on_irr')[0].message, /a rate of return, which cannot be used inside another measure/);
    assert.match(said('lost')[0].message, /names the fact "nowhere", which is not in the model/);
    assert.match(said('irr_on_irr')[0].message, /that is a rate of return too/);
    for (const name of ['loop_a', 'ghost', 'garbled', 'on_irr', 'lost', 'irr_on_irr']) {
      assert.deepEqual(said(name).map((p) => p.code), ['unknown_measure']);
      assert.throws(() => baseMeasures(broken, name));
    }
    // The rest of the model still works.
    assert.deepEqual(checkQuery(broken, { measures: ['revenue'] }), []);
  });
});

describe('reachable, baseMeasures and measureFacts', () => {
  const model = extended();

  test('reachable lists the dimensions in the model, in its order', () => {
    const orders = ['customer', 'segment', 'region', 'product', 'category', 'order_status'];
    assert.deepEqual(reachable(model, 'revenue'), orders);
    assert.deepEqual(reachable(model, 'margin_pct'), orders);
    assert.deepEqual(reachable(model, 'stock_on_hand'), ['product', 'category']);
    assert.deepEqual(reachable(model, 'revenue_per_stock'), ['product', 'category']);
    assert.deepEqual(reachable(model, 'net_flow'), ['account']);
    assert.deepEqual(reachable(model, 'irr'), ['account']);
    assert.throws(() => reachable(model, 'nope'), /no measure called "nope"/);
  });

  test('reachable agrees with checkQuery for every measure and dimension', () => {
    for (const measure of model.measures) {
      const can = reachable(model, measure.name);
      for (const dimension of model.dimensions) {
        const problems = checkQuery(model, { measures: [measure.name], dimensions: [dimension.name] });
        assert.equal(problems.length === 0, can.includes(dimension.name), `${measure.name} by ${dimension.name}`);
      }
    }
  });

  test('baseMeasures opens ratio and derived measures to any depth, each aggregate once', () => {
    const names = (measure: string) => baseMeasures(model, measure).map((m) => m.name);
    assert.deepEqual(names('revenue'), ['revenue']);
    assert.deepEqual(names('gross_margin'), ['revenue', 'cost']);
    assert.deepEqual(names('margin_pct'), ['revenue', 'cost']);
    assert.deepEqual(names('avg_order_value'), ['revenue', 'orders']);
    assert.deepEqual(names('share_of_margin'), ['revenue', 'cost', 'returned_revenue']);
    assert.deepEqual(names('revenue_per_stock'), ['revenue', 'stock_on_hand']);
    assert.deepEqual(names('irr'), []);
    assert.deepEqual(names('bracketed'), ['revenue', 'cost', 'units']);
    assert.deepEqual(measureFacts(model, 'revenue_per_stock').map((f) => f.name), ['orders', 'stock']);
    assert.deepEqual(measureFacts(model, 'irr').map((f) => f.name), ['cashflow']);
  });
});

// ------------------------------------------------------------------------------------------------ plain cases

interface Case {
  name: string;
  q: MetricQuery;
  /** SQL written by hand that should give the same rows in the same order. */
  sql: string;
  model?: SemanticModel;
}

const kept = (column: string, alias = 'o') => `sum(case when ${alias}.status <> 'returned' then ${alias}.${column} end)`;
const ORDERS_CUSTOMER = 'core.fact_order_line o join core.dim_customer c on c.customer_key = o.customer_key';
const ORDERS_PRODUCT = 'core.fact_order_line o join core.dim_product p on p.product_key = o.product_key';
const STOCK_PRODUCT = 'mart.fact_stock_daily s join core.dim_product p on p.product_key = s.product_key';

const CASES: Case[] = [
  {
    name: 'a sum, alone',
    q: { measures: ['revenue'] },
    sql: `select sum(revenue) from core.fact_order_line where status <> 'returned' and order_date <= date '2026-03-31'`,
  },
  {
    name: 'counts, with and without a condition',
    q: { measures: ['lines', 'returned_lines', 'orders', 'customers'] },
    sql: `select count(*), sum(case when status = 'returned' then 1 else 0 end), count(distinct order_id), count(distinct customer_key)
          from core.fact_order_line`,
  },
  {
    name: 'distinct counts by segment',
    q: { measures: ['orders', 'customers'], dimensions: ['segment'] },
    sql: `select c.segment, count(distinct o.order_id) as orders, count(distinct o.customer_key)
          from ${ORDERS_CUSTOMER} group by c.segment order by orders desc, c.segment`,
  },
  {
    name: 'average, largest and smallest by category',
    q: { measures: ['avg_quantity', 'biggest_line', 'smallest_kept_line'], dimensions: ['category'] },
    sql: `select p.category, avg(o.quantity) as mean, max(o.revenue), min(case when o.status <> 'returned' then o.revenue end)
          from ${ORDERS_PRODUCT} group by p.category order by mean desc, p.category`,
  },
  {
    name: 'ratios by region',
    q: { measures: ['avg_order_value', 'margin_pct', 'return_rate'], dimensions: ['region'] },
    sql: `with by_region as (
            select c.region, ${kept('revenue')} as revenue, ${kept('cost')} as cost,
                   sum(case when o.status = 'returned' then o.revenue end) as returned, count(distinct o.order_id) as orders
            from ${ORDERS_CUSTOMER} group by c.region
          )
          select region, revenue / orders as aov, (revenue - cost) / revenue, returned / revenue
          from by_region order by aov desc, region`,
  },
  {
    name: 'derived measures by category, with numbers in the arithmetic',
    q: { measures: ['gross_margin', 'margin_per_unit', 'markup_x100'], dimensions: ['category'] },
    sql: `select p.category, sum(o.revenue) - sum(o.cost) as margin, (sum(o.revenue) - sum(o.cost)) / sum(o.quantity),
                 100 * (sum(o.revenue) - sum(o.cost)) / sum(o.cost) - 0.5
          from ${ORDERS_PRODUCT} where o.status <> 'returned' group by p.category order by margin desc, p.category`,
  },
  {
    name: 'a ratio of ratios',
    q: { measures: ['share_of_margin'], dimensions: ['segment'] },
    sql: `with by_segment as (
            select c.segment, ${kept('revenue')} as revenue, ${kept('cost')} as cost, sum(case when o.status = 'returned' then o.revenue end) as returned
            from ${ORDERS_CUSTOMER} group by c.segment
          )
          select segment, ((revenue - cost) / revenue) / (returned / revenue) as share from by_segment order by share desc, segment`,
  },
  {
    name: 'brackets in a derived measure are kept where they matter',
    q: { measures: ['bracketed'], dimensions: ['region'] },
    sql: `with by_region as (
            select c.region, cast(${kept('revenue')} as double) as revenue, cast(${kept('cost')} as double) as cost, ${kept('quantity')} as units
            from ${ORDERS_CUSTOMER} group by c.region
          )
          select region, (revenue - (cost - units)) - ((0 - (units + 1)) * (revenue / (cost / 2))) + ((2 * (3 + units)) * (units * 2)) as answer
          from by_region order by answer desc, region`,
  },
  {
    name: 'a filter that keeps some values',
    q: { measures: ['revenue'], dimensions: ['region'], filters: [{ dimension: 'segment', op: 'in', values: ['Retail', 'Online'] }] },
    sql: `select c.region, sum(o.revenue) as revenue from ${ORDERS_CUSTOMER}
          where o.status <> 'returned' and (c.segment = 'Retail' or c.segment = 'Online') group by c.region order by revenue desc, c.region`,
  },
  {
    name: 'a filter that leaves values out, split by a column of the fact',
    q: { measures: ['revenue', 'lines'], dimensions: ['order_status'], filters: [{ dimension: 'region', op: 'not in', values: ['North', 'East'] }] },
    sql: `select o.status, ${kept('revenue')} as revenue, count(*) from ${ORDERS_CUSTOMER}
          where c.region <> 'North' and c.region <> 'East' group by o.status order by revenue desc nulls last, o.status`,
  },
  {
    name: 'two filters on one dimension both apply',
    q: {
      measures: ['units'],
      filters: [
        { dimension: 'category', op: 'in', values: ['Paint', 'Fixings'] },
        { dimension: 'category', op: 'not in', values: ['Paint'] },
        { dimension: 'order_status', op: 'in', values: ['shipped'] },
      ],
    },
    sql: `select sum(o.quantity) from ${ORDERS_PRODUCT} where p.category = 'Fixings' and o.status = 'shipped'`,
  },
  {
    name: 'two dimensions',
    q: { measures: ['revenue', 'orders'], dimensions: ['region', 'category'] },
    sql: `select c.region, p.category, ${kept('revenue')} as revenue, count(distinct o.order_id)
          from core.fact_order_line o join core.dim_customer c on c.customer_key = o.customer_key join core.dim_product p on p.product_key = o.product_key
          group by c.region, p.category order by revenue desc, c.region, p.category`,
  },
  {
    name: 'a sum by month over part of the history',
    q: { measures: ['revenue', 'orders'], time: { grain: 'month', from: '2025-06-15', to: '2026-02-10' } },
    sql: `select cast(date_trunc('month', order_date) as date) as month, sum(case when status <> 'returned' then revenue end), count(distinct order_id)
          from core.fact_order_line where order_date between date '2025-06-15' and date '2026-02-10' group by month order by month`,
  },
  {
    name: 'a sum by day across days with no orders',
    q: { measures: ['revenue', 'lines'], time: { grain: 'day', from: '2025-12-23', to: '2025-12-28' } },
    sql: `select cast(d.day as date),
                 (select sum(revenue) from core.fact_order_line where order_date = d.day and status <> 'returned'),
                 (select case when count(*) = 0 then null else count(*) end from core.fact_order_line where order_date = d.day)
          from generate_series(date '2025-12-23', date '2025-12-28', interval '1 day') as d(day) order by 1`,
  },
  {
    name: 'a sum by week and segment',
    q: { measures: ['units'], dimensions: ['segment'], time: { grain: 'week', from: '2026-01-01', to: '2026-02-28' } },
    sql: `select c.segment, cast(date_trunc('week', o.order_date) as date) as week, ${kept('quantity')}
          from ${ORDERS_CUSTOMER} where o.order_date between date '2026-01-01' and date '2026-02-28' group by c.segment, week order by week, c.segment`,
  },
  {
    name: 'a sum and a ratio by year, from the start of the data',
    q: { measures: ['revenue', 'margin_pct'], time: { grain: 'year' } },
    sql: `select cast(date_trunc('year', order_date) as date) as year, sum(revenue), (sum(revenue) - sum(cost)) / sum(revenue)
          from core.fact_order_line where status <> 'returned' group by year order by year`,
  },
  {
    name: 'a balance, alone: the latest snapshot',
    q: { measures: ['stock_on_hand'] },
    sql: `select sum(on_hand) from mart.fact_stock_daily where snapshot_date = date '2026-03-31'`,
  },
  {
    name: 'a balance as of an earlier day',
    q: { measures: ['stock_on_hand', 'avg_stock'], time: { from: '2025-05-01', to: '2025-06-10' } },
    sql: `select sum(on_hand), avg(on_hand) from mart.fact_stock_daily where snapshot_date = date '2025-06-10'`,
  },
  {
    name: 'a balance as of a day after the data ends',
    q: { measures: ['stock_on_hand'], time: { to: '2026-04-30' } },
    sql: `select sum(on_hand) from mart.fact_stock_daily where snapshot_date = date '2026-03-31'`,
  },
  {
    name: 'balances by category with a filter',
    q: { measures: ['stock_on_hand', 'avg_stock', 'lowest_stock'], dimensions: ['category'], filters: [{ dimension: 'category', op: 'not in', values: ['Paint'] }] },
    sql: `select p.category, sum(s.on_hand) as total, avg(s.on_hand), min(s.on_hand) from ${STOCK_PRODUCT}
          where s.snapshot_date = date '2026-03-31' and p.category <> 'Paint' group by p.category order by total desc, p.category`,
  },
  {
    name: 'a balance by quarter: each quarter\'s last day',
    q: { measures: ['stock_on_hand'], time: { grain: 'quarter' } },
    sql: `select cast(date_trunc('quarter', snapshot_date) as date) as quarter, sum(on_hand) from mart.fact_stock_daily
          where snapshot_date in (date '2025-03-31', date '2025-06-30', date '2025-09-30', date '2025-12-31', date '2026-03-31')
          group by quarter order by quarter`,
  },
  {
    name: 'a balance by month and category, over a range that starts and ends mid-month',
    q: { measures: ['stock_on_hand'], dimensions: ['category'], time: { grain: 'month', from: '2025-11-10', to: '2026-02-14' } },
    sql: `select p.category, cast(date_trunc('month', s.snapshot_date) as date) as month, sum(s.on_hand) from ${STOCK_PRODUCT}
          where s.snapshot_date in (date '2025-11-30', date '2025-12-31', date '2026-01-31', date '2026-02-14')
          group by p.category, month order by month, p.category`,
  },
  {
    name: 'running totals, alone: the start of the range is ignored',
    q: { measures: ['revenue_to_date', 'customers_to_date'], time: { from: '2026-01-01', to: '2026-02-15' } },
    sql: `select sum(case when status <> 'returned' then revenue end), count(distinct customer_key)
          from core.fact_order_line where order_date <= date '2026-02-15'`,
  },
  {
    name: 'running totals by quarter include what came before the range',
    q: { measures: ['revenue_to_date', 'customers_to_date'], time: { grain: 'quarter', from: '2025-07-01' } },
    sql: `select cast(q.start as date),
                 (select sum(revenue) from core.fact_order_line where status <> 'returned' and order_date < q.start + interval '3 months'),
                 (select count(distinct customer_key) from core.fact_order_line where order_date < q.start + interval '3 months')
          from generate_series(date '2025-07-01', date '2026-01-01', interval '3 months') as q(start) order by 1`,
  },
  {
    name: 'a running total stops at the end of the range in its last period',
    q: { measures: ['revenue_to_date'], time: { grain: 'month', from: '2026-01-20', to: '2026-03-10' } },
    sql: `select m.start, (select sum(revenue) from core.fact_order_line where status <> 'returned' and order_date <= m.last)
          from (values (date '2026-01-01', date '2026-01-31'), (date '2026-02-01', date '2026-02-28'), (date '2026-03-01', date '2026-03-10')) as m(start, last)
          order by 1`,
  },
  {
    name: 'a running total by month and segment, against a window sum',
    q: { measures: ['revenue_to_date'], dimensions: ['segment'], time: { grain: 'month' } },
    sql: `with monthly as (
            select c.segment, cast(date_trunc('month', o.order_date) as date) as month, sum(case when o.status <> 'returned' then o.revenue else 0 end) as revenue
            from ${ORDERS_CUSTOMER} group by c.segment, month
          )
          select segment, month, sum(revenue) over (partition by segment order by month) from monthly order by month, segment`,
  },
  {
    name: 'a sum, a balance and a running total together, by category and quarter',
    q: { measures: ['revenue', 'stock_on_hand', 'revenue_to_date'], dimensions: ['category'], time: { grain: 'quarter' } },
    sql: `with quarters as (
            select cast(s.start as date) as start, cast(s.start + interval '3 months' - interval '1 day' as date) as last
            from generate_series(date '2025-01-01', date '2026-01-01', interval '3 months') as s(start)
          ),
          categories as (select distinct category from core.dim_product)
          select k.category, q.start,
            (select sum(o.revenue) from ${ORDERS_PRODUCT} where p.category = k.category and o.status <> 'returned' and o.order_date between q.start and q.last),
            (select sum(s.on_hand) from ${STOCK_PRODUCT} where p.category = k.category and s.snapshot_date = q.last),
            (select sum(o.revenue) from ${ORDERS_PRODUCT} where p.category = k.category and o.status <> 'returned' and o.order_date <= q.last)
          from quarters q cross join categories k order by q.start, k.category`,
  },
  {
    name: 'two facts by product: one product has stock and no orders, one has only returns',
    q: { measures: ['stock_on_hand', 'units', 'revenue_per_stock'], dimensions: ['product'] },
    sql: `with per_product as (
            select p.product_name,
              (select sum(s.on_hand) from mart.fact_stock_daily s where s.product_key = p.product_key and s.snapshot_date = date '2026-03-31') as stock,
              (select sum(o.quantity) from core.fact_order_line o where o.product_key = p.product_key and o.status <> 'returned') as units,
              (select sum(o.revenue) from core.fact_order_line o where o.product_key = p.product_key and o.status <> 'returned') as revenue
            from core.dim_product p
          )
          select product_name, stock, units, case when stock = 0 then null else revenue / stock end from per_product order by stock desc, product_name`,
  },
  {
    name: 'three facts with no split, over one quarter',
    q: { measures: ['revenue', 'stock_on_hand', 'net_flow', 'flow_to_date', 'money_out'], time: { from: '2025-10-01', to: '2025-12-31' } },
    sql: `select
            (select sum(revenue) from core.fact_order_line where status <> 'returned' and order_date between date '2025-10-01' and date '2025-12-31'),
            (select sum(on_hand) from mart.fact_stock_daily where snapshot_date = date '2025-12-31'),
            (select sum(amount) from core.fact_cashflow where flow_date between date '2025-10-01' and date '2025-12-31'),
            (select sum(amount) from core.fact_cashflow where flow_date <= date '2025-12-31'),
            (select sum(amount) from core.fact_cashflow where amount < 0 and flow_date between date '2025-10-01' and date '2025-12-31')`,
  },
  {
    name: 'three facts by quarter',
    q: { measures: ['revenue', 'stock_on_hand', 'net_flow'], time: { grain: 'quarter' } },
    sql: `select cast(q.start as date),
            (select sum(revenue) from core.fact_order_line where status <> 'returned' and order_date >= q.start and order_date < q.start + interval '3 months'),
            (select sum(on_hand) from mart.fact_stock_daily where snapshot_date = q.start + interval '3 months' - interval '1 day'),
            (select sum(amount) from core.fact_cashflow where flow_date >= q.start and flow_date < q.start + interval '3 months')
          from generate_series(date '2025-01-01', date '2026-01-01', interval '3 months') as q(start) order by 1`,
  },
  {
    name: 'cash by account: a sum, a sum with a condition and a running total',
    q: { measures: ['net_flow', 'money_out', 'flow_to_date'], dimensions: ['account'] },
    sql: `select account, sum(amount) as net, sum(case when amount < 0 then amount end), sum(amount) from core.fact_cashflow group by account order by net desc, account`,
  },
  {
    name: 'an order going up, and a limit',
    q: { measures: ['revenue'], dimensions: ['customer'], orderBy: [{ field: 'revenue', dir: 'asc' }], limit: 7 },
    sql: `select c.customer_name, ${kept('revenue')} as revenue from ${ORDERS_CUSTOMER} group by c.customer_name order by revenue asc nulls last, c.customer_name limit 7`,
  },
  {
    name: 'the default order is the first measure, biggest first',
    q: { measures: ['units', 'revenue'], dimensions: ['product'], limit: 5 },
    sql: `select p.product_name, ${kept('quantity')} as units, ${kept('revenue')} from ${ORDERS_PRODUCT} group by p.product_name order by units desc nulls last, p.product_name limit 5`,
  },
  {
    name: 'an order on a dimension going down, then a measure',
    q: {
      measures: ['revenue'],
      dimensions: ['region', 'category'],
      orderBy: [
        { field: 'category', dir: 'desc' },
        { field: 'revenue', dir: 'asc' },
      ],
    },
    sql: `select c.region, p.category, ${kept('revenue')} as revenue
          from core.fact_order_line o join core.dim_customer c on c.customer_key = o.customer_key join core.dim_product p on p.product_key = o.product_key
          group by c.region, p.category order by p.category desc, revenue asc, c.region`,
  },
  {
    name: 'the latest periods first, with a limit',
    q: { measures: ['revenue'], time: { grain: 'month', from: '2025-09-01' }, orderBy: [{ field: 'period', dir: 'desc' }], limit: 4 },
    sql: `select cast(date_trunc('month', order_date) as date) as month, sum(revenue) from core.fact_order_line
          where status <> 'returned' and order_date >= date '2025-09-01' group by month order by month desc limit 4`,
  },
  {
    name: 'a dimension with an order of its own, going down',
    model: sorted(),
    q: { measures: ['units'], dimensions: ['product'], orderBy: [{ field: 'product', dir: 'desc' }] },
    sql: `select p.product_name, ${kept('quantity')} from ${ORDERS_PRODUCT} group by p.product_name, p.product_key order by p.product_key desc`,
  },
  {
    name: 'a dimension with an order of its own, across two facts',
    model: sorted(),
    q: { measures: ['stock_on_hand', 'units'], dimensions: ['product'], orderBy: [{ field: 'product', dir: 'asc' }] },
    sql: `select p.product_name,
            (select sum(s.on_hand) from mart.fact_stock_daily s where s.product_key = p.product_key and s.snapshot_date = date '2026-03-31'),
            (select sum(o.quantity) from core.fact_order_line o where o.product_key = p.product_key and o.status <> 'returned')
          from core.dim_product p order by p.product_key`,
  },
  {
    name: 'a dimension with an order of its own breaks ties after the period',
    model: sorted(),
    q: { measures: ['lines'], dimensions: ['customer'], time: { grain: 'year' } },
    sql: `select c.customer_name, cast(date_trunc('year', o.order_date) as date) as year, count(*)
          from ${ORDERS_CUSTOMER} group by c.customer_name, year order by year, min(c.signed_up), c.customer_name`,
  },
];

describe('plain cases against SQL written by hand', () => {
  const model = extended();
  for (const c of CASES) {
    test(c.name, async () => {
      const result = await runQuery(engine, c.model ?? model, c.q, TODAY);
      const hand = await engine.query(c.sql);
      assert.ok(hand.rows.length > 0, 'the hand-written SQL returned nothing, so the case proves nothing');
      assertSameRows(values(result.rows), values(hand.rows), c.name);
    });
  }

  test('days with no orders still have a row, with nothing in it', async () => {
    const result = await runQuery(engine, model, { measures: ['revenue', 'lines'], time: { grain: 'day', from: '2025-12-23', to: '2026-01-02' } }, TODAY);
    assert.equal(result.rows.length, 11);
    for (const row of result.rows) {
      const closed = CLOSED_DAYS.includes(String(row.period));
      assert.equal(row.revenue === null, closed, String(row.period));
      assert.equal(row.lines === null, closed, String(row.period));
    }
  });

  test('a product with only returned lines has a row: no revenue, a count of zero', async () => {
    const result = await runQuery(engine, model, { measures: ['revenue', 'orders', 'returned_lines', 'lines'], dimensions: ['product'] }, TODAY);
    const only = result.rows.filter((row) => row.revenue === null);
    assert.equal(only.length, 1);
    assert.equal(only[0].product, 'Cable reel');
    assert.ok((only[0].returned_lines as number) > 0);
    assert.equal(only[0].returned_lines, only[0].lines);
    // Nulls come last even though the order is biggest first.
    assert.equal(result.rows[result.rows.length - 1].product, 'Cable reel');
    // The product nobody ordered has no row at all.
    assert.ok(!result.rows.some((row) => row.product === 'LED bulb'));
    assert.equal(result.rows.length, 23);
  });

  test('the result says what its columns are, in the order dimensions, period, measures', async () => {
    const q: MetricQuery = { measures: ['margin_pct', 'revenue'], dimensions: ['region'], time: { grain: 'quarter', from: '2025-10-01' } };
    const result = await runQuery(engine, model, q, TODAY);
    assert.deepEqual(result.columns, [
      { name: 'region', label: 'Region', role: 'dimension' },
      { name: 'period', label: 'Quarter', role: 'time' },
      { name: 'margin_pct', label: 'Margin %', role: 'measure', format: 'percent' },
      { name: 'revenue', label: 'Revenue', role: 'measure', format: 'currency' },
    ]);
    assert.deepEqual(Object.keys(result.rows[0]), ['region', 'period', 'margin_pct', 'revenue']);
    assert.equal(result.query, q);
    assert.deepEqual(result.sql, compileQuery(model, q, TODAY));
    assert.equal(result.rows.length, 8);
  });

  test('a measure or dimension asked for twice is returned once', async () => {
    const result = await runQuery(engine, model, { measures: ['revenue', 'revenue'], dimensions: ['region', 'region'] }, TODAY);
    assert.deepEqual(Object.keys(result.rows[0]), ['region', 'revenue']);
  });

  test('the end of the range defaults to today', async () => {
    const early = await runQuery(engine, model, { measures: ['revenue', 'stock_on_hand', 'revenue_to_date'] }, '2025-06-30');
    const stated = await runQuery(engine, model, { measures: ['revenue', 'stock_on_hand', 'revenue_to_date'], time: { to: '2025-06-30' } }, TODAY);
    assert.deepEqual(early.rows, stated.rows);
    const all = await runQuery(engine, model, { measures: ['revenue'] }, TODAY);
    assert.ok((early.rows[0].revenue as number) < (all.rows[0].revenue as number));
  });

  test('a query that cannot be answered throws, and the error carries the problems', async () => {
    const bad: MetricQuery = { measures: ['stock_on_hand', 'nope'], dimensions: ['region'] };
    await assert.rejects(runQuery(engine, model, bad, TODAY), (error: unknown) => {
      assert.ok(error instanceof QueryError);
      assert.deepEqual(error.problems, checkQuery(model, bad));
      assert.equal(error.problems.length, 2);
      assert.match(error.message, /There is no measure called "nope"\./);
      assert.match(error.message, /Stock on hand cannot be split by Region/);
      return true;
    });
    assert.throws(() => compileQuery(model, bad, TODAY), QueryError);
    assert.throws(() => compileQuery(model, { measures: ['revenue'] }, 'today'), /Today must be a day/);
  });

  test('a filter value with a quote in it is escaped, not run', async () => {
    const q: MetricQuery = { measures: ['lines'], filters: [{ dimension: 'customer', op: 'in', values: ["x'); drop table core.fact_order_line; --"] }] };
    const result = await runQuery(engine, model, q, TODAY);
    assert.deepEqual(result.rows, [{ lines: 0 }]);
    assert.equal((await engine.query('select count(*) as n from core.fact_order_line')).rows[0].n, 6000);
  });
});

// ------------------------------------------------------------------------------------------------ the SQL as text

describe('the SQL is laid out to be read', () => {
  const model = semanticFixture();

  test('one fact: a CTE for the fact, arithmetic in the final select', () => {
    assert.deepEqual(compileQuery(model, { measures: ['revenue', 'margin_pct', 'avg_order_value'], dimensions: ['region'] }, TODAY), [
      [
        'with orders_totals as (',
        '  select',
        '    dim_customer.region as region,',
        "    sum(f.revenue) filter (where f.status <> 'returned') as revenue,",
        "    sum(f.cost) filter (where f.status <> 'returned') as cost,",
        '    count(distinct f.order_id) as orders',
        '  from core.fact_order_line f',
        '  left join core.dim_customer on f.customer_key = dim_customer.customer_key',
        "  where f.order_date <= date '2026-03-31'",
        '  group by dim_customer.region',
        ')',
        'select',
        '  region,',
        '  revenue,',
        '  (revenue - cost) / nullif(revenue, 0) as margin_pct,',
        '  revenue / nullif(orders, 0) as avg_order_value',
        'from orders_totals',
        'order by revenue desc, region',
      ].join('\n'),
    ]);
  });

  test('a series: a row for every period, from a spine', () => {
    assert.deepEqual(
      compileQuery(
        model,
        { measures: ['revenue'], time: { grain: 'month', from: '2025-11-15', to: '2026-01-10' }, filters: [{ dimension: 'region', op: 'not in', values: ['North', "O'Brien"] }] },
        TODAY,
      ),
      [
        [
          'with periods as (',
          '  select',
          '    cast(series.start as date) as period',
          "  from generate_series(date '2025-11-01', date '2026-01-01', interval '1 month') as series(start)",
          '),',
          'orders_totals as (',
          '  select',
          "    cast(date_trunc('month', f.order_date) as date) as period,",
          "    sum(f.revenue) filter (where f.status <> 'returned') as revenue",
          '  from core.fact_order_line f',
          '  left join core.dim_customer on f.customer_key = dim_customer.customer_key',
          "  where f.order_date >= date '2025-11-15'",
          "    and f.order_date <= date '2026-01-10'",
          "    and (dim_customer.region not in ('North', 'O''Brien') or dim_customer.region is null)",
          "  group by cast(date_trunc('month', f.order_date) as date)",
          ')',
          'select',
          '  p.period,',
          '  revenue',
          'from periods p',
          'left join orders_totals t on t.period = p.period',
          'order by p.period',
        ].join('\n'),
      ],
    );
  });

  test('two facts split the same way: every group either has, then each fact beside it', () => {
    const [sql] = compileQuery(model, { measures: ['stock_on_hand', 'units'], dimensions: ['category'], limit: 3 }, TODAY);
    assert.deepEqual(sql.split('\n').slice(-14), [
      'groups as (',
      '  select category from stock_balance',
      '  union',
      '  select category from orders_totals',
      ')',
      'select',
      '  g.category,',
      '  stock_on_hand,',
      '  units',
      'from groups g',
      'left join stock_balance t1 on t1.category is not distinct from g.category',
      'left join orders_totals t2 on t2.category is not distinct from g.category',
      'order by stock_on_hand desc, g.category',
      'limit 3',
    ]);
    assert.match(sql, /^with stock_last_day as \(\n {2}select\n {4}max\(f\.snapshot_date\) as last_day\n/);
    assert.match(sql, /join stock_last_day latest on f\.snapshot_date = latest\.last_day/);
  });

  test('a rate of return: the cash flows are a statement of their own, with a note saying why', () => {
    const sql = compileQuery(model, { measures: ['irr', 'net_flow'], dimensions: ['account'], time: { from: '2025-01-01' } }, TODAY);
    assert.equal(sql.length, 2);
    assert.match(sql[0], /^-- The measures SQL can work out\. The rows are put in order in code, once the rate of return is known\.\nwith cashflow_totals as \(/);
    assert.match(compileQuery(model, { measures: ['net_flow', 'irr'], dimensions: ['account'], limit: 2 }, TODAY)[0], /The rows are put in order and cut to 2 in code/);
    assert.doesNotMatch(compileQuery(model, { measures: ['net_flow', 'irr'], dimensions: ['account'], limit: 2 }, TODAY)[0], /limit/);
    assert.equal(
      sql[1],
      [
        '-- The dated cash flows behind Return on cash (IRR). SQL has no solver, so the rate is worked out from these rows in code.',
        'select',
        '  f.account as account,',
        '  f.flow_date as flow_day,',
        '  sum(f.amount) as flow_amount',
        'from core.fact_cashflow f',
        "where f.flow_date >= date '2025-01-01'",
        "  and f.flow_date <= date '2026-03-31'",
        'group by f.account, f.flow_date',
        'order by f.account, f.flow_date',
      ].join('\n'),
    );
  });

  test('the same query always compiles to the same text', () => {
    const q: MetricQuery = { measures: ['revenue', 'stock_on_hand', 'revenue_to_date'], dimensions: ['category'], time: { grain: 'quarter' } };
    assert.deepEqual(compileQuery(model, q, TODAY), compileQuery(semanticFixture(), JSON.parse(JSON.stringify(q)) as MetricQuery, TODAY));
  });

  test('every keyword DuckDB reserves is quoted when it is used as a name, and plain names are left bare', async () => {
    const words = await engine.query("select keyword_name as word from duckdb_keywords() where keyword_category <> 'unreserved' order by word");
    assert.ok(words.rows.length > 100);
    for (const row of words.rows) {
      const word = String(row.word);
      if (!/^[a-z_][a-z0-9_]*$/.test(word)) continue;
      assert.equal(sqlName(word, 'Name'), `"${word}"`);
      assert.equal(sqlName(word.toUpperCase(), 'Name'), `"${word.toUpperCase()}"`);
    }
    for (const name of ['revenue', 'period', 'year', 'status', 'Stage_2', '_x']) assert.equal(sqlName(name, 'Name'), name);
    for (const name of ['two words', '1st', 'a.b', 'a"b', "a'b", 'a;b', '', 'naïve']) assert.throws(() => sqlName(name, 'Column'), /cannot go into SQL/);
  });

  test('a model with a name or expression that cannot go into SQL is refused, naming what is wrong', () => {
    const column = semanticFixture();
    column.dimensions[2].column = 'region; drop table x';
    assert.throws(() => compileQuery(column, { measures: ['revenue'], dimensions: ['region'] }, TODAY), /The dimension "region": column "region; drop table x" cannot go into SQL/);
    const table = semanticFixture();
    table.facts[0].table = 'core.fact order line';
    assert.throws(() => compileQuery(table, { measures: ['revenue'] }, TODAY), /The fact "orders": table "fact order line" cannot go into SQL/);
    const expr = semanticFixture();
    (expr.measures[0] as { expr: string }).expr = 'f.revenue); drop table x; --';
    assert.throws(() => compileQuery(expr, { measures: ['revenue'] }, TODAY), /The measure "revenue": expression must be one expression/);
    const time = semanticFixture();
    time.facts[0].time = 'order date';
    assert.throws(() => compileQuery(time, { measures: ['revenue'] }, TODAY), /The fact "orders": time column "order date" cannot go into SQL/);
  });
});

// ------------------------------------------------------------------------------------------------ a small model of its own

describe('awkward shapes: missing links, keyword names, flags, an empty table, what is still held', () => {
  const mini: SemanticModel = {
    facts: [
      { name: 'sales', table: 'mini.fact_sales', label: 'Sales', grain: 'one row per sale', time: 'day', joins: [{ table: 'mini.dim_team', on: 'f.team_key = d.team_key' }] },
      { name: 'target', table: 'mini.fact_target', label: 'Targets', grain: 'one row per team', time: 'day', joins: [{ table: 'mini.dim_team', on: 'f.team_key = d.team_key' }] },
      { name: 'empty', table: 'mini.fact_empty', label: 'Nothing', grain: 'no rows', time: 'day', joins: [] },
      { name: 'fund_flow', table: 'mini.fact_fund_flow', label: 'Fund flows', grain: 'one row per payment', time: 'day', joins: [{ table: 'mini.dim_fund', on: 'f.fund_key = d.fund_key' }] },
      { name: 'nav', table: 'mini.fact_nav', label: 'Net asset value', grain: 'one row per fund per snapshot', time: 'day', joins: [{ table: 'mini.dim_fund', on: 'f.fund_key = d.fund_key' }] },
    ],
    dimensions: [
      { name: 'team', label: 'Team', kind: 'category', table: 'mini.dim_team', column: 'team', sortBy: 'rank' },
      { name: 'group', label: 'Group', kind: 'category', table: 'mini.dim_team', column: 'group' },
      { name: 'big', label: 'Big sale', kind: 'flag', table: 'sales', column: 'big' },
      { name: 'size', label: 'Size', kind: 'number', table: 'sales', column: 'size' },
      { name: 'fund', label: 'Fund', kind: 'category', table: 'mini.dim_fund', column: 'fund', sortBy: 'vintage' },
    ],
    measures: [
      { ...text, name: 'sales', label: 'Sales', format: 'currency', type: 'sum', fact: 'sales', expr: 'f.amount' },
      { ...text, name: 'order', label: 'Sales made', format: 'integer', type: 'count', fact: 'sales', expr: '*' },
      { ...text, name: 'target', label: 'Target', format: 'currency', type: 'sum', fact: 'target', expr: 'f.target' },
      { ...text, name: 'attainment', label: 'Attainment', format: 'percent', type: 'ratio', numerator: 'sales', denominator: 'target' },
      { ...text, name: 'nothing', label: 'Nothing', format: 'currency', type: 'sum', fact: 'empty', expr: 'f.amount' },
      { ...text, name: 'nav', label: 'Net asset value', format: 'currency', type: 'sum', fact: 'nav', expr: 'f.nav', time: 'last' },
      { ...text, name: 'fund_irr', label: 'Fund IRR', format: 'percent', type: 'xirr', fact: 'fund_flow', amount: 'f.amount', date: 'day', terminal: 'nav' },
      { ...text, name: 'cash_irr', label: 'Cash IRR', format: 'percent', type: 'xirr', fact: 'fund_flow', amount: 'f.amount', date: 'day', where: 'f.amount <> 0' },
    ],
  };
  const DAY = '2026-01-01';
  const run = async (q: MetricQuery, today: string = '2026-03-31') => (await runQuery(engine, mini, q, today)).rows;

  before(async () => {
    await engine.exec(`
      create schema if not exists mini;
      create or replace table mini.dim_team (team_key bigint, team varchar, rank bigint, "group" varchar);
      insert into mini.dim_team values (1, 'Red', 2, 'A'), (2, 'Blue', 1, 'A'), (3, 'Green', 3, 'B'), (4, 'Idle', 4, 'B');
      create or replace table mini.fact_sales (day date, team_key bigint, amount decimal(18,2), big boolean, size bigint);
      insert into mini.fact_sales values
        (date '2026-01-05', 1, 100.00, true, 1), (date '2026-01-20', 1, 50.00, false, 2), (date '2026-02-03', 2, 80.00, false, 2),
        (date '2026-02-10', 3, 30.00, false, 3), (date '2026-02-11', 9, 20.00, true, 3), (date '2026-03-01', null, 5.00, false, 1);
      create or replace table mini.fact_target (day date, team_key bigint, target decimal(18,2));
      insert into mini.fact_target values (date '2026-01-01', 1, 120.00), (date '2026-01-01', 2, 100.00), (date '2026-01-01', 4, 60.00), (date '2026-01-01', 8, 40.00);
      create or replace table mini.fact_empty (day date, amount decimal(18,2));
      create or replace table mini.dim_fund (fund_key bigint, fund varchar, vintage bigint);
      insert into mini.dim_fund values (1, 'Alpha', 2021), (2, 'Beta', 2019), (3, 'Gamma', 2020);
      create or replace table mini.fact_fund_flow (day date, fund_key bigint, amount decimal(18,2));
      insert into mini.fact_fund_flow values
        (date '2025-01-01', 1, -1000.00), (date '2025-01-01', 2, -500.00), (date '2025-07-02', 2, 300.00), (date '2025-06-01', 3, -200.00);
      create or replace table mini.fact_nav (day date, fund_key bigint, nav decimal(18,2));
      insert into mini.fact_nav values
        (date '2025-06-30', 1, 900.00), (date '2025-06-30', 2, 400.00), (date '2026-01-01', 1, 1100.00), (date '2026-01-01', 2, 330.00),
        (date '2026-02-01', 1, 1150.00);
    `);
  });

  test('a measure that asks for the smallest first is listed that way when no order is given, and a row with nothing goes last', async () => {
    const smallestFirst: SemanticModel = {
      ...mini,
      measures: mini.measures.map((m) => (m.name === 'sales' || m.name === 'fund_irr' ? { ...m, sort: 'asc' as const } : m.name === 'target' ? { ...m, sort: 'desc' as const } : m)),
    };
    const rows = async (q: MetricQuery, today: string = '2026-03-31') => (await runQuery(engine, smallestFirst, q, today)).rows;
    const teams = async (q: MetricQuery) => (await rows(q)).map((r) => [r.team, r.sales]);
    // Idle has a target and no sales: nothing is not the smallest, so it goes last.
    assert.deepEqual(await teams({ measures: ['sales', 'target'], dimensions: ['team'] }), [[null, 25], ['Green', 30], ['Blue', 80], ['Red', 150], ['Idle', null]]);
    assert.deepEqual(await teams({ measures: ['sales', 'target'], dimensions: ['team'], limit: 2 }), [[null, 25], ['Green', 30]]);
    // Only the first measure decides, an order that is asked for still wins, and over time the periods lead.
    assert.deepEqual(await teams({ measures: ['target', 'sales'], dimensions: ['team'] }), [['Red', 150], ['Blue', 80], ['Idle', null], [null, 25], ['Green', 30]]);
    assert.deepEqual(await teams({ measures: ['sales', 'target'], dimensions: ['team'], orderBy: [{ field: 'sales', dir: 'desc' }] }), [['Red', 150], ['Blue', 80], ['Green', 30], [null, 25], ['Idle', null]]);
    assert.deepEqual((await rows({ measures: ['sales'], time: { grain: 'month', from: '2026-01-01' } })).map((r) => r.sales), [150, 130, 5]);
    // The model without the setting lists the same rows largest first.
    assert.deepEqual((await run({ measures: ['sales', 'target'], dimensions: ['team'] })).map((r) => r.team), ['Red', 'Blue', 'Green', null, 'Idle']);
    const sql = compileQuery(smallestFirst, { measures: ['sales'], dimensions: ['team'] }, '2026-03-31')[0];
    assert.match(sql, /order by\s+sales,/);
    assert.doesNotMatch(sql, /sales desc/);
    // A rate of return is put in order in code, by the same rule.
    assert.deepEqual((await rows({ measures: ['fund_irr', 'nav'], dimensions: ['fund'] }, DAY)).map((r) => r.fund), ['Alpha', 'Beta', 'Gamma']);
    assert.deepEqual((await rows({ measures: ['fund_irr', 'nav'], dimensions: ['fund'], limit: 1 }, DAY)).map((r) => r.fund), ['Alpha']);
  });

  test('rows with no matching dimension row keep their figures, in one group across both facts', async () => {
    assert.deepEqual(await run({ measures: ['sales', 'target', 'attainment'], dimensions: ['team'] }), [
      { team: 'Red', sales: 150, target: 120, attainment: 1.25 },
      { team: 'Blue', sales: 80, target: 100, attainment: 0.8 },
      { team: 'Green', sales: 30, target: null, attainment: null },
      { team: null, sales: 25, target: 40, attainment: 0.625 },
      { team: 'Idle', sales: null, target: 60, attainment: null },
    ]);
    // The split adds up to the total: nothing is lost to the missing links.
    assert.deepEqual(await run({ measures: ['sales', 'target'] }), [{ sales: 285, target: 320 }]);
  });

  test('a dimension with an order of its own is put in that order, missing values last', async () => {
    const q: MetricQuery = { measures: ['sales', 'target'], dimensions: ['team'], orderBy: [{ field: 'team', dir: 'asc' }] };
    assert.deepEqual((await run(q)).map((r) => r.team), ['Blue', 'Red', 'Green', 'Idle', null]);
    assert.deepEqual((await run({ ...q, orderBy: [{ field: 'team', dir: 'desc' }] })).map((r) => r.team), ['Idle', 'Green', 'Red', 'Blue', null]);
    assert.deepEqual((await run({ measures: ['sales'], dimensions: ['team'], orderBy: [{ field: 'team', dir: 'asc' }] })).map((r) => r.team), ['Blue', 'Red', 'Green', null]);
    // The sort column is not in the result.
    assert.deepEqual(Object.keys((await run(q))[0]), ['team', 'sales', 'target']);
  });

  test('"not in" keeps rows with no value; "in" does not', async () => {
    const out: QueryFilter = { dimension: 'team', op: 'not in', values: ['Red'] };
    assert.deepEqual(await run({ measures: ['sales', 'target'], filters: [out] }), [{ sales: 135, target: 200 }]);
    assert.deepEqual((await run({ measures: ['sales', 'target'], dimensions: ['team'], filters: [out], orderBy: [{ field: 'team', dir: 'asc' }] })).map((r) => r.team), [
      'Blue',
      'Green',
      'Idle',
      null,
    ]);
    assert.deepEqual(await run({ measures: ['sales', 'target'], filters: [{ dimension: 'team', op: 'in', values: ['Red', 'Blue', 'Nobody'] }] }), [{ sales: 230, target: 220 }]);
  });

  test('a dimension called "group" over a column called "group", and a measure called "order"', async () => {
    assert.deepEqual(await run({ measures: ['order', 'sales'], dimensions: ['group'] }), [
      { group: 'A', order: 3, sales: 230 },
      { group: null, order: 2, sales: 25 },
      { group: 'B', order: 1, sales: 30 },
    ]);
    assert.deepEqual(await run({ measures: ['order', 'target'], dimensions: ['group'], time: { grain: 'year' }, orderBy: [{ field: 'order', dir: 'asc' }] }), [
      { group: 'B', period: '2026-01-01', order: 1, target: 60 },
      { group: null, period: '2026-01-01', order: 2, target: 40 },
      { group: 'A', period: '2026-01-01', order: 3, target: 220 },
    ]);
    const [sql] = compileQuery(mini, { measures: ['order'], dimensions: ['group'] }, DAY);
    assert.match(sql, /dim_team\."group" as "group",\n {4}count\(\*\) as "order"/);
    assert.match(sql, /order by "order" desc, "group"$/);
  });

  test('a flag and a number as dimensions, and as filters given as text', async () => {
    assert.deepEqual(await run({ measures: ['sales'], dimensions: ['big'] }), [
      { big: false, sales: 165 },
      { big: true, sales: 120 },
    ]);
    assert.deepEqual(await run({ measures: ['sales'], dimensions: ['size'], orderBy: [{ field: 'size', dir: 'desc' }] }), [
      { size: 3, sales: 50 },
      { size: 2, sales: 130 },
      { size: 1, sales: 105 },
    ]);
    assert.deepEqual(await run({ measures: ['sales'], filters: [{ dimension: 'big', op: 'in', values: ['true'] }] }), [{ sales: 120 }]);
    assert.deepEqual(await run({ measures: ['sales'], filters: [{ dimension: 'size', op: 'in', values: ['2', '3'] }] }), [{ sales: 180 }]);
    assert.deepEqual(await run({ measures: ['sales'], filters: [{ dimension: 'size', op: 'not in', values: ['2', '3'] }] }), [{ sales: 105 }]);
    // A value that is not a number or a flag matches nothing, instead of stopping the query.
    assert.deepEqual(await run({ measures: ['sales'], filters: [{ dimension: 'size', op: 'in', values: ['2', 'lots'] }] }), [{ sales: 130 }]);
    assert.deepEqual(await run({ measures: ['sales'], filters: [{ dimension: 'big', op: 'not in', values: ['maybe'] }] }), [{ sales: 285 }]);
  });

  test('a table with no rows: one empty row with no grain, no rows with one', async () => {
    assert.deepEqual(await run({ measures: ['nothing'] }), [{ nothing: null }]);
    assert.deepEqual(await run({ measures: ['nothing'], time: { grain: 'month' } }), []);
    assert.deepEqual(await run({ measures: ['sales', 'nothing'] }), [{ sales: 285, nothing: null }]);
    // Beside a fact that has rows, the periods come from that fact.
    assert.deepEqual(await run({ measures: ['sales', 'nothing'], time: { grain: 'month' } }), [
      { period: '2026-01-01', sales: 150, nothing: null },
      { period: '2026-02-01', sales: 130, nothing: null },
      { period: '2026-03-01', sales: 5, nothing: null },
    ]);
    // A stated start gives a row for every period from there on.
    assert.deepEqual(await run({ measures: ['nothing'], time: { grain: 'month', from: '2026-02-10' } }), [
      { period: '2026-02-01', nothing: null },
      { period: '2026-03-01', nothing: null },
    ]);
  });

  test('a period before a group\'s first row has no row in a running total; later empty periods do', async () => {
    const withRunning: SemanticModel = {
      ...mini,
      measures: [...mini.measures, { ...text, name: 'sales_to_date', label: 'Sales to date', format: 'currency', type: 'sum', fact: 'sales', expr: 'f.amount', time: 'cumulative' }],
    };
    const result = await runQuery(engine, withRunning, { measures: ['sales_to_date', 'sales'], dimensions: ['team'], time: { grain: 'month' }, filters: [{ dimension: 'team', op: 'in', values: ['Red', 'Blue'] }] }, '2026-03-31');
    assert.deepEqual(result.rows, [
      { team: 'Red', period: '2026-01-01', sales_to_date: 150, sales: 150 },
      { team: 'Blue', period: '2026-02-01', sales_to_date: 80, sales: 80 },
      { team: 'Red', period: '2026-02-01', sales_to_date: 150, sales: null },
      { team: 'Blue', period: '2026-03-01', sales_to_date: 80, sales: null },
      { team: 'Red', period: '2026-03-01', sales_to_date: 150, sales: null },
    ]);
    assert.match(result.sql[0], /^-- A group has a row for the periods where it has data, and for every period after its first row in a running total\./);
    // With no split there is a row for every period, before the first sale too.
    assert.deepEqual((await runQuery(engine, withRunning, { measures: ['sales_to_date'], time: { grain: 'month', from: '2025-11-15' } }, '2026-03-31')).rows, [
      { period: '2025-11-01', sales_to_date: null },
      { period: '2025-12-01', sales_to_date: null },
      { period: '2026-01-01', sales_to_date: 150 },
      { period: '2026-02-01', sales_to_date: 280 },
      { period: '2026-03-01', sales_to_date: 285 },
    ]);
  });

  test('a rate of return counts what is still held as a last payment in', async () => {
    const rows = await run({ measures: ['fund_irr', 'nav', 'cash_irr'], dimensions: ['fund'], orderBy: [{ field: 'fund_irr', dir: 'asc' }] }, DAY);
    // Alpha: 1,000 out, 1,100 held exactly a year later. Ten per cent.
    assert.deepEqual(rows[0], { fund: 'Alpha', fund_irr: 0.1, nav: 1100, cash_irr: null });
    // Beta: checked against a bisection of its own.
    const beta = rateByBisection([
      { day: '2025-01-01', amount: -500 },
      { day: '2025-07-02', amount: 300 },
      { day: '2026-01-01', amount: 330 },
    ]) as number;
    const cashOnly = rateByBisection([
      { day: '2025-01-01', amount: -500 },
      { day: '2025-07-02', amount: 300 },
    ]) as number;
    assert.equal(rows[1].fund, 'Beta');
    assert.ok(same(rows[1].fund_irr, beta) && beta > 0.3, `${String(rows[1].fund_irr)} against ${beta}`);
    assert.ok(same(rows[1].cash_irr, cashOnly) && cashOnly < 0, `${String(rows[1].cash_irr)} against ${cashOnly}`);
    assert.equal(rows[1].nav, 330);
    // Gamma has paid out and holds nothing: no rate, but it still has a row.
    assert.deepEqual(rows[2], { fund: 'Gamma', fund_irr: null, nav: null, cash_irr: null });
    assert.equal(rows.length, 3);
  });

  test('what is still held is taken at the end of the range, from the latest snapshot on or before it', async () => {
    const rows = await run({ measures: ['fund_irr'], dimensions: ['fund'], time: { to: '2025-08-01' } }, DAY);
    // Alpha: 1,000 out on 1 January, 900 held (the June snapshot) on 1 August, 212 days later.
    const alpha = Math.pow(0.9, 365 / 212) - 1;
    const row = rows.find((r) => r.fund === 'Alpha') as Row;
    assert.ok(Math.abs((row.fund_irr as number) - alpha) < 1e-9, `${String(row.fund_irr)} against ${alpha}`);
    const sql = compileQuery(mini, { measures: ['fund_irr'], dimensions: ['fund'], time: { to: '2025-08-01' } }, DAY);
    assert.equal(sql.length, 2);
    assert.match(sql[0], /^-- The dated cash flows behind Fund IRR\./);
    assert.match(sql[1], /^-- Net asset value on 2025-08-01: what is still held, counted as a last payment in for Fund IRR\./);
    assert.equal(compileQuery(mini, { measures: ['fund_irr', 'nav', 'cash_irr'], dimensions: ['fund'] }, DAY).length, 4);
  });

  test('a balance is read on the table\'s latest snapshot day, not each group\'s own', async () => {
    // By 31 March the latest snapshot is 1 February, and only Alpha is in it.
    assert.deepEqual(await run({ measures: ['nav'], dimensions: ['fund'] }), [{ fund: 'Alpha', nav: 1150 }]);
    assert.deepEqual(await run({ measures: ['nav'] }), [{ nav: 1150 }]);
    assert.deepEqual(await run({ measures: ['nav'], filters: [{ dimension: 'fund', op: 'in', values: ['Beta'] }] }), [{ nav: null }]);
    // By quarter: each quarter's own latest day.
    assert.deepEqual(await run({ measures: ['nav'], time: { grain: 'quarter', from: '2025-04-01' }, filters: [{ dimension: 'fund', op: 'in', values: ['Beta'] }] }), [
      { period: '2025-04-01', nav: 400 },
      { period: '2025-07-01', nav: null },
      { period: '2025-10-01', nav: null },
      { period: '2026-01-01', nav: null },
    ]);
    assert.deepEqual(await run({ measures: ['nav'], dimensions: ['fund'], time: { grain: 'quarter' } }), [
      { fund: 'Beta', period: '2025-04-01', nav: 400 },
      { fund: 'Alpha', period: '2025-04-01', nav: 900 },
      { fund: 'Alpha', period: '2026-01-01', nav: 1150 },
    ]);
  });

  test('a balance with no grain is read at the end of the range, wherever the range starts', async () => {
    // Snapshots on 30 June 2025, 1 January 2026 and 1 February 2026. A range that holds none of them still
    // has a balance: the one that stood at its end.
    assert.deepEqual(await run({ measures: ['nav'], time: { from: '2025-08-01', to: '2025-12-31' } }), [{ nav: 1300 }]);
    assert.deepEqual(await run({ measures: ['nav'], time: { from: '2026-01-15', to: '2026-01-15' } }), [{ nav: 1430 }]);
    assert.deepEqual(await run({ measures: ['nav'], time: { to: '2026-01-15' } }), [{ nav: 1430 }]);
    assert.deepEqual(await run({ measures: ['nav'], dimensions: ['fund'], time: { from: '2026-01-15', to: '2026-01-20' } }), [
      { fund: 'Alpha', nav: 1100 },
      { fund: 'Beta', nav: 330 },
    ]);
    // Before the first snapshot there is nothing to read.
    assert.deepEqual(await run({ measures: ['nav'], time: { from: '2025-01-01', to: '2025-03-31' } }), [{ nav: null }]);
    // With a grain, a period with no snapshot of its own stays empty: nothing is carried into it.
    assert.deepEqual(await run({ measures: ['nav'], time: { grain: 'quarter', from: '2025-07-01', to: '2025-12-31' } }), [
      { period: '2025-07-01', nav: null },
      { period: '2025-10-01', nav: null },
    ]);
  });

  test('rows with a rate of return are ordered and cut in code, the same way SQL would', async () => {
    const q: MetricQuery = { measures: ['fund_irr', 'nav'], dimensions: ['fund'] };
    assert.deepEqual((await run(q, DAY)).map((r) => r.fund), ['Beta', 'Alpha', 'Gamma']);
    assert.deepEqual((await run({ ...q, limit: 1 }, DAY)).map((r) => r.fund), ['Beta']);
    assert.deepEqual((await run({ ...q, orderBy: [{ field: 'fund_irr', dir: 'asc' }] }, DAY)).map((r) => r.fund), ['Alpha', 'Beta', 'Gamma']);
    // Funds have an order of their own (vintage): Beta 2019, Gamma 2020, Alpha 2021.
    assert.deepEqual((await run({ ...q, orderBy: [{ field: 'fund', dir: 'asc' }] }, DAY)).map((r) => r.fund), ['Beta', 'Gamma', 'Alpha']);
    assert.deepEqual((await run({ ...q, orderBy: [{ field: 'fund', dir: 'desc' }], limit: 2 }, DAY)).map((r) => r.fund), ['Alpha', 'Gamma']);
    assert.deepEqual((await run({ ...q, orderBy: [{ field: 'nav', dir: 'asc' }] }, DAY)).map((r) => r.fund), ['Beta', 'Alpha', 'Gamma']);
    assert.deepEqual(Object.keys((await run(q, DAY))[0]), ['fund', 'fund_irr', 'nav']);
    // With no split there is one row, whether or not there is a rate.
    assert.deepEqual(await run({ measures: ['cash_irr'], filters: [{ dimension: 'fund', op: 'in', values: ['Alpha'] }] }, DAY), [{ cash_irr: null }]);
    assert.deepEqual(await run({ measures: ['cash_irr'], filters: [{ dimension: 'fund', op: 'in', values: ['Nobody'] }] }, DAY), [{ cash_irr: null }]);
  });
});

// ------------------------------------------------------------------------------------------------ xirr

describe('xirr', () => {
  test('cases worked by hand', () => {
    // 1,000 out, 1,100 back exactly 365 days later.
    assert.equal(xirr([{ day: '2025-01-01', amount: -1000 }, { day: '2026-01-01', amount: 1100 }]), 0.1);
    // 1,000 out, 1,210 back 731 days later (2024 is a leap year): (1.21) ^ (365 / 731) - 1.
    const twoYears = xirr([{ day: '2024-01-01', amount: -1000 }, { day: '2026-01-01', amount: 1210 }]) as number;
    assert.ok(Math.abs(twoYears - (Math.pow(1.21, 365 / 731) - 1)) < 1e-9);
    // Money back equal to money out: no return.
    assert.equal(xirr([{ day: '2025-03-01', amount: -500 }, { day: '2025-09-01', amount: 250 }, { day: '2025-12-01', amount: 250 }]), 0);
    // Doubling in half a year (182.5 days is not a whole day, so use 73 days: a fifth of a year). 2 ^ 5 - 1 = 31.
    const fast = xirr([{ day: '2025-01-01', amount: -100 }, { day: '2025-03-15', amount: 200 }]) as number;
    assert.ok(Math.abs(fast - 31) < 1e-6, String(fast));
    // Losing nearly everything: Newton cannot get there from 10%, the bisection does.
    const loss = xirr([{ day: '2025-01-01', amount: -1000 }, { day: '2026-01-01', amount: 1 }]) as number;
    assert.ok(Math.abs(loss - -0.999) < 1e-9, String(loss));
    // Two calls and two distributions, checked by putting the rate back in.
    const flows = [
      { day: '2024-02-01', amount: -4000 },
      { day: '2024-08-15', amount: -6000 },
      { day: '2025-06-30', amount: 3000 },
      { day: '2026-03-31', amount: 9500 },
    ];
    const rate = xirr(flows) as number;
    const worth = flows.reduce((total, f) => total + f.amount / Math.pow(1 + rate, diffDays('2024-02-01', f.day) / 365), 0);
    assert.ok(Math.abs(worth) < 1e-4, `the flows are worth ${worth} at ${rate}`);
    assert.ok(rate > 0.1 && rate < 0.2);
  });

  test('no answer gives null', () => {
    assert.equal(xirr([]), null);
    assert.equal(xirr([{ day: '2025-01-01', amount: -100 }]), null);
    assert.equal(xirr([{ day: '2025-01-01', amount: -100 }, { day: '2025-06-01', amount: -50 }]), null);
    assert.equal(xirr([{ day: '2025-01-01', amount: 100 }, { day: '2025-06-01', amount: 50 }]), null);
    assert.equal(xirr([{ day: '2025-01-01', amount: -100 }, { day: '2025-01-01', amount: 150 }]), null);
    assert.equal(xirr([{ day: '2025-01-01', amount: -100 }, { day: '2025-06-01', amount: 0 }]), null);
  });

  test('property: random flows agree with a bisection written apart from it, whatever order they come in', () => {
    const random = rng(31337);
    let solved = 0;
    for (let i = 0; i < 600; i++) {
      // Money out first, money back later: one change of sign, so one rate.
      const outs = 1 + Math.floor(random() * 4);
      const ins = 1 + Math.floor(random() * 5);
      const flows: { day: string; amount: number }[] = [];
      let paidOut = 0;
      for (let k = 0; k < outs; k++) {
        const amount = Math.round((50 + random() * 5000) * 100) / 100;
        paidOut += amount;
        flows.push({ day: addDays('2022-01-01', Math.floor(random() * 300)), amount: -amount });
      }
      // Between a third and four times the money comes back, so the rate is one a fund could have.
      const comesBack = paidOut * (0.33 + random() * 3.7);
      const shares = Array.from({ length: ins }, () => 0.1 + random());
      const whole = shares.reduce((sum, share) => sum + share, 0);
      for (const share of shares) flows.push({ day: addDays('2022-11-01', Math.floor(random() * 1500)), amount: Math.round(((comesBack * share) / whole) * 100) / 100 });
      const expected = rateByBisection(flows);
      // Shuffle: the order of the rows must not matter.
      const shuffled = flows.map((f) => ({ f, at: random() })).sort((a, b) => a.at - b.at).map((x) => x.f);
      const actual = xirr(shuffled);
      if (expected === null) {
        assert.equal(actual, null, JSON.stringify(flows));
        continue;
      }
      assert.ok(actual !== null, `no rate for ${JSON.stringify(flows)}, expected ${expected}`);
      assert.ok(Math.abs(actual - expected) <= 1e-7 * Math.max(1, Math.abs(expected)), `${actual} against ${expected} for ${JSON.stringify(flows)}`);
      solved += 1;

      // Two flows have an answer in closed form.
      const days = 1 + Math.floor(random() * 2000);
      const paid = 100 + random() * 900;
      const back = paid * (0.2 + random() * 3);
      const closed = Math.pow(back / paid, 365 / days) - 1;
      const two = xirr([{ day: addDays('2020-01-01', days), amount: back }, { day: '2020-01-01', amount: -paid }]);
      if (closed > -0.999999 && closed < 1e6) {
        assert.ok(two !== null && Math.abs(two - closed) <= 1e-7 * Math.max(1, Math.abs(closed)), `${String(two)} against ${closed} (${paid} out, ${back} back after ${days} days)`);
      }
    }
    assert.equal(solved, 600);
  });

  test('the rate of return over the test project\'s cash flows, by account and in total', async () => {
    const model = semanticFixture();
    const flows = await engine.query('select account, flow_date, amount from core.fact_cashflow order by flow_date, flow_id');
    const by = new Map<string, { day: string; amount: number }[]>();
    for (const row of flows.rows) {
      const list = by.get(String(row.account)) ?? [];
      list.push({ day: String(row.flow_date), amount: row.amount as number });
      by.set(String(row.account), list);
    }
    const expected = [...by.entries()].map(([account, list]) => ({ account, irr: rateByBisection(list) as number })).sort((a, b) => b.irr - a.irr);
    const result = await runQuery(engine, model, { measures: ['irr'], dimensions: ['account'] }, TODAY);
    assert.deepEqual(result.rows.map((r) => r.account), expected.map((e) => e.account));
    result.rows.forEach((row, i) => assert.ok(Math.abs((row.irr as number) - expected[i].irr) < 1e-8, `${String(row.account)}: ${String(row.irr)} against ${expected[i].irr}`));
    // One account loses money, so the test covers a negative rate too.
    assert.ok(expected[0].irr > 0 && expected[expected.length - 1].irr < 0);
    assert.equal(result.sql.length, 1);

    const total = await runQuery(engine, model, { measures: ['irr', 'net_flow'] }, TODAY);
    const all = rateByBisection(flows.rows.map((row) => ({ day: String(row.flow_date), amount: row.amount as number }))) as number;
    assert.ok(Math.abs((total.rows[0].irr as number) - all) < 1e-8);
    assert.deepEqual(Object.keys(total.rows[0]), ['irr', 'net_flow']);
    assert.equal(total.sql.length, 2);
    // Before any money has come back there is no rate.
    assert.deepEqual((await runQuery(engine, model, { measures: ['irr'], time: { to: '2025-05-31' } }, TODAY)).rows, [{ irr: null }]);
  });
});

// ------------------------------------------------------------------------------------------------ the headline property test

type Fact = 'orders' | 'stock' | 'cashflow';
type Mode = 'additive' | 'last' | 'cumulative';
type Line = { day: string } & Record<string, string | number>;
type Bases = Record<string, number | null>;

const notReturned = (row: Line) => row.order_status !== 'returned';
const returned = (row: Line) => row.order_status === 'returned';

const total = (field: string, keep?: (row: Line) => boolean) => (rows: Line[]) => {
  const used = keep ? rows.filter(keep) : rows;
  if (used.length === 0) return null;
  let sum = 0;
  for (const row of used) sum += row[field] as number;
  return sum;
};
const howMany = (keep?: (row: Line) => boolean) => (rows: Line[]) => (keep ? rows.filter(keep) : rows).length;
const different = (field: string) => (rows: Line[]) => new Set(rows.map((row) => row[field])).size;
const mean = (field: string) => (rows: Line[]) => (rows.length === 0 ? null : (total(field)(rows) as number) / rows.length);
const extreme = (field: string, pick: (a: number, b: number) => number, keep?: (row: Line) => boolean) => (rows: Line[]) => {
  const used = keep ? rows.filter(keep) : rows;
  return used.length === 0 ? null : used.map((row) => row[field] as number).reduce((a, b) => pick(a, b));
};

/** Every aggregate in the extended model, written again here as a plain loop over rows. Money is in pence. */
const BASES: Record<string, { fact: Fact; mode: Mode; pence?: boolean; value: (rows: Line[]) => number | null }> = {
  revenue: { fact: 'orders', mode: 'additive', pence: true, value: total('revenue', notReturned) },
  cost: { fact: 'orders', mode: 'additive', pence: true, value: total('cost', notReturned) },
  units: { fact: 'orders', mode: 'additive', value: total('quantity', notReturned) },
  orders: { fact: 'orders', mode: 'additive', value: different('order_id') },
  customers: { fact: 'orders', mode: 'additive', value: different('customer_key') },
  returned_revenue: { fact: 'orders', mode: 'additive', pence: true, value: total('revenue', returned) },
  lines: { fact: 'orders', mode: 'additive', value: howMany() },
  returned_lines: { fact: 'orders', mode: 'additive', value: howMany(returned) },
  avg_quantity: { fact: 'orders', mode: 'additive', value: mean('quantity') },
  biggest_line: { fact: 'orders', mode: 'additive', pence: true, value: extreme('revenue', Math.max) },
  smallest_kept_line: { fact: 'orders', mode: 'additive', pence: true, value: extreme('revenue', Math.min, notReturned) },
  revenue_to_date: { fact: 'orders', mode: 'cumulative', pence: true, value: total('revenue', notReturned) },
  customers_to_date: { fact: 'orders', mode: 'cumulative', value: different('customer_key') },
  stock_on_hand: { fact: 'stock', mode: 'last', value: total('on_hand') },
  avg_stock: { fact: 'stock', mode: 'last', value: mean('on_hand') },
  lowest_stock: { fact: 'stock', mode: 'last', value: extreme('on_hand', Math.min) },
  net_flow: { fact: 'cashflow', mode: 'additive', pence: true, value: total('amount') },
  money_out: { fact: 'cashflow', mode: 'additive', pence: true, value: total('amount', (row) => (row.amount as number) < 0) },
  flow_to_date: { fact: 'cashflow', mode: 'cumulative', pence: true, value: total('amount') },
};

const divide = (above: number | null, below: number | null) => (above === null || below === null || below === 0 ? null : above / below);
const margin = (b: Bases) => (b.revenue === null || b.cost === null ? null : (b.revenue - b.cost) / 100);
const pounds = (pence: number | null) => (pence === null ? null : pence / 100);

/** Every measure that is arithmetic over aggregates, written again here. */
const BUILT: Record<string, { needs: string[]; value: (b: Bases) => number | null }> = {
  gross_margin: { needs: ['revenue', 'cost'], value: margin },
  margin_pct: { needs: ['revenue', 'cost'], value: (b) => divide(margin(b), pounds(b.revenue)) },
  avg_order_value: { needs: ['revenue', 'orders'], value: (b) => divide(pounds(b.revenue), b.orders) },
  margin_per_unit: { needs: ['revenue', 'cost', 'units'], value: (b) => divide(margin(b), b.units) },
  return_rate: { needs: ['returned_revenue', 'revenue'], value: (b) => divide(pounds(b.returned_revenue), pounds(b.revenue)) },
  revenue_per_stock: { needs: ['revenue', 'stock_on_hand'], value: (b) => divide(pounds(b.revenue), b.stock_on_hand) },
  markup_x100: {
    needs: ['revenue', 'cost'],
    value: (b) => {
      const ratio = divide(b.revenue === null || b.cost === null ? null : b.revenue - b.cost, pounds(b.cost));
      return ratio === null ? null : ratio - 0.5;
    },
  },
  share_of_margin: {
    needs: ['revenue', 'cost', 'returned_revenue'],
    value: (b) => divide(divide(margin(b), pounds(b.revenue)), divide(pounds(b.returned_revenue), pounds(b.revenue))),
  },
};

const FACT_DIMENSIONS: Record<Fact, string[]> = {
  orders: ['customer', 'segment', 'region', 'product', 'category', 'order_status'],
  stock: ['product', 'category'],
  cashflow: ['account'],
};

const needsOf = (measure: string): string[] => (measure === 'irr' ? [] : BUILT[measure] ? BUILT[measure].needs : [measure]);
const factsOf = (measure: string): Fact[] => (measure === 'irr' ? ['cashflow'] : [...new Set(needsOf(measure).map((n) => BASES[n].fact))]);

describe('property: random queries against a calculation in plain loops', () => {
  const model = extended();
  const data: Record<Fact, Line[]> = { orders: [], stock: [], cashflow: [] };
  const valuesOf: Record<string, string[]> = {};

  before(async () => {
    // The tables are fetched once, as they are. Everything after this is loops in this file.
    const pence = (value: Value) => Math.round((value as number) * 100);
    const customers = new Map<number, Row>();
    for (const row of (await engine.query('select * from core.dim_customer order by customer_key')).rows) customers.set(row.customer_key as number, row);
    const products = new Map<number, Row>();
    for (const row of (await engine.query('select * from core.dim_product order by product_key')).rows) products.set(row.product_key as number, row);
    for (const row of (await engine.query('select * from core.fact_order_line order by order_line_id')).rows) {
      const customer = customers.get(row.customer_key as number) as Row;
      const product = products.get(row.product_key as number) as Row;
      data.orders.push({
        day: String(row.order_date),
        customer: String(customer.customer_name),
        segment: String(customer.segment),
        region: String(customer.region),
        product: String(product.product_name),
        category: String(product.category),
        order_status: String(row.status),
        order_id: String(row.order_id),
        customer_key: row.customer_key as number,
        quantity: row.quantity as number,
        revenue: pence(row.revenue),
        cost: pence(row.cost),
      });
    }
    for (const row of (await engine.query('select * from mart.fact_stock_daily order by snapshot_date, product_key')).rows) {
      const product = products.get(row.product_key as number) as Row;
      data.stock.push({ day: String(row.snapshot_date), product: String(product.product_name), category: String(product.category), on_hand: row.on_hand as number });
    }
    for (const row of (await engine.query('select * from core.fact_cashflow order by flow_id')).rows) {
      data.cashflow.push({ day: String(row.flow_date), account: String(row.account), amount: pence(row.amount) });
    }
    for (const fact of Object.keys(data) as Fact[]) {
      for (const dimension of FACT_DIMENSIONS[fact]) {
        valuesOf[dimension] = [...new Set([...(valuesOf[dimension] ?? []), ...data[fact].map((row) => String(row[dimension]))])].sort();
      }
    }
  });

  /** What the query should return, worked out with no SQL. */
  function expectedRows(q: MetricQuery, today: string): Row[] {
    const dimensions = q.dimensions ?? [];
    const grain = q.time?.grain;
    const from = q.time?.from;
    const to = q.time?.to ?? today;
    const inRange = (row: Line) => (from === undefined || row.day >= from) && row.day <= to;
    const passes = (row: Line) =>
      (q.filters ?? []).every((f) => (f.op === 'in' ? f.values.includes(String(row[f.dimension])) : !f.values.includes(String(row[f.dimension]))));
    const needed = [...new Set(q.measures.flatMap(needsOf))];
    const facts = [...new Set(needed.map((n) => BASES[n].fact))];

    // The periods: from the start of the range, or of the data in the facts the query reads, to the period the range ends in.
    const periods: string[] = [];
    if (grain) {
      let first = from;
      if (first === undefined) {
        for (const fact of facts) for (const row of data[fact]) if (first === undefined || row.day < first) first = row.day;
      }
      if (first !== undefined) {
        for (let at = startOf(first, grain); at <= startOf(to, grain); at = addPeriods(at, grain, 1)) periods.push(at);
      }
    }

    interface Group {
      dimensions: Value[];
      period: string | null;
      bases: Bases;
      flows: Line[];
    }
    const groups = new Map<string, Group>();
    const groupFor = (dims: Value[], period: string | null): Group => {
      const key = JSON.stringify([dims, period]);
      let group = groups.get(key);
      if (!group) {
        group = { dimensions: dims, period, bases: {}, flows: [] };
        groups.set(key, group);
      }
      return group;
    };
    const dimsOf = (row: Line): Value[] => dimensions.map((d) => row[d]);

    for (const fact of facts) {
      for (const mode of ['additive', 'last', 'cumulative'] as Mode[]) {
        const names = needed.filter((n) => BASES[n].fact === fact && BASES[n].mode === mode);
        if (names.length === 0) continue;
        const buckets = new Map<string, { dims: Value[]; period: string | null; rows: Line[] }>();
        const put = (row: Line, period: string | null) => {
          const key = JSON.stringify([dimsOf(row), period]);
          if (!buckets.has(key)) buckets.set(key, { dims: dimsOf(row), period, rows: [] });
          (buckets.get(key) as { rows: Line[] }).rows.push(row);
        };
        if (mode === 'additive') {
          for (const row of data[fact]) if (inRange(row) && passes(row)) put(row, grain ? startOf(row.day, grain) : null);
        } else if (mode === 'last') {
          // The latest day the table has in each period, whatever the filters; then that day's rows.
          const latest = new Map<string, string>();
          for (const row of data[fact]) {
            if (!inRange(row)) continue;
            const period = grain ? startOf(row.day, grain) : '';
            if (!latest.has(period) || row.day > (latest.get(period) as string)) latest.set(period, row.day);
          }
          for (const row of data[fact]) {
            if (!inRange(row)) continue;
            const period = grain ? startOf(row.day, grain) : '';
            if (latest.get(period) === row.day && passes(row)) put(row, grain ? period : null);
          }
        } else if (grain) {
          for (const period of periods) {
            const last = endOf(period, grain) < to ? endOf(period, grain) : to;
            for (const row of data[fact]) if (row.day <= last && passes(row)) put(row, period);
          }
        } else {
          for (const row of data[fact]) if (row.day <= to && passes(row)) put(row, null);
        }
        // With nothing to split by, an aggregate over no rows is still one row.
        if (dimensions.length === 0 && !grain && buckets.size === 0) buckets.set('none', { dims: [], period: null, rows: [] });
        for (const bucket of buckets.values()) {
          const group = groupFor(bucket.dims, bucket.period);
          for (const name of names) group.bases[name] = BASES[name].value(bucket.rows);
        }
      }
    }
    if (q.measures.includes('irr')) {
      for (const row of data.cashflow) if (inRange(row) && passes(row)) groupFor(dimsOf(row), null).flows.push(row);
    }
    if (dimensions.length === 0) {
      if (grain) for (const period of periods) groupFor([], period);
      else groupFor([], null);
    }

    const measureValue = (name: string, group: Group): number | null => {
      if (name === 'irr') return rateByBisection(group.flows.map((row) => ({ day: row.day, amount: (row.amount as number) / 100 })));
      const bases: Bases = {};
      for (const need of needsOf(name)) bases[need] = group.bases[need] ?? null;
      if (BUILT[name]) return BUILT[name].value(bases);
      return BASES[name].pence ? pounds(bases[name]) : bases[name];
    };
    let rows: Row[] = [];
    for (const group of groups.values()) {
      // A period outside the range of periods cannot come back when the periods drive the result.
      if (grain && dimensions.length === 0 && !periods.includes(group.period as string)) continue;
      const row: Row = {};
      dimensions.forEach((d, i) => (row[d] = group.dimensions[i]));
      if (grain) row.period = group.period;
      for (const name of q.measures) row[name] = measureValue(name, group);
      rows.push(row);
    }

    const order: { field: string; dir: 'asc' | 'desc' }[] = [];
    const by = (field: string, dir: 'asc' | 'desc') => {
      if (!order.some((o) => o.field === field)) order.push({ field, dir });
    };
    if (q.orderBy && q.orderBy.length > 0) for (const o of q.orderBy) by(o.field, o.dir);
    else if (!grain) by(q.measures[0], 'desc');
    if (grain) by('period', 'asc');
    for (const d of dimensions) by(d, 'asc');
    rows.sort((a, b) => {
      for (const o of order) {
        const x = a[o.field];
        const y = b[o.field];
        if (x === y) continue;
        if (x === null) return 1;
        if (y === null) return -1;
        const c = (x as number | string) < (y as number | string) ? -1 : 1;
        return o.dir === 'desc' ? -c : c;
      }
      return 0;
    });
    if (q.limit !== undefined) rows = rows.slice(0, q.limit);
    return rows;
  }

  function randomQuery(random: () => number): MetricQuery {
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
    const chance = (p: number) => random() < p;
    const day = (first: string, last: string) => addDays(first, Math.floor(random() * (diffDays(first, last) + 1)));
    const plain = [...Object.keys(BASES), ...Object.keys(BUILT)];

    const withRate = chance(0.1);
    const measures: string[] = [];
    if (withRate) {
      measures.push('irr');
      if (chance(0.5)) measures.push(pick(['net_flow', 'money_out', 'flow_to_date']));
      if (chance(0.3)) measures.reverse();
    } else {
      const count = 1 + Math.floor(random() * 3);
      while (measures.length < count) {
        const name = pick(plain);
        if (!measures.includes(name)) measures.push(name);
      }
    }
    // What every measure can be split by: the dimensions all of its facts share.
    const facts = [...new Set(measures.flatMap(factsOf))];
    const usable = FACT_DIMENSIONS[facts[0]].filter((d) => facts.every((f) => FACT_DIMENSIONS[f].includes(d)));

    const q: MetricQuery = { measures };
    const dimensions: string[] = [];
    const wanted = chance(0.35) ? 0 : chance(0.7) ? 1 : 2;
    while (dimensions.length < Math.min(wanted, usable.length)) {
      const d = pick(usable);
      if (!dimensions.includes(d)) dimensions.push(d);
    }
    if (dimensions.length > 0) q.dimensions = dimensions;

    const grain: Grain | undefined = withRate || chance(0.45) ? undefined : pick<Grain>(['day', 'week', 'month', 'month', 'quarter', 'quarter', 'year']);
    const time: NonNullable<MetricQuery['time']> = {};
    if (grain) time.grain = grain;
    if (chance(0.6)) time.to = day('2025-02-01', '2026-04-30');
    const to = time.to ?? TODAY;
    if (grain === 'day') time.from = addDays(to, -Math.floor(random() * 50));
    else if (chance(0.5)) time.from = day('2024-11-01', to);
    if (Object.keys(time).length > 0) q.time = time;

    const filters: QueryFilter[] = [];
    const filterCount = chance(0.55) ? 0 : chance(0.7) ? 1 : 2;
    for (let i = 0; i < Math.min(filterCount, usable.length); i++) {
      const dimension = pick(usable);
      const chosen: string[] = [];
      const many = 1 + Math.floor(random() * 3);
      for (let k = 0; k < many; k++) chosen.push(chance(0.08) ? 'No such value' : pick(valuesOf[dimension]));
      filters.push({ dimension, op: chance(0.65) ? 'in' : 'not in', values: chosen });
    }
    if (filters.length > 0) q.filters = filters;

    if (chance(0.25)) {
      const fields = [...dimensions, ...(grain ? ['period'] : []), ...measures];
      const orderBy: NonNullable<MetricQuery['orderBy']> = [];
      const many = 1 + Math.floor(random() * 2);
      for (let k = 0; k < many; k++) {
        const field = pick(fields);
        if (!orderBy.some((o) => o.field === field)) orderBy.push({ field, dir: chance(0.5) ? 'asc' : 'desc' });
      }
      q.orderBy = orderBy;
    }
    if (chance(0.25)) q.limit = 1 + Math.floor(random() * 15);
    return q;
  }

  test('450 random queries give the rows the loops give, in the same order', async () => {
    const random = rng(20260331);
    const seen = { rows: 0, empty: 0, grain: 0, dimensions: 0, facts2: 0, rate: 0, filters: 0, limit: 0, nulls: 0 };
    const modes = new Set<string>();
    for (let i = 0; i < 450; i++) {
      const q = randomQuery(random);
      const label = `query ${i}: ${JSON.stringify(q)}`;
      assert.deepEqual(checkQuery(model, q), [], label);
      const result = await runQuery(engine, model, q, TODAY);
      const expected = expectedRows(q, TODAY);
      const names = [...(q.dimensions ?? []), ...(q.time?.grain ? ['period'] : []), ...q.measures];
      assert.deepEqual(result.columns.map((c) => c.name), names, label);
      assertSameRows(
        result.rows.map((row) => names.map((n) => row[n] as Value)),
        expected.map((row) => names.map((n) => row[n] as Value)),
        label,
      );
      for (const row of result.rows) assert.deepEqual(Object.keys(row), names, label);

      // The SQL: one statement unless a rate of return is asked for, lower case outside quoted values, no stray space.
      assert.equal(result.sql.length, q.measures.includes('irr') ? (q.measures.length > 1 ? 2 : 1) : 1, label);
      for (const sql of result.sql) {
        const bare = sql.replace(/'(?:[^']|'')*'/g, "''").replace(/^--.*$/gm, '');
        assert.ok(!/[A-Z]/.test(bare), `upper case in the SQL of ${label}:\n${sql}`);
        assert.ok(!/[ \t]$/m.test(sql) && !sql.includes('\t') && !/\n\n/.test(sql), `stray space in the SQL of ${label}:\n${sql}`);
        if ((q.dimensions ?? []).length > 0 || q.time?.grain) assert.match(sql, /\norder by [^\n]+(\nlimit \d+)?$/, label);
      }

      seen.rows += result.rows.length;
      if (result.rows.length === 0) seen.empty += 1;
      if (q.time?.grain) seen.grain += 1;
      if ((q.dimensions ?? []).length > 0) seen.dimensions += 1;
      if (new Set(q.measures.flatMap(factsOf)).size > 1) seen.facts2 += 1;
      if (q.measures.includes('irr')) seen.rate += 1;
      if (q.filters) seen.filters += 1;
      if (q.limit !== undefined) seen.limit += 1;
      if (result.rows.some((row) => Object.values(row).includes(null))) seen.nulls += 1;
      for (const need of q.measures.flatMap(needsOf)) modes.add(BASES[need].mode);
    }
    // The run has to have covered the ground, or passing means little.
    assert.ok(seen.rows > 5000, `only ${seen.rows} rows compared`);
    assert.ok(seen.grain > 150 && seen.dimensions > 200 && seen.facts2 > 60 && seen.rate > 25, JSON.stringify(seen));
    assert.ok(seen.filters > 120 && seen.limit > 70 && seen.nulls > 40 && seen.empty > 3, JSON.stringify(seen));
    assert.deepEqual([...modes].sort(), ['additive', 'cumulative', 'last']);
  });

  test('the loops themselves are right on a case small enough to check by eye', () => {
    // Guards the checker: revenue for one named day, added up by hand from the fetched rows.
    const day = '2025-03-03';
    let pence = 0;
    for (const row of data.orders) if (row.day === day && row.order_status !== 'returned') pence += row.revenue as number;
    assert.ok(pence > 0);
    assert.deepEqual(expectedRows({ measures: ['revenue'], time: { from: day, to: day } }, TODAY), [{ revenue: pence / 100 }]);
    assert.deepEqual(expectedRows({ measures: ['revenue'], time: { grain: 'day', from: day, to: day } }, TODAY), [{ period: day, revenue: pence / 100 }]);
  });
});

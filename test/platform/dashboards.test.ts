import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { BAR_LIMIT, chartFor, layoutDashboards, OVERVIEW, STACK_LIMIT, tileData, TOP_ROWS } from '../../platform/dashboards.ts';
import { openNodeEngine } from '../../platform/engine-node.ts';
import { checkQuery, runQuery } from '../../platform/semantic.ts';
import { rng } from '../../platform/text.ts';
import type { BusinessQuestion, Dashboard, Engine, Grain, MetricQuery, Person, Profile, Project, QueryFilter, Tile } from '../../platform/types.ts';
import { FIXTURE_TODAY, seedCore, semanticFixture } from './seed-core.ts';

const TODAY = FIXTURE_TODAY;

const PEOPLE: Person[] = [
  { id: 'owner', name: 'Mara Quell', role: 'Owner', cares: 'Whether the business is growing and where the money is made.' },
  { id: 'sales', name: 'Lev Marsh', role: 'Sales manager', cares: 'Which customers and regions are buying.' },
  { id: 'buyer', name: 'Tobin Ashe', role: 'Stock buyer', cares: 'What is on the shelves and what is running low.' },
  { id: 'finance', name: 'Ines Corrow', role: 'Finance lead', cares: 'Cash in and out, and what it earns.' },
  { id: 'ops', name: 'Hale Brandt', role: 'Operations', cares: 'Delivery times, which nobody records yet.' },
];

function question(id: string, askedBy: string, priority: 1 | 2 | 3, measures: string[], dimensions: string[] = [], grain?: Grain, status: 'answered' | 'open' = 'answered'): BusinessQuestion {
  const q: BusinessQuestion = { id, question: `Question ${id}`, askedBy, measures, priority, status };
  if (dimensions.length > 0) q.dimensions = dimensions;
  if (grain) q.grain = grain;
  return q;
}

const QUESTIONS: BusinessQuestion[] = [
  question('q01', 'owner', 1, ['revenue']),
  question('q02', 'owner', 1, ['revenue'], [], 'month'),
  question('q03', 'owner', 2, ['revenue'], ['region']),
  question('q04', 'owner', 2, ['margin_pct'], ['segment'], 'quarter'),
  question('q05', 'owner', 3, ['revenue'], ['customer']),
  question('q06', 'sales', 1, ['revenue'], ['segment'], 'month'),
  question('q07', 'sales', 2, ['orders', 'avg_order_value'], ['region']),
  question('q08', 'sales', 2, ['revenue'], ['region', 'category']),
  question('q09', 'buyer', 1, ['stock_on_hand']),
  question('q10', 'buyer', 1, ['stock_on_hand'], [], 'month'),
  question('q11', 'buyer', 2, ['stock_on_hand'], ['product']),
  question('q12', 'buyer', 3, ['units'], ['category']),
  question('q13', 'finance', 1, ['net_flow'], [], 'quarter'),
  question('q14', 'finance', 1, ['irr']),
  question('q15', 'finance', 2, ['irr'], ['account']),
  question('q16', 'finance', 2, ['revenue_to_date'], [], 'month'),
  question('q17', 'finance', 3, ['revenue'], ['customer'], undefined, 'open'),
  // Marked answered, but the model cannot split stock by region: it gets no tile.
  question('q18', 'sales', 3, ['stock_on_hand'], ['region']),
  // The owner asked the same thing twice.
  question('q19', 'owner', 3, ['revenue'], ['region']),
  question('q20', 'ops', 1, ['orders'], [], 'week', 'open'),
];

function projectWith(questions: BusinessQuestion[], people: Person[] = PEOPLE): Project {
  return {
    info: {
      name: 'test-wholesaler',
      title: 'Test wholesaler',
      company: { name: 'Quellmoor Trade Supply', kind: 'small hardware wholesaler', blurb: 'Made up for the tests.' },
      currency: 'USD',
      calendar: { start: '2025-01-01', today: TODAY, end: '2026-05-31' },
      seed: 7,
    },
    knowledge: { people, docs: [], glossary: [], questions },
    contracts: [],
    models: [],
    tests: [],
    testSql: {},
    semantic: semanticFixture(),
    alerts: [],
    digests: [],
    evals: [],
  };
}

let engine: Engine;
let profile: Profile;

before(async () => {
  engine = await openNodeEngine();
  await seedCore(engine);
  // The counts the layout rules look at, taken from the tables with queries of this file's own.
  const model = semanticFixture();
  profile = { dimensions: {}, time: {} };
  for (const d of model.dimensions) {
    const fact = model.facts.find((f) => f.name === d.table);
    const rows = (await engine.query(`select distinct cast(${d.column} as varchar) as v from ${fact ? fact.table : d.table} where ${d.column} is not null order by v`)).rows;
    profile.dimensions[d.name] = { distinct: rows.length, values: rows.map((r) => String(r.v)) };
  }
  for (const f of model.facts) {
    const row = (await engine.query(`select min(${f.time}) as first, max(${f.time}) as last from ${f.table}`)).rows[0];
    profile.time[f.name] = { min: String(row.first), max: String(row.last) };
  }
});

after(async () => {
  await engine.close();
});

// ------------------------------------------------------------------------------------------------ chartFor

describe('chartFor', () => {
  const model = semanticFixture();
  const chart = (q: MetricQuery) => chartFor(model, q, profile);

  test('the profile has the counts the cases below rely on', () => {
    assert.deepEqual(
      Object.fromEntries(Object.entries(profile.dimensions).map(([name, d]) => [name, d.distinct])),
      { customer: 60, segment: 3, region: 4, product: 24, category: 4, order_status: 3, account: 3 },
    );
    assert.deepEqual(profile.time.orders, { min: '2025-01-01', max: '2026-03-31' });
  });

  test('one measure, no split, no grain: a single figure', () => {
    assert.deepEqual(chart({ measures: ['revenue'] }), { kind: 'kpi', width: 3, why: 'One measure with no split and no time grain: a single figure.' });
    assert.equal(chart({ measures: ['irr'], time: { to: '2026-01-31' } }).kind, 'kpi');
    assert.deepEqual(chart({ measures: ['revenue', 'orders'] }), { kind: 'table', width: 6, why: '2 measures with no split and no time grain: a one-row table.' });
  });

  test('a grain and no split: a line, filled for a balance or a running total', () => {
    assert.deepEqual(chart({ measures: ['revenue'], time: { grain: 'month', from: '2025-03-01', to: '2026-03-31' } }), {
      kind: 'line',
      width: 6,
      why: 'One measure over 13 months with no split: a line.',
    });
    assert.deepEqual(chart({ measures: ['stock_on_hand'], time: { grain: 'month', from: '2025-03-01', to: '2026-03-31' } }), {
      kind: 'area',
      width: 6,
      why: 'Stock on hand is a balance, over 13 months with no split: a filled line.',
    });
    assert.deepEqual(chart({ measures: ['revenue_to_date'], time: { grain: 'quarter' } }), {
      kind: 'area',
      width: 6,
      why: 'Revenue to date is a running total, over 5 quarters with no split: a filled line.',
    });
    // The count of periods comes from the range, or from the data when the range is open. Long series get more room.
    assert.deepEqual(chart({ measures: ['revenue'], time: { grain: 'week' } }), { kind: 'line', width: 8, why: 'One measure over 66 weeks with no split: a line.' });
    assert.equal(chart({ measures: ['revenue'], time: { grain: 'year', from: '2026-01-01', to: '2026-03-31' } }).why, 'One measure over 1 year with no split: a line.');
    // A ratio of balances is not itself a balance.
    assert.equal(chart({ measures: ['margin_pct'], time: { grain: 'month' } }).kind, 'line');
  });

  test('several measures share a chart only when they have the same format', () => {
    assert.deepEqual(chart({ measures: ['revenue', 'cost', 'gross_margin'], time: { grain: 'month', from: '2025-10-01', to: '2026-03-31' } }), {
      kind: 'line',
      width: 6,
      why: '3 measures in the same format (currency) over 6 months: a line each on one chart.',
    });
    assert.deepEqual(chart({ measures: ['revenue', 'orders'], time: { grain: 'month', from: '2025-10-01', to: '2026-03-31' } }), {
      kind: 'table',
      width: 6,
      why: '2 measures in different formats (currency, integer) cannot share an axis: a table by month.',
    });
    const balances = semanticFixture();
    balances.measures.push({ name: 'lowest_stock', label: 'Lowest stock', format: 'integer', description: 'Only for tests.', type: 'min', fact: 'stock', expr: 'f.on_hand', time: 'last' });
    assert.deepEqual(chartFor(balances, { measures: ['stock_on_hand', 'lowest_stock'], time: { grain: 'quarter' } }, profile), {
      kind: 'area',
      width: 6,
      why: '2 balances or running totals in the same format (integer) over 5 quarters: filled lines on one chart.',
    });
  });

  test('a grain and one dimension of at most 6 values: stacked, or lines when the measure does not stack', () => {
    assert.deepEqual(chart({ measures: ['revenue'], dimensions: ['segment'], time: { grain: 'month', from: '2025-03-01', to: '2026-03-31' } }), {
      kind: 'stacked',
      width: 6,
      why: 'Segment has 3 values, within the 6 that can be told apart over time: stacked by segment.',
    });
    assert.deepEqual(chart({ measures: ['margin_pct'], dimensions: ['segment'], time: { grain: 'quarter' } }), {
      kind: 'line',
      width: 6,
      why: 'Segment has 3 values, within the 6 that can be told apart over time, but Margin % is a ratio, and ratios do not stack: a line for each segment.',
    });
    // A difference of sums still stacks; a distinct count does not.
    assert.equal(chart({ measures: ['gross_margin'], dimensions: ['region'], time: { grain: 'month' } }).kind, 'stacked');
    assert.deepEqual(chart({ measures: ['customers'], dimensions: ['region'], time: { grain: 'month', from: '2026-01-01', to: '2026-03-31' } }), {
      kind: 'line',
      width: 6,
      why: 'Region has 4 values, within the 6 that can be told apart over time, but Active customers does not add up across its parts, so it cannot be stacked: a line for each region.',
    });
    // A derived measure stacks when it only adds and takes away sums. One that divides does not.
    const derived = semanticFixture();
    derived.measures.push(
      { name: 'net_sales', label: 'Net sales', format: 'currency', description: 'Only for tests.', type: 'derived', expr: '{revenue} - {returned_revenue}' },
      { name: 'unit_margin', label: 'Margin per unit', format: 'currency', description: 'Only for tests.', type: 'derived', expr: '{gross_margin} / {units}' },
      { name: 'net_per_order', label: 'Net per order', format: 'currency', description: 'Only for tests.', type: 'derived', expr: '{net_sales} - {avg_order_value}' },
    );
    const series = (measure: string) => chartFor(derived, { measures: [measure], dimensions: ['region'], time: { grain: 'quarter' } }, profile);
    assert.equal(series('net_sales').kind, 'stacked');
    assert.equal(series('unit_margin').kind, 'line');
    assert.match(series('unit_margin').why, /Margin per unit does not add up across its parts, so it cannot be stacked/);
    assert.equal(series('net_per_order').kind, 'line');
    assert.deepEqual(chart({ measures: ['revenue'], dimensions: ['product'], time: { grain: 'month' } }), {
      kind: 'table',
      width: 6,
      why: 'Product has 24 values, more than the 6 that can be told apart over time: a table.',
    });
    assert.equal(chart({ measures: ['revenue', 'cost'], dimensions: ['segment'], time: { grain: 'month' } }).why, '2 measures split by segment over time is more than one chart can show: a table.');
  });

  test('filters change how many values a dimension can show', () => {
    const few: QueryFilter = { dimension: 'product', op: 'in', values: ['Claw hammer', 'Hand saw', 'Wood chisel', 'Claw hammer'] };
    assert.deepEqual(chart({ measures: ['revenue'], dimensions: ['product'], time: { grain: 'month' }, filters: [few] }), {
      kind: 'stacked',
      width: 6,
      why: 'Product has 3 values, within the 6 that can be told apart over time: stacked by product.',
    });
    const fewer: QueryFilter = { dimension: 'category', op: 'not in', values: ['Paint', 'Not a category'] };
    assert.equal(chart({ measures: ['revenue'], dimensions: ['category'], filters: [fewer] }).why, 'Category has 3 values, within the 12 a bar chart can hold: a bar for each.');
    // A filter on another dimension changes nothing.
    assert.equal(chart({ measures: ['revenue'], dimensions: ['category'], filters: [few] }).why, 'Category has 4 values, within the 12 a bar chart can hold: a bar for each.');
  });

  test('one dimension and no grain: bars up to 12 values, otherwise a table of the top 10', () => {
    assert.deepEqual(chart({ measures: ['revenue'], dimensions: ['region'] }), {
      kind: 'bar',
      width: 4,
      why: 'Region has 4 values, within the 12 a bar chart can hold: a bar for each.',
    });
    assert.deepEqual(chart({ measures: ['revenue'], dimensions: ['customer'] }), {
      kind: 'table',
      width: 6,
      why: 'Customer has 60 values, more than the 12 a bar chart can hold: a table of the top 10.',
    });
    assert.deepEqual(chart({ measures: ['revenue', 'cost'], dimensions: ['region'] }), {
      kind: 'bar',
      width: 6,
      why: 'Region has 4 values, within the 12 a bar chart can hold: a bar for each.',
    });
    assert.deepEqual(chart({ measures: ['orders', 'avg_order_value'], dimensions: ['region'] }), {
      kind: 'table',
      width: 6,
      why: '2 measures in different formats (integer, currency) cannot share an axis: a table by region.',
    });
    // A limit is a count too: the top five of sixty fit on a bar chart.
    assert.deepEqual(chart({ measures: ['revenue'], dimensions: ['customer'], limit: 5 }), {
      kind: 'bar',
      width: 4,
      why: '5 of the 60 customer values are asked for, within the 12 a bar chart can hold: a bar for each.',
    });
    assert.equal(chart({ measures: ['revenue'], dimensions: ['customer'], limit: 20 }).kind, 'table');
  });

  test('two dimensions and no grain: a heatmap when both have at most 12 values', () => {
    assert.deepEqual(chart({ measures: ['revenue'], dimensions: ['region', 'category'] }), {
      kind: 'heatmap',
      width: 6,
      why: 'Region has 4 values and Category has 4, both within 12: a heatmap of 16 cells.',
    });
    assert.deepEqual(chart({ measures: ['revenue'], dimensions: ['region', 'product'] }), {
      kind: 'table',
      width: 6,
      why: 'Product has 24 values, more than the 12 one side of a heatmap can hold: a table.',
    });
    assert.equal(chart({ measures: ['revenue', 'orders'], dimensions: ['region', 'category'] }).why, '2 measures split two ways is more than one chart can show: a table.');
  });

  test('anything else is a table, and a wide one gets the full row', () => {
    assert.deepEqual(chart({ measures: ['revenue'], dimensions: ['region', 'category', 'segment'] }), {
      kind: 'table',
      width: 6,
      why: '3 dimensions is more than one chart can show: a table.',
    });
    assert.deepEqual(chart({ measures: ['revenue', 'orders'], dimensions: ['region', 'category'], time: { grain: 'month' } }), {
      kind: 'table',
      width: 12,
      why: '2 dimensions and a time grain is more than one chart can show: a table.',
    });
    assert.equal(chart({ measures: ['nope'] }).kind, 'table');
    assert.equal(chart({ measures: ['revenue'], dimensions: ['nope'] }).why, 'The query names something the model does not have: a table.');
  });

  test('a dimension the profile has no count for is never guessed at', () => {
    const blank: Profile = { dimensions: {}, time: {} };
    assert.deepEqual(chartFor(model, { measures: ['revenue'], dimensions: ['region'] }, blank), {
      kind: 'table',
      width: 6,
      why: 'Region has no count in the data profile, so there is no telling how many bars it makes: a table.',
    });
    assert.equal(chartFor(model, { measures: ['revenue'], dimensions: ['region'], time: { grain: 'month' } }, blank).kind, 'table');
    assert.equal(chartFor(model, { measures: ['revenue'], dimensions: ['region', 'category'] }, blank).kind, 'table');
    assert.equal(chartFor(model, { measures: ['revenue'], time: { grain: 'month' } }, blank).why, 'One measure over time with no split: a line.');
  });

  test('the limits are the ones the sentences quote', () => {
    assert.deepEqual([STACK_LIMIT, BAR_LIMIT, TOP_ROWS], [6, 12, 10]);
  });
});

// ------------------------------------------------------------------------------------------------ layoutDashboards

describe('layoutDashboards', () => {
  let dashboards: Dashboard[];
  const find = (id: string) => dashboards.find((d) => d.id === id) as Dashboard;
  const brief = (d: Dashboard) => d.tiles.map((t) => `${t.kind} ${t.width} | ${t.title} | ${t.question ?? '-'}`);

  before(() => {
    dashboards = layoutDashboards(projectWith(QUESTIONS), profile, TODAY);
  });

  test('an overview, then one dashboard for each person with an answered question', () => {
    assert.deepEqual(
      dashboards.map((d) => [d.id, d.title, d.audience]),
      [
        ['overview', 'Overview', undefined],
        ['person-owner', 'Mara Quell (Owner)', 'owner'],
        ['person-sales', 'Lev Marsh (Sales manager)', 'sales'],
        ['person-buyer', 'Tobin Ashe (Stock buyer)', 'buyer'],
        ['person-finance', 'Ines Corrow (Finance lead)', 'finance'],
      ],
    );
  });

  test('a person\'s dashboard: a tile for each answered question, most important first, single figures leading', () => {
    assert.deepEqual(brief(find('person-owner')), [
      'kpi 3 | Revenue | q01',
      'line 6 | Revenue over time | q02',
      'bar 4 | Revenue by region | q03',
      'line 6 | Margin % by segment over time | q04',
      'table 6 | Revenue by customer, top 10 | q05',
    ]);
    assert.deepEqual(brief(find('person-sales')), [
      'stacked 6 | Revenue by segment over time | q06',
      'table 6 | Orders and average order value by region | q07',
      'heatmap 6 | Revenue by region and category | q08',
    ]);
    assert.deepEqual(brief(find('person-buyer')), [
      'kpi 3 | Stock on hand | q09',
      'area 6 | Stock on hand over time | q10',
      'table 6 | Stock on hand by product, top 10 | q11',
      'bar 4 | Units sold by category | q12',
    ]);
    assert.deepEqual(brief(find('person-finance')), [
      'kpi 3 | Return on cash (IRR) | q14',
      'line 6 | Net cash flow over time | q13',
      'bar 4 | Return on cash (IRR) by account | q15',
      'area 6 | Revenue to date over time | q16',
    ]);
  });

  test('the overview: the most-asked measures as figures, then the top series and breakdowns from everyone', () => {
    assert.deepEqual(brief(find('overview')), [
      // Revenue is in seven questions, stock on hand in four, the rate of return in two; net cash flow leads the rest on priority.
      'kpi 3 | Revenue | q01',
      'kpi 3 | Stock on hand | q09',
      'kpi 3 | Return on cash (IRR) | q14',
      'kpi 3 | Net cash flow | -',
      'line 6 | Revenue over time | q02',
      'stacked 6 | Revenue by segment over time | q06',
      'bar 4 | Revenue by region | q03',
      'table 6 | Orders and average order value by region | q07',
      'heatmap 6 | Revenue by region and category | q08',
      'table 6 | Stock on hand by product, top 10 | q11',
    ]);
    assert.deepEqual(OVERVIEW, { kpis: 4, series: 2, breakdowns: 4 });
  });

  test('time ranges are set from today', () => {
    const tile = (dashboard: string, q: string) => find(dashboard).tiles.find((t) => t.question === q) as Tile;
    // A sum as a single figure: this year so far, against the same days last year.
    assert.deepEqual(tile('person-owner', 'q01').query, { measures: ['revenue'], time: { from: '2026-01-01', to: '2026-03-31' } });
    assert.equal(tile('person-owner', 'q01').compare, 'previous_year');
    assert.equal(tile('person-owner', 'q01').why, 'One measure with no split and no time grain: a single figure. This year to 31 Mar 2026, against the same days a year before.');
    // A balance and a rate of return: as of today.
    assert.deepEqual(tile('person-buyer', 'q09').query, { measures: ['stock_on_hand'], time: { to: '2026-03-31' } });
    assert.equal(tile('person-buyer', 'q09').why, 'One measure with no split and no time grain: a single figure. As of 31 Mar 2026, against a year earlier.');
    assert.deepEqual(tile('person-finance', 'q14').query, { measures: ['irr'], time: { to: '2026-03-31' } });
    assert.match(tile('person-finance', 'q14').why, /Everything up to 31 Mar 2026, against a year earlier\.$/);
    // Months: the last twelve whole months and this one.
    assert.deepEqual(tile('person-owner', 'q02').query, { measures: ['revenue'], time: { grain: 'month', from: '2025-03-01', to: '2026-03-31' } });
    assert.equal(tile('person-owner', 'q02').why, 'One measure over 13 months with no split: a line. The last 12 whole months and the current one.');
    // Quarters: eight whole quarters back would be 2024, before the data starts, so the range starts where the data does.
    assert.deepEqual(tile('person-finance', 'q13').query, { measures: ['net_flow'], time: { grain: 'quarter', from: '2025-01-01', to: '2026-03-31' } });
    assert.equal(tile('person-finance', 'q13').why, 'One measure over 5 quarters with no split: a line. From Q1 2025, where the data starts, to 31 Mar 2026.');
    // Breakdowns follow the single figures: a sum covers this year, a balance is as of today, a rate takes everything.
    assert.deepEqual(tile('person-owner', 'q03').query, { measures: ['revenue'], dimensions: ['region'], time: { from: '2026-01-01', to: '2026-03-31' } });
    assert.match(tile('person-owner', 'q03').why, /a bar for each\. This year to 31 Mar 2026\.$/);
    assert.deepEqual(tile('person-buyer', 'q11').query, { measures: ['stock_on_hand'], dimensions: ['product'], time: { to: '2026-03-31' }, limit: 10 });
    assert.equal(tile('person-buyer', 'q11').why, 'Product has 24 values, more than the 12 a bar chart can hold: a table of the top 10. As of 31 Mar 2026.');
    assert.deepEqual(tile('person-finance', 'q15').query, { measures: ['irr'], dimensions: ['account'], time: { to: '2026-03-31' } });
    assert.deepEqual(tile('person-sales', 'q08').query, {
      measures: ['revenue'],
      dimensions: ['region', 'category'],
      time: { from: '2026-01-01', to: '2026-03-31' },
      orderBy: [
        { field: 'region', dir: 'asc' },
        { field: 'category', dir: 'asc' },
      ],
    });
    // Only single figures are compared with an earlier period.
    for (const d of dashboards) for (const t of d.tiles) assert.equal(t.compare, t.kind === 'kpi' ? 'previous_year' : undefined, t.id);
  });

  test('a dimension with an order of its own keeps it on a bar chart', () => {
    const project = projectWith([question('q1', 'owner', 1, ['revenue'], ['segment'])]);
    (project.semantic.dimensions.find((d) => d.name === 'segment') as { sortBy?: string }).sortBy = 'segment';
    const [, mine] = layoutDashboards(project, profile, TODAY);
    assert.deepEqual(mine.tiles[0].query.orderBy, [{ field: 'segment', dir: 'asc' }]);
    assert.equal(mine.tiles[0].kind, 'bar');
  });

  test('filters: the category dimensions of 2 to 12 values that every tile can be filtered by', () => {
    assert.deepEqual(find('person-owner').filters, ['segment', 'region', 'category', 'order_status']);
    assert.deepEqual(find('person-sales').filters, ['segment', 'region', 'category', 'order_status']);
    // Stock reaches products only, and product has 24 values.
    assert.deepEqual(find('person-buyer').filters, ['category']);
    // A dimension with one value is no use as a filter, and one the profile has not counted is not offered.
    const narrow: Profile = { ...profile, dimensions: { ...profile.dimensions, region: { distinct: 1, values: ['North'] } } };
    delete narrow.dimensions.segment;
    const owner = layoutDashboards(projectWith(QUESTIONS.filter((q) => q.id === 'q01')), narrow, TODAY)[1];
    assert.deepEqual(owner.filters, ['category', 'order_status']);
    // Cash flows and orders share no dimension.
    assert.deepEqual(find('person-finance').filters, []);
    assert.deepEqual(find('overview').filters, []);
  });

  test('ids are unique, and every tile\'s query passes checkQuery', () => {
    const model = semanticFixture();
    const ids = dashboards.flatMap((d) => d.tiles.map((t) => t.id));
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.length, 26);
    for (const d of dashboards) for (const t of d.tiles) assert.deepEqual(checkQuery(model, t.query), [], t.id);
    assert.deepEqual(find('person-owner').tiles.map((t) => t.id), ['owner.q01', 'owner.q02', 'owner.q03', 'owner.q04', 'owner.q05']);
    assert.deepEqual(find('overview').tiles.slice(0, 5).map((t) => t.id), ['overview.kpi.revenue', 'overview.kpi.stock_on_hand', 'overview.kpi.irr', 'overview.kpi.net_flow', 'overview.q02']);
  });

  test('the same input gives the same dashboards', () => {
    const again = layoutDashboards(projectWith(JSON.parse(JSON.stringify(QUESTIONS)) as BusinessQuestion[]), JSON.parse(JSON.stringify(profile)) as Profile, TODAY);
    assert.deepEqual(again, dashboards);
    assert.equal(JSON.stringify(again), JSON.stringify(dashboards));
  });

  test('no questions: an empty overview and nothing else', () => {
    assert.deepEqual(layoutDashboards(projectWith([]), profile, TODAY), [{ id: 'overview', title: 'Overview', filters: [], tiles: [] }]);
    assert.deepEqual(layoutDashboards(projectWith(QUESTIONS.map((q) => ({ ...q, status: 'open' as const }))), profile, TODAY).length, 1);
    assert.throws(() => layoutDashboards(projectWith(QUESTIONS), profile, 'yesterday'), /Today must be a day/);
  });

  test('another day moves every range with it', () => {
    const earlier = layoutDashboards(projectWith(QUESTIONS), profile, '2025-11-15');
    const owner = earlier.find((d) => d.id === 'person-owner') as Dashboard;
    assert.deepEqual(owner.tiles[0].query.time, { from: '2025-01-01', to: '2025-11-15' });
    // Twelve months back from November 2025 is before the data starts.
    assert.deepEqual(owner.tiles[1].query.time, { grain: 'month', from: '2025-01-01', to: '2025-11-15' });
    assert.match(owner.tiles[1].why, /^One measure over 11 months with no split: a line\. From Jan 2025, where the data starts, to 15 Nov 2025\.$/);
  });
});

// ------------------------------------------------------------------------------------------------ tileData

describe('tileData', () => {
  let project: Project;
  let dashboards: Dashboard[];
  const tile = (dashboard: string, id: string) => (dashboards.find((d) => d.id === dashboard) as Dashboard).tiles.find((t) => t.id === id) as Tile;
  const one = async (sql: string) => Object.values((await engine.query(sql)).rows[0])[0] as number | null;

  before(() => {
    project = projectWith(QUESTIONS);
    dashboards = layoutDashboards(project, profile, TODAY);
  });

  test('every tile on every dashboard runs', async () => {
    let tiles = 0;
    for (const d of dashboards) {
      for (const t of d.tiles) {
        const data = await tileData(engine, project, t, TODAY);
        assert.equal(data.tile, t);
        assert.ok(data.result.rows.length > 0, t.id);
        if (t.kind === 'kpi') {
          assert.equal(data.result.rows.length, 1, t.id);
          assert.equal((data.series as unknown[]).length, 12, t.id);
          assert.ok('previous' in data, t.id);
        } else {
          assert.equal(data.series, undefined, t.id);
          assert.equal(data.previous, undefined, t.id);
        }
        if (t.title.endsWith(`top ${TOP_ROWS}`)) assert.equal(data.result.rows.length, TOP_ROWS, t.id);
        tiles += 1;
      }
    }
    assert.equal(tiles, 26);
  });

  test('a sum as a single figure: this year, the same days last year, and twelve months behind it', async () => {
    const data = await tileData(engine, project, tile('person-owner', 'owner.q01'), TODAY);
    const kept = "status <> 'returned'";
    assert.equal(data.result.rows[0].revenue, await one(`select sum(revenue) from core.fact_order_line where ${kept} and order_date between date '2026-01-01' and date '2026-03-31'`));
    assert.equal(data.previous, await one(`select sum(revenue) from core.fact_order_line where ${kept} and order_date between date '2025-01-01' and date '2025-03-31'`));
    const months = await engine.query(
      `select cast(date_trunc('month', order_date) as date) as period, sum(revenue) as value from core.fact_order_line
       where ${kept} and order_date >= date '2025-04-01' group by period order by period`,
    );
    assert.deepEqual(data.series, months.rows);
    assert.equal((data.series as { period: string }[])[11].period, '2026-03-01');
  });

  test('a balance as a single figure: today, a year earlier, and twelve month ends', async () => {
    const data = await tileData(engine, project, tile('person-buyer', 'buyer.q09'), TODAY);
    assert.equal(data.result.rows[0].stock_on_hand, await one(`select sum(on_hand) from mart.fact_stock_daily where snapshot_date = date '2026-03-31'`));
    assert.equal(data.previous, await one(`select sum(on_hand) from mart.fact_stock_daily where snapshot_date = date '2025-03-31'`));
    const ends = await engine.query(
      `select cast(date_trunc('month', snapshot_date) as date) as period, sum(on_hand) as value from mart.fact_stock_daily
       where snapshot_date >= date '2025-04-01' and snapshot_date = last_day(snapshot_date) group by period order by period`,
    );
    assert.deepEqual(data.series, ends.rows);
  });

  test('a rate of return as a single figure: the rate as it stood at each month end', async () => {
    const data = await tileData(engine, project, tile('person-finance', 'finance.q14'), TODAY);
    const model = project.semantic;
    const series = data.series as { period: string; value: number | null }[];
    assert.equal(series.length, 12);
    assert.deepEqual(series.map((p) => p.period).slice(0, 3), ['2025-04-01', '2025-05-01', '2025-06-01']);
    assert.equal(series[11].value, data.result.rows[0].irr);
    assert.equal(series[5].value, (await runQuery(engine, model, { measures: ['irr'], time: { to: '2025-09-30' } }, TODAY)).rows[0].irr);
    // No money had come back by the spring of 2025, so there was no rate then.
    assert.equal(series[0].value, null);
    assert.equal(data.previous, null);
    assert.ok(typeof series[11].value === 'number');
  });

  test('dashboard filters are added to a tile, and to its comparison and sparkline', async () => {
    const retail: QueryFilter = { dimension: 'segment', op: 'in', values: ['Retail'] };
    const model = project.semantic;
    const bars = tile('person-owner', 'owner.q03');
    const filtered = await tileData(engine, project, bars, TODAY, [retail]);
    assert.deepEqual(filtered.result.query.filters, [retail]);
    assert.deepEqual(filtered.result.rows, (await runQuery(engine, model, { ...bars.query, filters: [retail] }, TODAY)).rows);
    assert.notDeepEqual(filtered.result.rows, (await tileData(engine, project, bars, TODAY)).result.rows);

    const figure = await tileData(engine, project, tile('person-owner', 'owner.q01'), TODAY, [retail]);
    const where = "o.status <> 'returned' and c.segment = 'Retail'";
    const from = 'core.fact_order_line o join core.dim_customer c on c.customer_key = o.customer_key';
    assert.equal(figure.result.rows[0].revenue, await one(`select sum(o.revenue) from ${from} where ${where} and o.order_date between date '2026-01-01' and date '2026-03-31'`));
    assert.equal(figure.previous, await one(`select sum(o.revenue) from ${from} where ${where} and o.order_date between date '2025-01-01' and date '2025-03-31'`));
    assert.equal((figure.series as { value: number }[])[11].value, await one(`select sum(o.revenue) from ${from} where ${where} and o.order_date between date '2026-03-01' and date '2026-03-31'`));
  });

  test('a filter the tile cannot reach is left off that tile', async () => {
    const account: QueryFilter = { dimension: 'account', op: 'in', values: ['Reserve'] };
    const region: QueryFilter = { dimension: 'region', op: 'in', values: ['North'] };
    const unknown: QueryFilter = { dimension: 'colour', op: 'in', values: ['red'] };
    const bars = tile('person-owner', 'owner.q03');
    const plain = await tileData(engine, project, bars, TODAY);
    const withUnreachable = await tileData(engine, project, bars, TODAY, [account, unknown]);
    assert.deepEqual(withUnreachable.result.rows, plain.result.rows);
    assert.equal(withUnreachable.result.query, bars.query);
    // The reachable one of two is kept.
    const mixed = await tileData(engine, project, bars, TODAY, [account, region]);
    assert.deepEqual(mixed.result.query.filters, [region]);
    assert.deepEqual(mixed.result.rows.map((r) => r.region), ['North']);
    // The cash tile takes the account filter and drops the region one.
    const cash = await tileData(engine, project, tile('person-finance', 'finance.q15'), TODAY, [account, region]);
    assert.deepEqual(cash.result.rows.map((r) => r.account), ['Reserve']);
  });

  test('a filter is added to the ones a tile already has', async () => {
    const base = tile('person-owner', 'owner.q03');
    const narrowed: Tile = { ...base, query: { ...base.query, filters: [{ dimension: 'category', op: 'in', values: ['Paint'] }] } };
    const data = await tileData(engine, project, narrowed, TODAY, [{ dimension: 'region', op: 'not in', values: ['North'] }]);
    assert.deepEqual(data.result.query.filters, [
      { dimension: 'category', op: 'in', values: ['Paint'] },
      { dimension: 'region', op: 'not in', values: ['North'] },
    ]);
    assert.deepEqual(data.result.rows.map((r) => r.region).sort(), ['East', 'South', 'West']);
  });

  test('comparing with the period before: the same number of days, ending the day before', async () => {
    const kept = "status <> 'returned'";
    const march: Tile = { id: 't', kind: 'kpi', title: 'Revenue', query: { measures: ['revenue'], time: { from: '2026-03-01', to: '2026-03-31' } }, compare: 'previous_period', width: 3, why: 'A test.' };
    const data = await tileData(engine, project, march, TODAY);
    // 31 days of March against the 31 days before them: 29 January to 28 February.
    assert.equal(data.previous, await one(`select sum(revenue) from core.fact_order_line where ${kept} and order_date between date '2026-01-29' and date '2026-02-28'`));
    const stock: Tile = { ...march, query: { measures: ['stock_on_hand'] } };
    assert.equal((await tileData(engine, project, stock, TODAY)).previous, await one(`select sum(on_hand) from mart.fact_stock_daily where snapshot_date = date '2026-02-28'`));
    // With nothing to compare with, there is a sparkline and no earlier figure.
    const bare: Tile = { ...march, compare: undefined };
    const alone = await tileData(engine, project, bare, TODAY);
    assert.equal('previous' in alone, false);
    assert.equal((alone.series as unknown[]).length, 12);
  });
});

// ------------------------------------------------------------------------------------------------ the headline property test

describe('a measure that lists its smallest first', () => {
  // Stock on hand, read as "what is running low": the buyer wants the least stocked first.
  const lowStock = (): Project => {
    const project = projectWith([
      question('s1', 'buyer', 1, ['stock_on_hand'], ['product']),
      question('s2', 'buyer', 1, ['stock_on_hand'], ['category']),
      question('s3', 'buyer', 2, ['units'], ['product']),
    ]);
    for (const m of project.semantic.measures) if (m.name === 'stock_on_hand') m.sort = 'asc';
    return project;
  };

  test('a long list keeps its lowest 10 and says so; bars run lowest first and say so', async () => {
    const project = lowStock();
    const board = layoutDashboards(project, profile, TODAY).find((d) => d.id === 'person-buyer') as Dashboard;
    const [long, bars, other] = ['s1', 's2', 's3'].map((id) => board.tiles.find((t) => t.question === id) as Tile);

    assert.equal(long.title, 'Stock on hand by product, lowest 10');
    assert.equal(long.why, 'Product has 24 values, more than the 12 a bar chart can hold: a table of the lowest 10. As of 31 Mar 2026.');
    assert.deepEqual(long.query, { measures: ['stock_on_hand'], dimensions: ['product'], time: { to: '2026-03-31' }, limit: 10 });
    const lowest = await engine.query(`
      select p.product_name as product, sum(s.on_hand) as stock_on_hand
      from mart.fact_stock_daily s join core.dim_product p on p.product_key = s.product_key
      where s.snapshot_date = date '2026-03-31'
      group by p.product_name order by stock_on_hand asc nulls last, product limit 10`);
    assert.deepEqual((await tileData(engine, project, long, TODAY)).result.rows, lowest.rows);

    assert.equal(bars.kind, 'bar');
    assert.equal(bars.why, 'Category has 4 values, within the 12 a bar chart can hold: a bar for each, lowest first. As of 31 Mar 2026.');
    const shown = (await tileData(engine, project, bars, TODAY)).result.rows.map((r) => r.stock_on_hand as number);
    assert.deepEqual(shown, [...shown].sort((a, b) => a - b));
    assert.ok(shown[0] < shown[shown.length - 1]);

    // A measure with no order of its own is still listed largest first, and still says "top".
    assert.equal(other.title, 'Units sold by product, top 10');
    assert.match(other.why, /a table of the top 10\./);
  });

  test('chartFor names the end of the list a table keeps', () => {
    const q: MetricQuery = { measures: ['stock_on_hand'], dimensions: ['product'] };
    assert.equal(chartFor(lowStock().semantic, q, profile).why, 'Product has 24 values, more than the 12 a bar chart can hold: a table of the lowest 10.');
    assert.equal(chartFor(semanticFixture(), q, profile).why, 'Product has 24 values, more than the 12 a bar chart can hold: a table of the top 10.');
  });
});

describe('property: any set of questions lays out by the rules', () => {
  const model = semanticFixture();
  const measures = model.measures.map((m) => m.name);
  const dimensions = model.dimensions.map((d) => d.name);
  const grains: Grain[] = ['day', 'week', 'month', 'quarter', 'year'];

  function randomQuestions(random: () => number): BusinessQuestion[] {
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
    const count = Math.floor(random() * 22);
    const questions: BusinessQuestion[] = [];
    for (let i = 0; i < count; i++) {
      const ms = [pick(measures)];
      if (random() < 0.25) ms.push(pick(measures));
      const ds: string[] = [];
      const split = random();
      if (split > 0.4) ds.push(pick(dimensions));
      if (split > 0.85) ds.push(pick(dimensions));
      const grain = random() < 0.4 ? pick(grains) : undefined;
      const priority = (1 + Math.floor(random() * 3)) as 1 | 2 | 3;
      // Unreachable splits and rates of return over time are left in on purpose: they must simply get no tile.
      questions.push(question(`r${String(i).padStart(2, '0')}`, pick(PEOPLE).id, priority, ms, ds, grain, random() < 0.85 ? 'answered' : 'open'));
    }
    return questions;
  }

  const askable = (q: BusinessQuestion): boolean =>
    q.status === 'answered' && checkQuery(model, { measures: q.measures, dimensions: q.dimensions, time: q.grain ? { grain: q.grain } : undefined }).length === 0;
  const core = (q: MetricQuery) => JSON.stringify([q.measures, q.dimensions ?? [], q.time?.grain ?? null]);
  const whole = (q: MetricQuery) => JSON.stringify(q);

  test('300 random sets of questions', async () => {
    const random = rng(8086);
    let tiles = 0;
    let ran = 0;
    const kinds = new Set<string>();
    for (let round = 0; round < 300; round++) {
      const questions = randomQuestions(random);
      const project = projectWith(questions);
      const label = `round ${round}`;
      const dashboards = layoutDashboards(project, profile, TODAY);
      assert.deepEqual(layoutDashboards(projectWith(JSON.parse(JSON.stringify(questions)) as BusinessQuestion[]), profile, TODAY), dashboards, label);

      // Who gets a dashboard: exactly the people with a question the model can answer, in the order they are listed.
      const expectedPeople = PEOPLE.filter((p) => questions.some((q) => q.askedBy === p.id && askable(q))).map((p) => p.id);
      assert.equal(dashboards[0].id, 'overview', label);
      assert.equal(dashboards[0].audience, undefined, label);
      assert.deepEqual(dashboards.slice(1).map((d) => d.audience), expectedPeople, label);

      const ids = dashboards.flatMap((d) => d.tiles.map((t) => t.id));
      assert.equal(new Set(ids).size, ids.length, label);

      for (const d of dashboards) {
        const where = `${label}, ${d.id}`;
        assert.equal(new Set(d.tiles.map((t) => whole(t.query))).size, d.tiles.length, `${where}: a query is repeated`);
        for (const t of d.tiles) {
          tiles += 1;
          kinds.add(t.kind);
          assert.deepEqual(checkQuery(model, t.query), [], `${where}, ${t.id}`);
          assert.ok([3, 4, 6, 8, 12].includes(t.width), where);
          assert.ok(t.title.length > 0 && t.why.length > 0, where);
          // The kind is the one chartFor gives the query before the top-10 limit goes on.
          const chart = chartFor(model, { ...t.query, limit: undefined }, profile);
          assert.equal(t.kind, chart.kind, `${where}, ${t.id}`);
          assert.equal(t.width, chart.width, `${where}, ${t.id}`);
          assert.ok(t.why.startsWith(chart.why), `${where}, ${t.id}: ${t.why}`);
          // A table by one dimension of more than 12 values keeps the top 10, and says so.
          const long = chart.kind === 'table' && (t.query.dimensions ?? []).length === 1 && !t.query.time?.grain && profile.dimensions[(t.query.dimensions as string[])[0]].distinct > BAR_LIMIT;
          assert.equal(t.query.limit, long ? TOP_ROWS : undefined, `${where}, ${t.id}`);
          assert.equal(/top 10/.test(t.why), long, `${where}, ${t.id}: ${t.why}`);
          assert.equal(t.title.endsWith(', top 10'), long, `${where}, ${t.id}: ${t.title}`);
          // Every range ends today. A series never starts before the data, and a rate of return has no start.
          assert.equal(t.query.time?.to, TODAY, where);
          if (t.query.time?.grain) assert.ok((t.query.time.from as string) >= '2024-12-30', `${where}, ${t.id}: ${String(t.query.time.from)}`);
          if (t.query.measures.includes('irr')) assert.equal(t.query.time?.from, undefined, where);
          assert.equal(t.compare, t.kind === 'kpi' ? 'previous_year' : undefined, where);
          if (t.question !== undefined) {
            const source = questions.find((q) => q.id === t.question) as BusinessQuestion;
            assert.ok(askable(source), `${where}, ${t.id} answers a question that cannot be asked`);
            if (!t.id.startsWith('overview.kpi.')) {
              assert.equal(core(t.query), JSON.stringify([[...new Set(source.measures)], [...new Set(source.dimensions ?? [])], source.grain ?? null]), where);
            }
          }
        }

        // Filters: exactly the category dimensions of 2 to 12 values that every tile's query still passes with.
        const expectedFilters = d.tiles.length === 0 ? [] : model.dimensions
          .filter((dim) => dim.kind === 'category' && profile.dimensions[dim.name].distinct >= 2 && profile.dimensions[dim.name].distinct <= 12)
          .filter((dim) => d.tiles.every((t) => checkQuery(model, { ...t.query, filters: [{ dimension: dim.name, op: 'in', values: ['x'] }] }).length === 0))
          .map((dim) => dim.name);
        assert.deepEqual(d.filters, expectedFilters, where);
      }

      // A person's dashboard: one tile per distinct askable question of theirs, figures first, each part in priority order.
      for (const d of dashboards.slice(1)) {
        const where = `${label}, ${d.id}`;
        const mine = questions.filter((q) => q.askedBy === d.audience && askable(q));
        const distinct = new Set(mine.map((q) => JSON.stringify([[...new Set(q.measures)], [...new Set(q.dimensions ?? [])], q.grain ?? null])));
        assert.equal(d.tiles.length, distinct.size, where);
        const firstOther = d.tiles.findIndex((t) => t.kind !== 'kpi');
        if (firstOther >= 0) assert.ok(d.tiles.slice(firstOther).every((t) => t.kind !== 'kpi'), `${where}: a single figure comes after a chart`);
        for (const part of [d.tiles.filter((t) => t.kind === 'kpi'), d.tiles.filter((t) => t.kind !== 'kpi')]) {
          const order = part.map((t) => {
            const index = questions.findIndex((q) => q.id === t.question);
            return questions[index].priority * 1000 + index;
          });
          assert.deepEqual(order, [...order].sort((a, b) => a - b), where);
        }
        for (const t of d.tiles) assert.equal((questions.find((q) => q.id === t.question) as BusinessQuestion).askedBy, d.audience, where);
      }

      // The overview: at most 4 figures, 2 series and 4 breakdowns, and the figures are the most-asked measures.
      const overview = dashboards[0].tiles;
      const figures = overview.filter((t) => t.kind === 'kpi');
      const series = overview.filter((t) => t.kind !== 'kpi' && t.query.time?.grain);
      const breakdowns = overview.filter((t) => t.kind !== 'kpi' && !t.query.time?.grain);
      assert.ok(figures.length <= OVERVIEW.kpis && series.length <= OVERVIEW.series && breakdowns.length <= OVERVIEW.breakdowns, label);
      assert.deepEqual(overview, [...figures, ...series, ...breakdowns], label);
      const answered = questions.filter((q) => q.status === 'answered');
      const tally = new Map<string, { count: number; priority: number }>();
      for (const q of answered) {
        for (const m of new Set(q.measures)) {
          const entry = tally.get(m) ?? { count: 0, priority: 3 };
          tally.set(m, { count: entry.count + 1, priority: Math.min(entry.priority, q.priority) });
        }
      }
      const ranked = [...tally.keys()].sort((a, b) => {
        const x = tally.get(a) as { count: number; priority: number };
        const y = tally.get(b) as { count: number; priority: number };
        return y.count - x.count || x.priority - y.priority || (a < b ? -1 : 1);
      });
      assert.deepEqual(figures.map((t) => t.query.measures[0]), ranked.slice(0, OVERVIEW.kpis), label);
      assert.equal(series.length, Math.min(OVERVIEW.series, new Set(answered.filter((q) => q.grain && askable(q)).map((q) => JSON.stringify([[...new Set(q.measures)], [...new Set(q.dimensions ?? [])], q.grain]))).size), label);
      const breakdownPool = new Set(answered.filter((q) => !q.grain && (q.dimensions ?? []).length > 0 && askable(q)).map((q) => JSON.stringify([[...new Set(q.measures)], [...new Set(q.dimensions ?? [])]])));
      assert.equal(breakdowns.length, Math.min(OVERVIEW.breakdowns, breakdownPool.size), label);

      // Every tenth round, every tile is run for real.
      if (round % 10 === 0) {
        for (const d of dashboards) {
          for (const t of d.tiles) {
            const data = await tileData(engine, project, t, TODAY, d.filters.length > 0 ? [{ dimension: d.filters[0], op: 'not in', values: ['Nothing'] }] : undefined);
            assert.ok(Array.isArray(data.result.rows), t.id);
            if (t.kind === 'kpi') assert.equal((data.series as unknown[]).length, 12, t.id);
            ran += 1;
          }
        }
      }
    }
    assert.ok(tiles > 3000, `only ${tiles} tiles laid out`);
    assert.ok(ran > 300, `only ${ran} tiles run`);
    assert.deepEqual([...kinds].sort(), ['area', 'bar', 'heatmap', 'kpi', 'line', 'stacked', 'table']);
  });
});

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { ask, lineageText, queryFor, runEvals, suggestions } from '../../platform/agent.ts';
import type { AgentContext } from '../../platform/agent.ts';
import { profileData } from '../../platform/catalog.ts';
import { findDrivers } from '../../platform/drivers.ts';
import { formatPeriod, formatValue } from '../../platform/format.ts';
import { knowledgeIndex } from '../../platform/knowledge.ts';
import { keywordPlanner } from '../../platform/planner.ts';
import { checkQuery, reachable, runQuery } from '../../platform/semantic.ts';
import { rng } from '../../platform/text.ts';
import type { AgentTurn, Engine, EvalCase, Grain, Intent, Lineage, MeasureDef, Planner, Profile, Project, Result, Row } from '../../platform/types.ts';
import { startedFixture } from './fixture.ts';

let engine: Engine;
let project: Project;
let profile: Profile;
let today: string;
let ctx: AgentContext;

before(async () => {
  const started = await startedFixture();
  engine = started.engine;
  project = started.project;
  profile = await profileData(engine, project.semantic);
  today = project.info.calendar.today;
  ctx = { engine, project, profile, today, planner: keywordPlanner, search: knowledgeIndex(project.knowledge) };
});

after(async () => {
  await engine.close();
});

type Turn = AgentTurn & { intent: Intent };

const tools = (turn: Turn): string[] => turn.steps.map((step) => step.tool);

/** Every figure in a text: "$263.9K", "27.6%", "1,947", "2025". The sign and any unit word are left off. */
function figures(text: string): string[] {
  return text.match(/[$£€]?\d+(?:,\d{3})*(?:\.\d+)?[KMBT%x]?/g) ?? [];
}

/** The labels a day can be written with. */
function dayLabels(day: string | undefined): string[] {
  if (day === undefined) return [];
  return (['day', 'week', 'month', 'quarter', 'year'] as Grain[]).map((grain) => formatPeriod(day, grain));
}

/** The figures a result's text may hold: its cells as they are written, and what can be worked out from them. */
function allowedForResult(turn: Turn): Set<string> {
  const result = turn.answer.result;
  assert.ok(result !== undefined);
  const currency = project.info.currency;
  const grain = result.query.time?.grain;
  const allowed: string[] = [];
  for (const row of result.rows) {
    for (const column of result.columns) {
      if (column.role === 'time') allowed.push(formatPeriod(String(row[column.name]), grain as Grain));
      else allowed.push(formatValue(row[column.name], column.format, currency));
    }
  }
  allowed.push(formatValue(result.rows.length, 'integer', currency));
  // The top row's share of the total, and the change from the first period to the last.
  const first = result.columns.find((c) => c.role === 'measure');
  assert.ok(first !== undefined);
  const values = result.rows.map((row) => row[first.name]).filter((v): v is number => typeof v === 'number');
  const total = values.reduce((sum, v) => sum + v, 0);
  if (values.length > 0 && total !== 0) allowed.push(formatValue(values[0] / total, 'percent', currency));
  if (values.length > 1 && values[0] !== 0) allowed.push(formatValue(Math.abs(values[values.length - 1] - values[0]) / values[0], 'percent', currency));
  // The days the question and the data run between.
  const spans = Object.values(profile.time);
  for (const day of [turn.intent.time?.from, turn.intent.time?.to, today, ...spans.map((s) => s.min), ...spans.map((s) => s.max)]) allowed.push(...dayLabels(day));
  return new Set(allowed.flatMap(figures));
}

function assertOnlyKnownFigures(text: string, allowed: Set<string>, what: string): void {
  for (const figure of figures(text)) assert.ok(allowed.has(figure), `${what}: "${figure}" is in the text but not in the result. Text: ${text}`);
}

/** An engine that answers from a list, one result for each query in turn. */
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

const fixed = (intent: Intent): Planner => ({ plan: () => intent });

// ------------------------------------------------------------------------------------------------ steps

describe('the steps of an answer', () => {
  test('a result searches the notes, reads the question, builds the query and runs it', async () => {
    const turn = await ask(ctx, 'Revenue by region in Q4 2025');
    assert.deepEqual(tools(turn), ['search_knowledge', 'search_model', 'build_query', 'run_query']);
    assert.equal(turn.question, 'Revenue by region in Q4 2025');
    assert.deepEqual(turn.steps[0].input, { text: 'Revenue by region in Q4 2025', limit: 3 });
    assert.match(turn.steps[1].summary, /^Revenue by region/);
    assert.deepEqual(turn.steps[2].input, { query: turn.answer.query });
    const run = turn.steps[3];
    assert.equal(run.rows, 4);
    assert.deepEqual(run.sql, turn.answer.result?.sql);
    assert.match(run.sql?.[0] ?? '', /core\.fact_order_line/);
    for (const step of turn.steps) {
      assert.ok(step.summary.length > 0, step.tool);
      assert.equal(step.ms, 0);
    }
  });

  test('values named in the question are looked up in the data', async () => {
    const turn = await ask(ctx, 'Revenue for Trade customers in the North region in Q4 2025');
    assert.deepEqual(tools(turn), ['search_knowledge', 'search_model', 'match_values', 'build_query', 'run_query']);
    const matched = turn.steps[2];
    assert.deepEqual([...(matched.input.values as string[])].sort(), ['North', 'Trade']);
    assert.match(matched.summary, /Trade is a segment/);
    assert.match(matched.summary, /North is a region/);
  });

  test('each step is timed with the timer it is given', async () => {
    let now = 0;
    const turn = await ask({ ...ctx, timer: () => (now += 5) }, 'Why did revenue fall last month?');
    assert.deepEqual(tools(turn), ['search_knowledge', 'search_model', 'compare_periods', 'find_drivers']);
    for (const step of turn.steps) assert.equal(step.ms, 5, step.tool);
  });

  test('a mended typo is said in the reading', async () => {
    const turn = await ask(ctx, 'revnue by regoin');
    assert.match(turn.steps[1].summary, /Read "revnue" as "revenue" and "regoin" as "region"/);
    assert.deepEqual(turn.answer.query, { measures: ['revenue'], dimensions: ['region'] });
  });

  test('the knowledge search gives the sources', async () => {
    const turn = await ask(ctx, 'Revenue by region in Q4 2025');
    assert.deepEqual(turn.answer.sources, ctx.search.search('Revenue by region in Q4 2025', 3));
    assert.equal(turn.answer.sources.length, 3);
    assert.match(turn.steps[0].summary, /^Found "/);
  });

  test('a definition cites its glossary entry first', async () => {
    for (const [question, ref] of [['What does revenue mean?', 'term:revenue'], ['What is lead time?', 'term:lead-time'], ['Define active customer', 'term:active-customer']]) {
      const turn = await ask(ctx, question);
      assert.equal(turn.answer.sources[0].ref, ref, question);
      assert.ok(turn.answer.sources.length <= 3);
      assert.equal(new Set(turn.answer.sources.map((hit) => hit.ref)).size, turn.answer.sources.length);
    }
  });

  test('the planner in the context is the one that reads the question', async () => {
    const intent: Intent = { kind: 'result', measures: ['units'], dimensions: ['category'], filters: [], unmatched: [] };
    const turn = await ask({ ...ctx, planner: fixed(intent) }, 'anything at all');
    assert.equal(turn.answer.kind, 'result');
    assert.deepEqual(turn.intent, intent);
    assert.deepEqual(turn.answer.query, { measures: ['units'], dimensions: ['category'] });
    assert.equal(turn.answer.result?.rows.length, 4);
  });

  test('the same question gives the same turn', async () => {
    for (const question of ['Revenue by region in Q4 2025', 'Why did revenue fall last month?', 'What is the weather like?']) {
      assert.deepEqual(await ask(ctx, question), await ask(ctx, question), question);
    }
  });
});

// ------------------------------------------------------------------------------------------------ results

describe('a result', () => {
  test('a single number', async () => {
    const turn = await ask(ctx, 'What was revenue last quarter?');
    const value = turn.answer.result?.rows[0].revenue as number;
    assert.equal(turn.answer.text, `Revenue last quarter was ${formatValue(value, 'currency', 'USD')}.`);
    assert.equal(turn.answer.tile?.kind, 'kpi');
    assert.deepEqual(turn.answer.tile?.query, turn.answer.query);
    assert.deepEqual(turn.answer.query, queryFor(turn.intent));
  });

  test('with no time range it says what was used', async () => {
    const turn = await ask(ctx, 'Total revenue');
    assert.match(turn.answer.text, /^Revenue over everything on record \(1 Jan 2025 to 31 Mar 2026\) is \$[\d.]+M\.$/);
    const balance = await ask(ctx, 'Stock on hand');
    assert.match(balance.answer.text, /^Stock on hand as of 31 Mar 2026 is [\d,]+\.$/);
    const earlier = await ask(ctx, 'Stock on hand at the end of 2025');
    assert.match(earlier.answer.text, /^Stock on hand as of 31 Dec 2025 was [\d,]+\.$/);
  });

  test('a ranking names the leader, its share and the next two', async () => {
    const turn = await ask(ctx, 'Revenue by region in Q4 2025');
    const rows = turn.answer.result?.rows ?? [];
    const money = (row: Row): string => formatValue(row.revenue, 'currency', 'USD');
    const total = rows.reduce((sum, row) => sum + (row.revenue as number), 0);
    const share = formatValue((rows[0].revenue as number) / total, 'percent', 'USD');
    assert.equal(
      turn.answer.text,
      `${rows[0].region} led on revenue last quarter with ${money(rows[0])}, ${share} of the total, ahead of ${rows[1].region} (${money(rows[1])}) and ${rows[2].region} (${money(rows[2])}). ` +
        `${rows[3].region} was lowest with ${money(rows[3])}.`,
    );
    assert.equal(turn.answer.tile?.kind, 'bar');
    assert.equal(turn.answer.tile?.title, 'Revenue by region, last quarter');
  });

  test('a share of the total is only given when the parts add up and all of them are there', async () => {
    const ratio = await ask(ctx, 'Margin % by category');
    assert.doesNotMatch(ratio.answer.text, /of the total/);
    const top = await ask(ctx, 'Top 5 customers by revenue');
    assert.doesNotMatch(top.answer.text, /of the total/);
    assert.equal(top.answer.result?.rows.length, 5);
    const distinct = await ask(ctx, 'Orders by region');
    assert.doesNotMatch(distinct.answer.text, /of the total/);
    const whole = await ask(ctx, 'Units sold by category');
    assert.match(whole.answer.text, /of the total/);
  });

  test('a ranking from the bottom, and the one best', async () => {
    const bottom = await ask(ctx, 'Lowest 3 products by units sold');
    assert.match(bottom.answer.text, /^Units sold over everything on record \(.+\): .+ has the lowest, [\d,]+, then .+ \([\d,]+\) and .+ \([\d,]+\)\.$/);
    const best = await ask(ctx, 'Which region had the highest revenue in 2025?');
    assert.match(best.answer.text, /^(North|South|East|West) had the highest revenue last year: \$[\d.]+K\.$/);
    const month = await ask(ctx, 'worst month for revenue');
    assert.match(month.answer.text, /^[A-Z][a-z]{2} 20\d\d has the lowest revenue over everything on record/);
  });

  test('a series says where it started, where it ended and where it peaked', async () => {
    const turn = await ask(ctx, 'Show me revenue by month in 2025');
    const rows = turn.answer.result?.rows ?? [];
    assert.equal(rows.length, 12);
    const first = rows[0].revenue as number;
    const last = rows[11].revenue as number;
    const money = (value: number): string => formatValue(value, 'currency', 'USD');
    const start = `Revenue last year ${last > first ? 'rose' : 'fell'} from ${money(first)} in Jan 2025 to ${money(last)} in Dec 2025, ${last > first ? 'up' : 'down'} ${formatValue(Math.abs(last - first) / first, 'percent', 'USD')}`;
    assert.ok(turn.answer.text.startsWith(start), turn.answer.text);
    assert.equal(turn.answer.tile?.kind, 'line');
  });

  test('a series says when its last period is not over', async () => {
    const turn = await ask({ ...ctx, today: '2026-02-15' }, 'revenue by month');
    assert.match(turn.answer.text, /in Feb 2026.* Feb 2026 is not a full month yet\.$/);
    const whole = await ask(ctx, 'revenue by month');
    assert.doesNotMatch(whole.answer.text, /not a full month/);
  });

  test('two measures', async () => {
    const turn = await ask(ctx, 'revenue, orders and margin % last quarter');
    assert.match(turn.answer.text, /^Revenue last quarter was \$[\d.]+K, with orders at [\d,]+ and margin % at [\d.]+%\.$/);
    assert.equal(turn.answer.tile?.kind, 'table');
    const byRegion = await ask(ctx, 'Revenue and orders by region');
    assert.match(byRegion.answer.text, / On orders, (North|South|East|West) is highest with [\d,]+\.$/);
    const series = await ask(ctx, 'revenue and orders by month in 2025');
    assert.match(series.answer.text, / Orders went from [\d,]+ to [\d,]+\.$/);
  });

  test('a table of many rows says how many and where its ends are', async () => {
    const turn = await ask(ctx, 'Revenue by region and segment in Q4 2025');
    assert.match(turn.answer.text, /^Revenue by region and segment last quarter: 12 rows\. The highest is .+, .+ with \$[\d.]+K, the lowest .+, .+ with \$[\d.]+K\.$/);
    assert.equal(turn.answer.tile?.kind, 'heatmap');
    const wide = await ask(ctx, 'revenue by customer by month');
    assert.match(wide.answer.text, /^Revenue by month and customer over everything on record \(.+\): [\d,]+ rows\. The highest is .+ in [A-Z][a-z]{2} 20\d\d with /);
  });

  test('an empty result says nothing matched', async () => {
    const turn = await ask(ctx, 'revenue for Trade in North in 2019');
    assert.equal(turn.answer.kind, 'result');
    assert.equal(turn.answer.text, 'Nothing matched for the Trade segment and the North region in 2019: there is no revenue to show.');
  });

  test('the time range is put in words', async () => {
    const said = async (question: string, at: string = today): Promise<string> => (await ask({ ...ctx, today: at }, question)).answer.text;
    assert.match(await said('revenue in March 2026'), /^Revenue this month is /);
    assert.match(await said('revenue in Q3 2025'), /^Revenue in Q3 2025 was /);
    assert.match(await said('revenue in November 2025'), /^Revenue in Nov 2025 was /);
    assert.match(await said('revenue yesterday'), /^Revenue yesterday was /);
    assert.match(await said('revenue on 2026-03-03'), /^Revenue on 3 Mar 2026 was /);
    assert.match(await said('revenue from 2025-03-05 to 2025-06-20'), /^Revenue from 5 Mar 2025 to 20 Jun 2025 was /);
    assert.match(await said('revenue between March 2025 and June 2025'), /^Revenue from Mar 2025 to Jun 2025 was /);
    assert.match(await said('revenue in the last 6 months', '2026-02-15'), /^Revenue since Sep 2025 is /);
    assert.match(await said('revenue since 2026-01-10', '2026-02-15'), /^Revenue since 10 Jan 2026 is /);
    assert.match(await said('revenue this year', '2026-05-20'), /^Revenue this year is /);
    // The warehouse holds nothing after 31 March, so the quarter that starts in April is empty.
    assert.equal(await said('revenue this quarter', '2026-05-20'), 'Nothing matched this quarter: there is no revenue to show.');
  });

  test('filters are said with the dimension they belong to', async () => {
    const turn = await ask(ctx, 'Revenue by category excluding Online in 2025');
    assert.match(turn.answer.text, /led on revenue excluding the Online segment last year with /);
    const two = await ask(ctx, 'Sales by territory for Retail and Trade in H2 2025');
    assert.match(two.answer.text, /led on revenue for segment Retail or Trade from Jul 2025 to Dec 2025 with /);
  });

  test('words that were not matched are owned up to', async () => {
    const turn = await ask(ctx, 'revenue by region per head');
    assert.equal(turn.answer.kind, 'result');
    assert.deepEqual(turn.intent.unmatched, ['head']);
    assert.match(turn.answer.text, / I could not match "head", so it is left out\.$/);
    assert.match(turn.steps[1].summary, /Not matched: head\./);
  });

  test('a long list is a table of every row, and the tile says so', async () => {
    const turn = await ask(ctx, 'Who are our biggest customers?');
    assert.equal(turn.answer.result?.rows.length, 60);
    assert.equal(turn.answer.tile?.kind, 'table');
    assert.match(turn.answer.tile?.why ?? '', /more than the 12 a bar chart can hold: a table\.$/);
  });

  test('queryFor turns an intent into its query', () => {
    const intent: Intent = {
      kind: 'result', measures: ['revenue', 'orders'], dimensions: ['region'], filters: [{ dimension: 'segment', op: 'not in', values: ['Online'] }],
      time: { grain: 'month', from: '2025-01-01', to: '2025-12-31' }, order: 'bottom', limit: 3, unmatched: [],
    };
    assert.deepEqual(queryFor(intent), {
      measures: ['revenue', 'orders'],
      dimensions: ['region'],
      time: { grain: 'month', from: '2025-01-01', to: '2025-12-31' },
      filters: [{ dimension: 'segment', op: 'not in', values: ['Online'] }],
      orderBy: [{ field: 'revenue', dir: 'asc' }],
      limit: 3,
    });
    assert.deepEqual(queryFor({ kind: 'result', measures: ['revenue'], dimensions: [], filters: [], unmatched: [] }), { measures: ['revenue'] });
  });
});

// ------------------------------------------------------------------------------------------------ figures

describe('no figure in a text that is not in the result', () => {
  const RESULTS = [
    'What was revenue last quarter?', 'Total revenue', 'Revenue by region in Q4 2025', 'Revenue by segment', 'Top 5 customers by revenue',
    'Show me revenue by month in 2025', 'revenue over time', 'Margin % by month', 'Margin % by category', 'Stock on hand', 'Stock on hand by category',
    'Stock on hand by month', 'Net cash flow by account', 'What went in and out of each bank account each month?', 'Revenue and orders by region',
    'revenue and orders by month in 2025', 'revenue, orders and margin % last quarter', 'Revenue by region and segment in Q4 2025',
    'revenue by customer by month', 'Lowest 3 products by units sold', 'Which region had the highest revenue in 2025?', 'worst month for revenue',
    'Who are our biggest customers?', 'Return on cash by account', 'Cumulative revenue by quarter', 'Average order value by segment in Q4 2025',
    'How many active customers did we have in 2025?', 'Units sold by product', 'Revenue for Trade customers in the North region in Q4 2025',
    'revenue for Trade in North in 2019', 'Weekly orders in the last 4 weeks', 'revenue by day this month', 'Returned revenue by category',
  ];

  test('results', async () => {
    for (const question of RESULTS) {
      const turn = await ask(ctx, question);
      assert.equal(turn.answer.kind, 'result', question);
      assert.ok(figures(turn.answer.text).length > 0 || /Nothing matched/.test(turn.answer.text), question);
      assertOnlyKnownFigures(turn.answer.text, allowedForResult(turn), question);
    }
  });

  test('what moved a measure', async () => {
    const questions = [
      'Why did revenue fall last month?', 'Why did margin % change in Q4 2025?', 'What drove orders in Q4 2025 vs Q3 2025?', 'Is revenue up this quarter?',
      'Why did active customers change in Q4 2025?', 'Why did stock on hand change last month?', 'Why did gross margin change in 2025 for Trade?',
      'Why did average order value change last month?', 'why did net cash flow change last quarter',
    ];
    const currency = project.info.currency;
    for (const question of questions) {
      const turn = await ask(ctx, question);
      assert.equal(turn.answer.kind, 'drivers', question);
      const measure = project.semantic.measures.find((m) => m.name === turn.intent.measures[0]) as MeasureDef;
      const current = turn.intent.time as { from: string; to: string };
      const previous = turn.intent.against as { from: string; to: string };
      // The same comparison, asked for here: both totals and every split the answer could have drawn on.
      const dimensions = project.semantic.dimensions.filter((d) => reachable(project.semantic, measure.name).includes(d.name)).map((d) => d.name);
      const found = await findDrivers(engine, project.semantic, { measure: measure.name, current, previous, dimensions, filters: turn.intent.filters }, today);
      const shown = (value: number | null): string => formatValue(value, measure.format, currency);
      const allowed: string[] = [...dayLabels(current.from), ...dayLabels(previous.from), ...dayLabels(current.to), ...dayLabels(previous.to)];
      const before = found.total.previous ?? 0;
      const afterwards = found.total.current ?? 0;
      allowed.push(shown(found.total.previous), shown(found.total.current), shown(before), shown(afterwards), shown(Math.abs(afterwards - before)));
      if (before !== 0) allowed.push(formatValue(Math.abs(afterwards - before) / before, 'percent', currency));
      for (const split of found.by) {
        for (const row of split.rows) {
          allowed.push(row.value, shown(row.current), shown(row.previous));
          if (row.change !== null) allowed.push(shown(Math.abs((row.current ?? 0) - (row.previous ?? 0))));
        }
      }
      assertOnlyKnownFigures(turn.answer.text, new Set(allowed.flatMap(figures)), question);
      assert.ok(figures(turn.answer.text).length >= 2, question);
    }
  });
});

// ------------------------------------------------------------------------------------------------ how a figure is said

describe('a figure in words', () => {
  test('a count of things is said as things, and a plural label takes a plural verb', async () => {
    const orders = await ask(ctx, 'How many orders did we have in Q4 2025?');
    assert.match(orders.answer.text, /^There were [\d,]+ orders last quarter\.$/);
    const customers = await ask(ctx, 'active customers this month');
    assert.match(customers.answer.text, /^There are [\d,]+ active customers this month\.$/);
    // One of them, and none of them.
    const one = (value: number): Promise<Turn> =>
      ask({ ...ctx, engine: canned([[{ orders: value }]]), planner: fixed({ kind: 'result', measures: ['orders'], dimensions: [], filters: [], time: { from: '2025-10-01', to: '2025-12-31' }, unmatched: [] }) }, 'orders');
    assert.equal((await one(1)).answer.text, 'There was 1 order last quarter.');
    assert.equal((await one(0)).answer.text, 'There were no orders last quarter.');
    // A label that is one thing keeps the plain form, whatever its format.
    assert.match((await ask(ctx, 'Stock on hand')).answer.text, /^Stock on hand as of 31 Mar 2026 is [\d,]+\.$/);
    assert.match((await ask(ctx, 'revenue last quarter')).answer.text, /^Revenue last quarter was \$/);
  });

  test('a balance on the latest day there is stands in the present, and on an earlier day in the past', async () => {
    assert.match((await ask(ctx, 'Stock on hand')).answer.text, / as of 31 Mar 2026 is /);
    assert.match((await ask(ctx, 'Stock on hand at the end of 2025')).answer.text, /^Stock on hand as of 31 Dec 2025 was /);
    // Asked on a later day than the data reaches: still how things stand.
    assert.match((await ask({ ...ctx, today: '2026-04-10' }, 'Stock on hand')).answer.text, /^Stock on hand as of 31 Mar 2026 is /);
    // "Today" is the balance as it stands, not a one-day range with no snapshot in it.
    assert.match((await ask({ ...ctx, today: '2026-04-10' }, 'Stock on hand today')).answer.text, /^Stock on hand as of 31 Mar 2026 is [\d,]+\.$/);
  });

  test('a period is said in the words the question used for it', async () => {
    // On 31 March the year so far and the quarter so far are the same days.
    assert.match((await ask(ctx, 'revenue this year')).answer.text, /^Revenue this year is /);
    assert.match((await ask(ctx, 'revenue this quarter')).answer.text, /^Revenue this quarter is /);
    assert.match((await ask(ctx, 'revenue from 2026-01-01 to 2026-03-31')).answer.text, /^Revenue this quarter is /);
  });

  test('a value that opens a sentence gets a capital', async () => {
    const turn = await ask(ctx, 'Revenue by order status');
    assert.match(turn.answer.text, /^(Placed|Shipped|Returned) leads on revenue /);
    assert.match(turn.answer.text, / ahead of (placed|shipped|returned) \(/);
  });

  test('a value is named with its dimension only when it needs it', async () => {
    const said = async (question: string): Promise<string> => (await ask(ctx, question)).answer.text;
    assert.match(await said('revenue for Trade last quarter'), /^Revenue for the Trade segment last quarter was /);
    // A customer or a product is a name, and stands alone.
    const customer = profile.dimensions.customer.values[0];
    assert.ok((await said(`revenue for ${customer} last quarter`)).startsWith(`Revenue for ${customer} last quarter was `));
    // A dimension of more than one word leads its value.
    assert.match(await said('revenue for order status shipped last quarter'), /^Revenue for order status shipped last quarter was /);
    // A value that already says what it is needs nothing added: "the Savings account", but not "the Tax reserve account account".
    assert.match(await said('net cash flow for Savings last quarter'), /^Net cash flow for the Savings account last quarter was /);
  });
});

// ------------------------------------------------------------------------------------------------ smallest first

describe('a measure that lists its smallest first', () => {
  // Stock on hand, read as "what is running low".
  const lowStock = (): AgentContext => ({
    ...ctx,
    project: { ...project, semantic: { ...project.semantic, measures: project.semantic.measures.map((m) => (m.name === 'stock_on_hand' ? { ...m, sort: 'asc' as const } : m)) } },
  });

  test('a list nobody asked an order for comes lowest first, the query says so and the words say so', async () => {
    const turn = await ask(lowStock(), 'Stock on hand by category');
    assert.deepEqual(turn.answer.query, { measures: ['stock_on_hand'], dimensions: ['category'], orderBy: [{ field: 'stock_on_hand', dir: 'asc' }] });
    const stock = (turn.answer.result?.rows ?? []).map((row) => row.stock_on_hand as number);
    assert.equal(stock.length, 4);
    assert.deepEqual(stock, [...stock].sort((a, b) => a - b));
    assert.match(turn.answer.text, /^Stock on hand as of 31 Mar 2026: (Paint|Fixings|Hand tools|Electrical) has the lowest, [\d,]+, then .+ \([\d,]+\) and .+ \([\d,]+\)\. (Paint|Fixings|Hand tools|Electrical) has the highest, [\d,]+\.$/);
    // The same question of the model as it is: largest first, and no order in the query.
    const plain = await ask(ctx, 'Stock on hand by category');
    assert.deepEqual(plain.answer.query, { measures: ['stock_on_hand'], dimensions: ['category'] });
    assert.match(plain.answer.text, / leads on stock on hand as of 31 Mar 2026 with /);
    assert.deepEqual((plain.answer.result?.rows ?? []).map((row) => row.stock_on_hand), [...stock].reverse());
  });

  test('an order that is asked for still wins, and a series runs in time', async () => {
    const top = await ask(lowStock(), 'highest stock on hand by category');
    assert.deepEqual(top.answer.query?.orderBy, [{ field: 'stock_on_hand', dir: 'desc' }]);
    const series = await ask(lowStock(), 'Stock on hand by month');
    assert.equal(series.answer.query?.orderBy, undefined);
    const second = await ask(lowStock(), 'Units sold and stock on hand by category');
    assert.equal(second.answer.query?.orderBy, undefined);
  });

  test('a long list is offered as its lowest rows, and its table is not said to be cut', async () => {
    const low = lowStock();
    const questions = [...low.project.knowledge.questions, { id: 'low-stock', question: 'What is running low?', askedBy: 'warehouse', measures: ['stock_on_hand'], dimensions: ['product'], priority: 1 as const, status: 'answered' as const }];
    const withQuestion: Project = { ...low.project, knowledge: { ...low.project.knowledge, questions } };
    const offered = suggestions(withQuestion, profile, today);
    assert.ok(offered.includes('Stock on hand by product, bottom 10'), offered.join(' | '));
    assert.ok(!offered.includes('Stock on hand by product, top 10'));
    assert.ok(suggestions(project, profile, today).includes('Revenue by customer, top 10'));
    const turn = await ask({ ...low, project: withQuestion }, 'Stock on hand by product');
    assert.equal(turn.answer.tile?.why, 'Product has 24 values, more than the 12 a bar chart can hold: a table.');
    assert.equal(turn.answer.result?.rows.length, 24);
  });
});

// ------------------------------------------------------------------------------------------------ drivers

describe('what moved a measure', () => {
  test('compares the two periods, then splits by every dimension worth splitting by', async () => {
    const turn = await ask(ctx, 'Why did revenue fall last month?');
    assert.equal(turn.answer.kind, 'drivers');
    const [, , compared, drivers] = turn.steps;
    assert.deepEqual(compared.input, { measure: 'revenue', current: { from: '2026-02-01', to: '2026-02-28' }, previous: { from: '2026-01-01', to: '2026-01-31' } });
    assert.equal(compared.sql?.length, 2);
    // Category dimensions the measure reaches, with between 2 and 60 values.
    assert.deepEqual(drivers.input, { measure: 'revenue', dimensions: ['customer', 'segment', 'region', 'product', 'category', 'order_status'] });
    assert.equal(drivers.sql?.length, 12);
    assert.match(turn.answer.text, /^Revenue (rose|fell) \$[\d.,]+K? \([\d.]+%\), from \$[\d.]+K in Jan 2026 to \$[\d.]+K in Feb 2026\. /);
  });

  test('the result is the dimension the answer leads with, in both periods with the change, drawn as bars or a table', async () => {
    const turn = await ask(ctx, 'Why did revenue fall last month?');
    const result = turn.answer.result;
    assert.ok(result !== undefined);
    const dimension = result.columns[0].name;
    assert.deepEqual(result.columns.map((c) => [c.name, c.role]), [[dimension, 'dimension'], ['previous', 'measure'], ['current', 'measure'], ['change', 'measure']]);
    assert.deepEqual(result.columns.slice(1).map((c) => c.label), ['Jan 2026', 'Feb 2026', 'Change']);
    assert.deepEqual(result.query, { measures: ['revenue'], dimensions: [dimension], time: { from: '2026-02-01', to: '2026-02-28' } });
    assert.equal(result.sql.length, 14);
    const found = await findDrivers(engine, project.semantic, { measure: 'revenue', current: { from: '2026-02-01', to: '2026-02-28' }, previous: { from: '2026-01-01', to: '2026-01-31' }, dimensions: [dimension] }, today);
    assert.deepEqual(result.rows, found.by[0].rows.map((row) => ({ [dimension]: row.value, previous: row.previous, current: row.current, change: row.change })));
    // Up to 12 values are bars. The customers, when it is one of them that explains the change, are a table.
    assert.equal(turn.answer.tile?.kind, result.rows.length <= 12 ? 'bar' : 'table');
    assert.deepEqual(turn.answer.tile?.query, result.query);
    assert.match(turn.answer.tile?.title ?? '', /^Change in revenue, Feb 2026 against Jan 2026, by /);
    assert.match(turn.answer.tile?.why ?? '', /(: a bar for each value's change\.|more than the 12 values a bar chart can hold: a table\.)$/);
  });

  test('a measure whose parts do not add up is not presented as adding up', async () => {
    const ratio = await ask(ctx, 'Why did margin % change in Q4 2025?');
    assert.match(ratio.answer.text, /^Margin % (rose|fell) from [\d.]+% in Q3 2025 to [\d.]+% in Q4 2025\. Margin % is a ratio, so its parts do not add up to the total\. On its own, .+ moved most, from [\d.]+% to [\d.]+%/);
    assert.doesNotMatch(ratio.answer.text, /Most of it/);
    const distinct = await ask(ctx, 'Why did active customers change in Q4 2025?');
    assert.match(distinct.answer.text, /Active customers is a count of distinct values, so its parts do not add up to the total\./);
    const balance = await ask(ctx, 'Why did stock on hand change last month?');
    assert.match(balance.answer.text, /Stock on hand is a balance, so its parts are not added up here\./);
  });

  test('a split that was asked for is the only one made, and a filter is kept', async () => {
    const turn = await ask(ctx, 'Why did revenue change last month by region for Trade?');
    const drivers = turn.steps.find((step) => step.tool === 'find_drivers');
    assert.deepEqual(drivers?.input, { measure: 'revenue', dimensions: ['region'] });
    assert.match(turn.answer.text, /^Revenue for the Trade segment (rose|fell) /);
    for (const sql of turn.answer.result?.sql ?? []) assert.match(sql, /segment in \('Trade'\)/);
    // A dimension pinned to one value is not split by when none is asked for.
    const pinned = await ask(ctx, 'Why did revenue change last month for Trade?');
    const made = pinned.steps.find((step) => step.tool === 'find_drivers')?.input.dimensions as string[];
    assert.ok(!made.includes('segment') && made.includes('region'));
  });

  test('it says plainly when nothing stands out', async () => {
    const even = canned([
      [{ revenue: 80 }],
      [{ revenue: 100 }],
      [{ region: 'East', revenue: 20 }, { region: 'North', revenue: 20 }, { region: 'South', revenue: 20 }, { region: 'West', revenue: 20 }],
      [{ region: 'East', revenue: 25 }, { region: 'North', revenue: 25 }, { region: 'South', revenue: 25 }, { region: 'West', revenue: 25 }],
    ]);
    const turn = await ask({ ...ctx, engine: even }, 'Why did revenue fall last month by region?');
    // Four regions each a quarter of the fall: no one of them is ahead of the others, so none is named.
    assert.equal(turn.answer.text, 'Revenue fell $20 (20.0%), from $100 in Jan 2026 to $80 in Feb 2026. Nothing stands out: split by region, the change is spread.');
  });

  test('it says when one value carries the change, and when nothing changed at all', async () => {
    const sharp = canned([
      [{ revenue: 60 }],
      [{ revenue: 100 }],
      [{ region: 'East', revenue: 25 }, { region: 'North', revenue: 5 }, { region: 'South', revenue: 20 }, { region: 'West', revenue: 10 }],
      [{ region: 'East', revenue: 25 }, { region: 'North', revenue: 44 }, { region: 'South', revenue: 21 }, { region: 'West', revenue: 10 }],
    ]);
    const carried = await ask({ ...ctx, engine: sharp }, 'Why did revenue fall last month by region?');
    // This used to read "Most of it is the North region, down $39, then South, down $1." The value is now named
    // for what it accounts for, and a second value that explains nothing is not listed after it.
    assert.equal(carried.answer.text, 'Revenue fell $40 (40.0%), from $100 in Jan 2026 to $60 in Feb 2026. North accounts for $39 of it.');
    assert.equal(carried.answer.tile?.why, "The change is split by region, the one dimension looked at: a bar for each value's change.");

    const still = canned([[{ revenue: 100 }], [{ revenue: 100 }], [{ region: 'East', revenue: 100 }], [{ region: 'East', revenue: 100 }]]);
    const flat = await ask({ ...ctx, engine: still }, 'Why did revenue fall last month by region?');
    assert.equal(flat.answer.text, 'Revenue did not change: it was $100 in both Jan 2026 and Feb 2026. Split by region, no value moved.');
  });

  // ---- what explains a change, for a measure whose parts add up

  /** A why question about revenue in February against January, split by the dimensions given, answered from a list of results. */
  const why = async (dimensions: string[], results: Row[][], measure = 'revenue', project_: Project = project): Promise<Turn> => {
    const intent: Intent = { kind: 'drivers', measures: [measure], dimensions, filters: [], time: { from: '2026-02-01', to: '2026-02-28' }, against: { from: '2026-01-01', to: '2026-01-31' }, unmatched: [] };
    return ask({ ...ctx, project: project_, engine: canned(results), planner: fixed(intent) }, 'why');
  };
  const total = (current: number, previous: number, measure = 'revenue'): Row[][] => [[{ [measure]: current }], [{ [measure]: previous }]];
  /** One dimension's rows for the current period and the one before, from [value, before, after] triples. */
  const split = (dimension: string, rows: [string | null, number, number][], measure = 'revenue'): Row[][] => [
    rows.map(([value, , after]) => ({ [dimension]: value, [measure]: after })),
    rows.map(([value, before]) => ({ [dimension]: value, [measure]: before })),
  ];

  test('it names the one customer behind a fall, not the small dimension the fall happens to sit in', async () => {
    // One customer is $30 of a $40 fall. Its segment and its region fell by more, and used to be what was named:
    // concentration favours a dimension with few values.
    const turn = await why(['segment', 'customer', 'region', 'category'], [
      ...total(60, 100),
      ...split('segment', [['Trade', 60, 25], ['Retail', 40, 35]]),
      ...split('customer', [['Alder Hardware', 30, 0], ['Birch Supplies', 20, 18], ['Cedar Trading', 50, 42]]),
      ...split('region', [['North', 55, 20], ['South', 45, 40]]),
      ...split('category', [['Paint', 50, 30], ['Fixings', 50, 30]]),
    ]);
    assert.equal(
      turn.answer.text,
      'Revenue fell $40 (40.0%), from $100 in Jan 2026 to $60 in Feb 2026. Alder Hardware accounts for $30 of it. By segment it is Trade, down $35; by region, North, down $35.',
    );
    // The table and the chart are the customers, the dimension the answer leads with.
    assert.equal(turn.answer.result?.columns[0].name, 'customer');
    assert.deepEqual(turn.answer.result?.rows[0], { customer: 'Alder Hardware', previous: 30, current: 0, change: -30 });
    assert.equal(turn.answer.tile?.why, "Of the dimensions looked at, customer is the most specific where one value accounts for at least half of the change: a bar for each value's change.");
    assert.equal(turn.steps.find((step) => step.tool === 'find_drivers')?.summary, 'Alder Hardware (customer) accounts for $30 of the $40 fall.');
    assert.equal(turn.answer.followUps[0], 'Revenue by customer, last month');
  });

  test('when no one value is half of a rise it names the largest part, and the value that fell hard against it', async () => {
    const turn = await why(['customer', 'region'], [
      ...total(1100, 1000),
      ...split('customer', [['Alder Hardware', 200, 240], ['Birch Supplies', 200, 230], ['Cedar Trading', 200, 230], ['Dale Stores', 200, 230], ['Elm and Sons', 200, 170]]),
      ...split('region', [['North', 400, 445], ['South', 300, 330], ['East', 300, 325]]),
    ]);
    assert.equal(
      turn.answer.text,
      'Revenue rose $100 (10.0%), from $1.0K in Jan 2026 to $1.1K in Feb 2026. No one value explains most of it. By region, the largest part is North, up $45. Against that, Elm and Sons fell $30.',
    );
    assert.equal(turn.answer.result?.columns[0].name, 'region');
    assert.equal(turn.answer.tile?.why, "No value of any dimension looked at accounts for half of the change, and region has the one with the largest share: a bar for each value's change.");
    assert.equal(
      turn.steps.find((step) => step.tool === 'find_drivers')?.summary,
      'No one value accounts for half of the $100 rise. The largest part is North (region), up $45. Against it, Elm and Sons fell $30.',
    );
  });

  test('a value that moved by more than the total, one that is all of it, one with no name, and a change spread with one value against it', async () => {
    const more = await why(['region'], [...total(60, 100), ...split('region', [['North', 70, 20], ['South', 30, 40]])]);
    assert.equal(more.answer.text, 'Revenue fell $40 (40.0%), from $100 in Jan 2026 to $60 in Feb 2026. North fell $50, more than the whole fall. Against that, South rose $10.');
    const all = await why(['region'], [...total(60, 100), ...split('region', [['North', 70, 30], ['South', 30, 30]])]);
    assert.equal(all.answer.text, 'Revenue fell $40 (40.0%), from $100 in Jan 2026 to $60 in Feb 2026. North accounts for all of it.');
    const unnamed = await why(['region'], [...total(60, 100), ...split('region', [[null, 70, 31], ['South', 30, 29]])]);
    assert.equal(unnamed.answer.text, 'Revenue fell $40 (40.0%), from $100 in Jan 2026 to $60 in Feb 2026. Rows with no region account for $39 of it.');
    const spread = await why(['region'], [...total(110, 100), ...split('region', [['North', 20, 24], ['South', 20, 24], ['East', 20, 24], ['West', 20, 24], ['Mid', 20, 14]])]);
    assert.equal(spread.answer.text, 'Revenue rose $10 (10.0%), from $100 in Jan 2026 to $110 in Feb 2026. No one value explains the rise: split by region, it is spread. Against that, Mid fell $6.');
    assert.equal(spread.answer.tile?.why, "The change is split by region, the one dimension looked at: a bar for each value's change.");
  });

  test('a percentage that would mislead is left out, and a figure that is itself a change is not said to rise or fall', async () => {
    // More than four times over: the figures say it.
    const leap = await why(['region'], [...total(2800, 110), ...split('region', [['North', 110, 2800]])]);
    assert.equal(leap.answer.text, 'Revenue rose $2.7K, from $110 in Jan 2026 to $2.8K in Feb 2026. North accounts for all of it.');
    const fourfold = await why(['region'], [...total(400, 100), ...split('region', [['North', 100, 400]])]);
    assert.match(fourfold.answer.text, /^Revenue rose \$300 \(300\.0%\), from \$100 in Jan 2026 to \$400 in Feb 2026\./);
    // Across zero.
    const crossed = await why(['account'], [...total(-68, 40, 'net_flow'), ...split('account', [['Operating', 30, -70], ['Savings', 10, 2]], 'net_flow')], 'net_flow');
    assert.equal(crossed.answer.text, 'Net cash flow fell $108, from $40 in Jan 2026 to -$68 in Feb 2026. Operating accounts for $100 of it.');
    // "Change in cash fell" reads as a change in a change.
    const renamed: Project = { ...project, semantic: { ...project.semantic, measures: project.semantic.measures.map((m) => (m.name === 'net_flow' ? { ...m, label: 'Change in cash' } : m)) } };
    const change = await why(['account'], [...total(-68, 40, 'net_flow'), ...split('account', [['Operating', 30, -70], ['Savings', 10, 2]], 'net_flow')], 'net_flow', renamed);
    assert.equal(change.answer.text, 'Change in cash was -$68 in Feb 2026, against $40 in Jan 2026: $108 lower. Operating accounts for $100 of it.');
    assert.equal(change.answer.tile?.title, 'Change in cash, Feb 2026 against Jan 2026, by account');
  });

  test('with nothing in either period there is nothing to compare', async () => {
    const turn = await ask(ctx, 'Why did revenue change in 2019?');
    assert.equal(turn.answer.kind, 'drivers');
    assert.equal(turn.answer.text, 'There is no revenue in 2018 or 2019 to compare.');
  });

  test('a split the measure cannot reach is declined with the reason', async () => {
    const turn = await ask(ctx, 'why did net cash flow change by region');
    assert.equal(turn.answer.kind, 'decline');
    assert.equal(turn.intent.kind, 'drivers');
    assert.match(turn.answer.text, /^Net cash flow cannot be split by Region/);
    assert.equal(turn.steps[turn.steps.length - 1].tool, 'build_query');
  });
});

// ------------------------------------------------------------------------------------------------ definition and lineage

describe('what a measure means', () => {
  test('gives the glossary meaning, who owns it, where it was settled and how the model defines it', async () => {
    const turn = await ask(ctx, 'What does revenue mean?');
    assert.equal(turn.answer.kind, 'definition');
    assert.deepEqual(tools(turn), ['search_knowledge', 'search_model', 'describe_measure']);
    assert.deepEqual(turn.steps[2].input, { measure: 'revenue' });
    const term = project.knowledge.glossary.find((t) => t.id === 'revenue');
    assert.equal(
      turn.answer.text,
      `Revenue: ${term?.definition} Tobias Renn (finance lead) owns the definition, and it was settled in "Decisions". ` +
        'In the model it is the sum of revenue in core.fact_order_line (one row per line of an order), counting only rows where status is not returned.',
    );
    assert.equal(turn.answer.query, undefined);
    assert.equal(turn.answer.result, undefined);
  });

  test('a ratio, a derived measure, a distinct count, a balance and a rate of return are each put in words', async () => {
    const text = async (question: string): Promise<string> => (await ask(ctx, question)).answer.text;
    assert.match(await text('What does margin % mean?'), /^There is no glossary entry for margin %\. The model describes it this way: Gross margin as a share of revenue\. In the model it is a ratio: gross margin divided by revenue\.$/);
    assert.match(await text('What is gross margin?'), /In the model it is worked out from other measures: revenue less cost of goods\.$/);
    assert.match(await text('Define active customer'), /In the model it is a count of distinct customer key values in core\.fact_order_line \(one row per line of an order\)\.$/);
    assert.match(await text('What is stock on hand?'), /the sum of on hand in mart\.fact_stock_daily \(one row per product per day\)\. It is a balance: over a period it takes the figure on the last day and never adds days together\.$/);
    assert.match(await text('Define revenue to date'), /It is a running total, from the first row up to the end of the period\.$/);
    assert.match(await text('What does IRR mean?'), /a yearly rate of return, solved from the dated amount values in core\.fact_cashflow \(one row per payment in or out\)\. It has no value per month or quarter\.$/);
  });

  test('a glossary term with no measure behind it', async () => {
    const turn = await ask(ctx, 'What is lead time?');
    assert.equal(turn.answer.kind, 'definition');
    assert.deepEqual(turn.steps[2].input, { term: 'lead-time' });
    assert.match(turn.answer.text, /^Lead time: The days between placing an order .+ Jo Whitcombe \(warehouse manager\) owns the definition, and it was settled in "Interview: Jo Whitcombe, warehouse manager"\. No measure in the model is built on it\.$/);
    assert.deepEqual(turn.answer.followUps, []);
  });

  test('a condition is put in words, or shown as written when it is not a simple one', async () => {
    const copy: Project = structuredClone(project);
    copy.semantic.measures.push(
      { name: 'bulk_lines', label: 'Bulk lines', format: 'integer', type: 'count', fact: 'orders', expr: '*', where: "f.quantity >= 10 and f.status in ('placed', 'shipped')", description: 'Lines of ten units or more.' },
      { name: 'odd_lines', label: 'Odd lines', format: 'integer', type: 'count', fact: 'orders', expr: '*', where: 'f.quantity % 2 = 1', description: 'Lines with an odd number of units.' },
    );
    const own: AgentContext = { ...ctx, project: copy };
    assert.match((await ask(own, 'What does bulk lines mean?')).answer.text, /a count of the rows in core\.fact_order_line \(one row per line of an order\), counting only rows where quantity is at least 10 and status is placed or shipped\.$/);
    assert.match((await ask(own, 'What does odd lines mean?')).answer.text, /counting only rows where the condition quantity % 2 = 1\.$/);
  });
});

describe('where a measure comes from', () => {
  test('walks from the measure through its models to the raw tables and their systems', async () => {
    const turn = await ask(ctx, 'Where does revenue come from?');
    assert.equal(turn.answer.kind, 'lineage');
    assert.deepEqual(tools(turn), ['search_knowledge', 'search_model', 'trace_lineage']);
    assert.deepEqual(turn.steps[2].input, { measure: 'revenue' });
    assert.equal(turn.steps[2].summary, '6 models, 3 raw tables and 3 source systems behind revenue.');
    assert.equal(
      turn.answer.text,
      'Revenue is read from core.fact_order_line. That table is built from staging.stg_orders, core.dim_customer, core.dim_product, staging.stg_customers and staging.stg_products. ' +
        "The rows arrive in raw.shop__orders (from the shop system's order lines), raw.shop__customers (from the shop system's customer export) and raw.shop__products (from the shop system's product list).",
    );
  });

  test('a measure built from others names them', async () => {
    const turn = await ask(ctx, 'How is margin % calculated?');
    assert.equal(turn.answer.kind, 'lineage');
    assert.match(turn.answer.text, /^Margin % is worked out from gross margin, revenue and cost of goods, read from core\.fact_order_line\./);
    const stock = await ask(ctx, 'What feeds stock on hand?');
    assert.match(stock.answer.text, /^Stock on hand is read from mart\.fact_stock_daily\. .+raw\.stock__levels \(from the warehouse stock count\)/);
  });

  test('lineageText reads any lineage graph, and says when there is nothing behind a measure', () => {
    const measure = project.semantic.measures.find((m) => m.name === 'revenue') as MeasureDef;
    const lineage: Lineage = {
      nodes: [
        { id: 'measure:revenue', kind: 'measure', label: 'Revenue' },
        { id: 'model:core.a', kind: 'model', label: 'core.a' },
        { id: 'model:core.b', kind: 'model', label: 'core.b' },
        { id: 'raw:x.y', kind: 'raw', label: 'raw.x__y' },
        { id: 'source:till', kind: 'source', label: 'till export' },
        { id: 'term:revenue', kind: 'term', label: 'Revenue' },
      ],
      edges: [
        { from: 'model:core.a', to: 'measure:revenue' },
        { from: 'model:core.b', to: 'measure:revenue' },
        { from: 'raw:x.y', to: 'model:core.a' },
        { from: 'source:till', to: 'raw:x.y' },
        { from: 'term:revenue', to: 'measure:revenue' },
      ],
    };
    assert.equal(lineageText(measure, lineage), 'Revenue is read from core.a and core.b. The rows arrive in raw.x__y (from the till export).');
    assert.equal(lineageText(measure, { nodes: [{ id: 'measure:revenue', kind: 'measure', label: 'Revenue' }], edges: [] }), "Revenue has no model behind it in the project's files.");
    assert.equal(lineageText(measure, { nodes: [], edges: [] }), "Revenue has nothing behind it in the project's files.");
  });
});

// ------------------------------------------------------------------------------------------------ clarify and decline

describe('clarify', () => {
  test('offers the readings, each a question that can be asked as it stands', async () => {
    const turn = await ask(ctx, 'by segment');
    assert.equal(turn.answer.kind, 'clarify');
    assert.deepEqual(tools(turn), ['search_knowledge', 'search_model']);
    assert.equal(turn.answer.text, 'That could mean more than one thing. Which of these did you mean?');
    assert.deepEqual(turn.answer.choices, turn.intent.candidates);
    assert.ok((turn.answer.choices ?? []).length > 1);
    for (const choice of turn.answer.choices ?? []) {
      const next = await ask(ctx, choice);
      assert.equal(next.answer.kind, 'result', choice);
      assert.deepEqual(next.intent.unmatched, [], choice);
      assert.deepEqual(next.intent.dimensions, ['segment'], choice);
    }
  });

  test('one reading is asked as a yes or no', async () => {
    const turn = await ask(ctx, 'order value');
    assert.equal(turn.answer.text, 'Did you mean "Average order value"?');
    assert.deepEqual(turn.answer.choices, ['Average order value']);
  });

  test('a planner that offers no reading still gets questions to choose from', async () => {
    const turn = await ask({ ...ctx, planner: fixed({ kind: 'clarify', measures: [], dimensions: [], filters: [], unmatched: [] }) }, 'hm');
    assert.equal(turn.answer.kind, 'clarify');
    assert.equal(turn.answer.choices?.length, 3);
  });
});

describe('decline', () => {
  test('says what was not matched and offers three questions it can answer', async () => {
    const turn = await ask(ctx, 'What is the weather like?');
    assert.equal(turn.answer.kind, 'decline');
    assert.deepEqual(tools(turn), ['search_knowledge', 'search_model']);
    assert.equal(turn.answer.followUps.length, 3);
    assert.equal(
      turn.answer.text,
      `I could not match "weather". I only read words that are in the model, the glossary or the data. I can answer questions like "${turn.answer.followUps[0]}", "${turn.answer.followUps[1]}" or "${turn.answer.followUps[2]}".`,
    );
    for (const offer of turn.answer.followUps) assert.equal((await ask(ctx, offer)).answer.kind, 'result', offer);
  });

  test('an empty question is declined', async () => {
    const turn = await ask(ctx, '');
    assert.equal(turn.answer.kind, 'decline');
    assert.match(turn.answer.text, /^I could not find a measure in that question\./);
    assert.deepEqual(turn.answer.sources, []);
  });

  test('a query the model cannot answer quotes the problem and offers the nearest thing that works', async () => {
    const turn = await ask(ctx, 'Net cash flow by region');
    assert.equal(turn.answer.kind, 'decline');
    assert.equal(turn.intent.kind, 'result');
    assert.deepEqual(tools(turn), ['search_knowledge', 'search_model', 'build_query']);
    const problem = checkQuery(project.semantic, { measures: ['net_flow'], dimensions: ['region'] })[0].message;
    assert.equal(turn.steps[2].summary, problem);
    assert.equal(turn.answer.text, `${problem} The nearest I can answer: "Net cash flow", "Revenue by region" or "Gross margin by region".`);
    assert.deepEqual(turn.answer.followUps, ['Net cash flow', 'Revenue by region', 'Gross margin by region']);
    for (const offer of turn.answer.followUps) assert.equal((await ask(ctx, offer)).answer.kind, 'result', offer);
  });

  test('a rate of return over time is offered without the grain', async () => {
    const turn = await ask(ctx, 'IRR by month');
    assert.equal(turn.answer.kind, 'decline');
    assert.match(turn.answer.text, /has no value per month\. Ask for it without a time grain\. The nearest I can answer: "Return on cash \(IRR\)"\.$/);
    assert.equal(turn.answer.followUps[0], 'Return on cash (IRR)');
    assert.equal(turn.answer.followUps.length, 3);
  });

  test('a question written down as one the data cannot answer yet gets the reason that was written with it', async () => {
    const turn = await ask(ctx, 'What will run out before the next delivery can get here?');
    assert.equal(turn.answer.kind, 'decline');
    const open = project.knowledge.questions.find((q) => q.id === 'run-out');
    assert.equal(turn.answer.text, `The data cannot answer that yet. ${open?.note}`);
    assert.deepEqual(turn.answer.followUps.slice(0, 2), ['Stock on hand by product, top 10', 'Units sold by product, top 10']);
    for (const offer of turn.answer.followUps) assert.notEqual((await ask(ctx, offer)).answer.kind, 'decline', offer);
  });
});

// ------------------------------------------------------------------------------------------------ follow-ups and suggestions

describe('follow-ups', () => {
  test('a result offers another split, the same over time, why it changed and where it comes from', async () => {
    const turn = await ask(ctx, 'Revenue by region in Q4 2025');
    assert.deepEqual(turn.answer.followUps, ['Revenue by segment, last quarter', 'Revenue by week, last quarter', 'Why did it change?', 'Where does this come from?']);
  });

  test('each one chains: asked with the turn before it, it is read as a full question', async () => {
    const first = await ask(ctx, 'Revenue by region in Q4 2025 for Trade');
    const previous = first.intent;
    const range = { from: '2025-10-01', to: '2025-12-31' };
    const trade = [{ dimension: 'segment', op: 'in', values: ['Trade'] }];

    const [split, overTime, why, lineage] = first.answer.followUps;
    const bySplit = await ask({ ...ctx, previous }, split);
    assert.equal(bySplit.answer.kind, 'result');
    assert.deepEqual(bySplit.answer.query, { measures: ['revenue'], dimensions: ['category'], time: range, filters: trade });

    const series = await ask({ ...ctx, previous }, overTime);
    assert.deepEqual(series.answer.query, { measures: ['revenue'], time: { grain: 'week', ...range }, filters: trade });

    const drivers = await ask({ ...ctx, previous }, why);
    assert.equal(drivers.answer.kind, 'drivers');
    assert.deepEqual(drivers.intent.measures, ['revenue']);
    assert.deepEqual(drivers.intent.time, range);
    assert.deepEqual(drivers.intent.against, { from: '2025-07-01', to: '2025-09-30' });
    assert.deepEqual(drivers.intent.filters, trade);

    const traced = await ask({ ...ctx, previous }, lineage);
    assert.equal(traced.answer.kind, 'lineage');
    assert.equal(traced.intent.subject, 'revenue');

    // And on again from the why answer.
    const meaning = await ask({ ...ctx, previous: drivers.intent }, 'What does it mean?');
    assert.equal(meaning.answer.kind, 'definition');
    assert.equal(meaning.intent.subject, 'revenue');
    assert.ok(drivers.answer.followUps.includes('What does it mean?'));
  });

  test('a typed follow-up builds on the turn before', async () => {
    const first = await ask(ctx, 'revenue by region last quarter');
    const next = await ask({ ...ctx, previous: first.intent }, 'and by segment?');
    assert.equal(next.answer.kind, 'result');
    assert.deepEqual(next.answer.query, { measures: ['revenue'], dimensions: ['segment'], time: { from: '2025-10-01', to: '2025-12-31' } });
    // Without the turn before, the same words need a measure.
    assert.equal((await ask(ctx, 'and by segment?')).answer.kind, 'clarify');
  });

  test('every follow-up of every kind of answer is understood', async () => {
    const starts = [
      ...suggestions(project, profile, today),
      'Stock on hand', 'Return on cash by account', 'Top 5 customers by revenue', 'revenue for Trade in North in 2019', 'What is gross margin?',
      'How is margin % calculated?', 'Why did margin % change in Q4 2025?', 'What went in and out of each bank account each month?', 'Net cash flow by region',
    ];
    let checked = 0;
    for (const question of starts) {
      const turn = await ask(ctx, question);
      assert.deepEqual(turn.answer.followUps, [...new Set(turn.answer.followUps)], question);
      for (const followUp of turn.answer.followUps) {
        const next = await ask({ ...ctx, previous: turn.intent }, followUp);
        assert.ok(['result', 'drivers', 'definition', 'lineage'].includes(next.answer.kind), `${question} -> ${followUp}: ${next.answer.kind}`);
        assert.deepEqual(next.intent.unmatched, [], `${question} -> ${followUp}`);
        assert.notEqual(followUp, question);
        checked += 1;
      }
    }
    assert.ok(checked > 60);
  });
});

describe('suggestions', () => {
  test('about a dozen, none twice, the same every time', () => {
    const offered = suggestions(project, profile, today);
    assert.ok(offered.length >= 10 && offered.length <= 12, String(offered.length));
    assert.equal(new Set(offered).size, offered.length);
    assert.deepEqual(suggestions(project, profile, today), offered);
  });

  test('they come from the questions people asked, most important first, in the words of the model', () => {
    const offered = suggestions(project, profile, today);
    assert.deepEqual(offered.slice(0, 5), ['Revenue by month', 'Revenue by segment', 'Gross margin and margin % by category', 'Margin % by month', 'Stock on hand by category']);
    assert.ok(offered.includes('Revenue by customer, top 10'));
    assert.ok(offered.includes('Why did revenue change last month?'));
    assert.ok(offered.includes('Where does revenue come from?'));
  });

  test('every one round-trips: the planner reads it, and asking it gives a sensible answer', async () => {
    const context = { model: project.semantic, knowledge: project.knowledge, profile, today };
    const kinds = new Set<string>();
    for (const question of suggestions(project, profile, today)) {
      const intent = keywordPlanner.plan(question, context);
      assert.deepEqual(intent.unmatched, [], question);
      assert.ok(['result', 'drivers', 'definition', 'lineage'].includes(intent.kind), `${question}: ${intent.kind}`);
      const turn = await ask(ctx, question);
      assert.equal(turn.answer.kind, intent.kind, question);
      assert.deepEqual(turn.intent, intent, question);
      assert.ok(turn.answer.text.length > 20, question);
      if (intent.kind === 'result') {
        assert.deepEqual(checkQuery(project.semantic, queryFor(intent)), [], question);
        assert.ok((turn.answer.result?.rows.length ?? 0) > 0, question);
        assert.doesNotMatch(turn.answer.text, /Nothing matched/, question);
      }
      kinds.add(intent.kind);
    }
    assert.deepEqual([...kinds].sort(), ['definition', 'drivers', 'lineage', 'result']);
  });

  test('they follow the day: a relative period is read from the day given', () => {
    const later = suggestions(project, profile, '2026-05-20');
    const context = { model: project.semantic, knowledge: project.knowledge, profile, today: '2026-05-20' };
    for (const question of later) assert.notEqual(keywordPlanner.plan(question, context).kind, 'decline', question);
    assert.ok(later.includes('Revenue by segment, last quarter'));
  });
});

// ------------------------------------------------------------------------------------------------ evals

describe('the eval file', () => {
  test('covers every kind of answer', () => {
    assert.ok(project.evals.length >= 40, String(project.evals.length));
    assert.equal(new Set(project.evals.map((c) => c.id)).size, project.evals.length);
    for (const kind of ['result', 'drivers', 'definition', 'lineage', 'clarify', 'decline']) {
      assert.ok(project.evals.some((c) => c.expect === kind), kind);
    }
    const results = project.evals.filter((c) => c.expect === 'result');
    assert.ok(results.every((c) => c.query !== undefined));
    assert.ok(results.filter((c) => c.trustedSql !== undefined).length >= 20);
  });

  test('passes', async () => {
    const outcomes = await runEvals(ctx, project.evals);
    assert.equal(outcomes.length, project.evals.length);
    for (const outcome of outcomes) assert.ok(outcome.passed, `${outcome.id} (${outcome.question}): ${outcome.reason}`);
    assert.deepEqual(outcomes.map((o) => o.id), project.evals.map((c) => c.id));
    assert.ok(outcomes.every((o) => o.reason === 'As expected.'));
  });

  test('a case is asked fresh, whatever turn came before', async () => {
    const before = await ask(ctx, 'Stock on hand by category');
    const [outcome] = await runEvals({ ...ctx, previous: before.intent }, [{ id: 'x', question: 'by segment', expect: 'clarify' }]);
    assert.ok(outcome.passed, outcome.reason);
  });

  test('a wrong kind, a wrong query and wrong rows each fail with the reason', async () => {
    const revenue = "select sum(revenue) as revenue from core.fact_order_line where status <> 'returned'";
    const cases: EvalCase[] = [
      { id: 'kind', question: 'Total revenue', expect: 'drivers' },
      { id: 'query', question: 'Total revenue', expect: 'result', query: { measures: ['cost'] } },
      { id: 'dimension', question: 'Revenue by region', expect: 'result', query: { measures: ['revenue'], dimensions: ['segment'] } },
      { id: 'range', question: 'Revenue in Q4 2025', expect: 'result', query: { measures: ['revenue'], time: { from: '2025-07-01', to: '2025-09-30' } } },
      { id: 'grain', question: 'Revenue by month', expect: 'result', query: { measures: ['revenue'], time: { grain: 'quarter' } } },
      { id: 'limit', question: 'Top 5 customers by revenue', expect: 'result', query: { measures: ['revenue'], dimensions: ['customer'], orderBy: [{ field: 'revenue', dir: 'desc' }], limit: 3 } },
      { id: 'value', question: 'Total revenue', expect: 'result', trustedSql: `select revenue * 1.001 as revenue from (${revenue})` },
      { id: 'rows', question: 'Revenue by region', expect: 'result', trustedSql: `select 'North' as region, revenue from (${revenue})` },
      { id: 'columns', question: 'Total revenue', expect: 'result', trustedSql: `select 1 as one, revenue from (${revenue})` },
      { id: 'order', question: 'Revenue by region', expect: 'result', trustedSql: "select c.region, sum(l.revenue) as revenue from core.fact_order_line l join core.dim_customer c on c.customer_key = l.customer_key where l.status <> 'returned' group by c.region order by revenue asc, c.region" },
      { id: 'broken', question: 'Total revenue', expect: 'result', trustedSql: 'select nothing from nowhere' },
    ];
    const outcomes = await runEvals(ctx, cases);
    for (const outcome of outcomes) assert.equal(outcome.passed, false, outcome.id);
    const reason = (id: string): string => outcomes.find((o) => o.id === id)?.reason ?? '';
    assert.match(reason('kind'), /^Expected a drivers answer and got result: Revenue over everything on record/);
    assert.match(reason('query'), /^The query differs\. Expected \{"measures":\["cost"\]\} and got \{"measures":\["revenue"\]\}\.$/);
    for (const id of ['dimension', 'range', 'grain', 'limit']) assert.match(reason(id), /^The query differs\./, id);
    assert.match(reason('value'), /^Row 1, column 1 \(revenue\): the trusted SQL has [\d.]+ and the answer has [\d.]+\.$/);
    assert.equal(reason('rows'), 'The trusted SQL returns 1 rows and the answer has 4.');
    assert.equal(reason('columns'), 'The trusted SQL returns 2 columns and the answer has 1.');
    assert.match(reason('order'), /^Row 1, column 1 \(region\): /);
    assert.match(reason('broken'), /^It failed: /);
  });

  test('lists are compared without their order, a range only when the case gives one, and numbers with a little give', async () => {
    const revenue = "select sum(revenue) as revenue from core.fact_order_line where status <> 'returned'";
    const cases: EvalCase[] = [
      { id: 'measures', question: 'Revenue and orders by region', expect: 'result', query: { measures: ['orders', 'revenue'], dimensions: ['region'] } },
      {
        id: 'filters', question: 'Revenue for Retail and Trade in the North region', expect: 'result',
        query: { measures: ['revenue'], filters: [{ dimension: 'region', op: 'in', values: ['North'] }, { dimension: 'segment', op: 'in', values: ['Trade', 'Retail'] }] },
      },
      { id: 'no-range', question: 'Revenue by region last quarter', expect: 'result', query: { measures: ['revenue'], dimensions: ['region'] } },
      { id: 'grain-only', question: 'Revenue by month in 2025', expect: 'result', query: { measures: ['revenue'], time: { grain: 'month' } } },
      { id: 'double', question: 'Total revenue', expect: 'result', trustedSql: `select cast(revenue as double) * (1 + 1e-11) as revenue from (${revenue})` },
      { id: 'no-query', question: 'Total revenue', expect: 'result' },
      { id: 'sql-ignored', question: 'What does revenue mean?', expect: 'definition', trustedSql: 'select nothing from nowhere' },
    ];
    for (const outcome of await runEvals(ctx, cases)) assert.ok(outcome.passed, `${outcome.id}: ${outcome.reason}`);
  });
});

// ------------------------------------------------------------------------------------------------ random questions

describe('random questions', () => {
  const ORDER_LINES = 'core.fact_order_line l left join core.dim_customer c on c.customer_key = l.customer_key left join core.dim_product p on p.product_key = l.product_key';
  const MEASURES = [
    { name: 'revenue', say: ['revenue', 'sales', 'turnover'], sql: "sum(l.revenue) filter (where l.status <> 'returned')" },
    { name: 'cost', say: ['cost of goods', 'cogs'], sql: "sum(l.cost) filter (where l.status <> 'returned')" },
    { name: 'units', say: ['units sold', 'units'], sql: "sum(l.quantity) filter (where l.status <> 'returned')" },
    { name: 'returned_revenue', say: ['returned revenue', 'refunds'], sql: "sum(l.revenue) filter (where l.status = 'returned')" },
    { name: 'orders', say: ['orders', 'order count'], sql: 'count(distinct l.order_id)' },
    { name: 'customers', say: ['active customers', 'buyers'], sql: 'count(distinct l.customer_key)' },
    { name: 'gross_margin', say: ['gross margin', 'gross profit'], sql: "sum(l.revenue) filter (where l.status <> 'returned') - sum(l.cost) filter (where l.status <> 'returned')" },
    { name: 'margin_pct', say: ['margin %', 'margin percent'], sql: "(sum(l.revenue) filter (where l.status <> 'returned') - sum(l.cost) filter (where l.status <> 'returned')) / nullif(sum(l.revenue) filter (where l.status <> 'returned'), 0)" },
    { name: 'avg_order_value', say: ['average order value', 'aov'], sql: "sum(l.revenue) filter (where l.status <> 'returned') / nullif(count(distinct l.order_id), 0)" },
  ];
  const DIMENSIONS = [
    { name: 'region', say: ['region', 'area', 'territory'], sql: 'c.region' },
    { name: 'segment', say: ['segment', 'customer type'], sql: 'c.segment' },
    { name: 'category', say: ['category', 'product category'], sql: 'p.category' },
    { name: 'order_status', say: ['order status'], sql: 'l.status' },
  ];
  const FILTERS = [
    { say: 'for Trade', sql: "c.segment = 'Trade'", dimension: 'segment' },
    { say: 'for the North region', sql: "c.region = 'North'", dimension: 'region' },
    { say: 'excluding Online', sql: "c.segment <> 'Online'", dimension: 'segment' },
    { say: 'for Paint and Fixings', sql: "p.category in ('Paint', 'Fixings')", dimension: 'category' },
    { say: 'for South and West', sql: "c.region in ('South', 'West')", dimension: 'region' },
  ];
  // What each phrase means on 2026-03-31, worked out by hand.
  const TIMES = [
    { say: 'in 2025', from: '2025-01-01', to: '2025-12-31' },
    { say: 'in Q3 2025', from: '2025-07-01', to: '2025-09-30' },
    { say: 'in March 2026', from: '2026-03-01', to: '2026-03-31' },
    { say: 'last quarter', from: '2025-10-01', to: '2025-12-31' },
    { say: 'last month', from: '2026-02-01', to: '2026-02-28' },
    { say: 'this year', from: '2026-01-01', to: '2026-03-31' },
    { say: 'since November 2025', from: '2025-11-01', to: '2026-03-31' },
    { say: 'between May 2025 and August 2025', from: '2025-05-01', to: '2025-08-31' },
    { say: 'on 2026-02-10', from: '2026-02-10', to: '2026-02-10' },
  ];

  test('rendered from templates, each gives rows that equal a calculation written by hand', async () => {
    assert.equal(today, '2026-03-31');
    const random = rng(20260331);
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
    const maybe = <T>(items: T[], chance: number): T | undefined => (random() < chance ? pick(items) : undefined);
    const same = (a: unknown, b: unknown): boolean =>
      typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b)) : a === b;
    const seen = new Set<string>();

    for (let i = 0; i < 80; i++) {
      const measure = pick(MEASURES);
      const dimension = maybe(DIMENSIONS, 0.65);
      const filter = maybe(FILTERS, 0.5);
      const time = maybe(TIMES, 0.7);
      const what = pick(measure.say);
      const by = dimension ? `by ${pick(dimension.say)}` : '';
      const question = pick([
        [what, by, filter?.say, time?.say],
        ['show me', what, time?.say, by, filter?.say],
        ['tell me', what, filter?.say, by, time?.say],
        [time?.say, what, by, filter?.say],
      ])
        .filter((part) => part !== undefined && part !== '')
        .join(' ');
      seen.add(question);

      const turn = await ask(ctx, question);
      assert.equal(turn.answer.kind, 'result', question);
      assert.deepEqual(turn.intent.unmatched, [], question);
      assert.deepEqual(turn.intent.measures, [measure.name], question);
      assert.deepEqual(turn.intent.dimensions, dimension ? [dimension.name] : [], question);
      assert.deepEqual({ from: turn.intent.time?.from, to: turn.intent.time?.to }, { from: time?.from, to: time?.to }, question);

      const where = [time ? `l.order_date between date '${time.from}' and date '${time.to}'` : 'true', filter ? filter.sql : 'true'].join(' and ');
      const trusted = await engine.query(
        dimension
          ? `select ${dimension.sql} as k, ${measure.sql} as v from ${ORDER_LINES} where ${where} group by 1 order by 1`
          : `select ${measure.sql} as v from ${ORDER_LINES} where ${where}`,
      );
      const got = turn.answer.result?.rows ?? [];
      assert.equal(got.length, trusted.rows.length, question);
      if (dimension) {
        const byKey = new Map(got.map((row) => [row[dimension.name], row[measure.name]]));
        for (const row of trusted.rows) {
          assert.ok(byKey.has(row.k), `${question}: no row for ${String(row.k)}`);
          assert.ok(same(byKey.get(row.k), row.v), `${question}: ${String(row.k)} is ${String(byKey.get(row.k))}, expected ${String(row.v)}`);
        }
      } else {
        assert.ok(same(got[0][measure.name], trusted.rows[0].v), `${question}: ${String(got[0][measure.name])}, expected ${String(trusted.rows[0].v)}`);
      }
      // And the text holds no figure the rows do not.
      assertOnlyKnownFigures(turn.answer.text, allowedForResult(turn), question);
      // The answer is the semantic layer's own answer to the query.
      assert.deepEqual(got, (await runQuery(engine, project.semantic, turn.answer.query ?? { measures: [] }, today)).rows, question);
    }
    assert.ok(seen.size > 60, `only ${seen.size} different questions`);
  });
});

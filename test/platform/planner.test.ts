import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeIntent, keywordPlanner, readQuestion, resolveTime } from '../../platform/planner.ts';
import { rng } from '../../platform/text.ts';
import type { BusinessQuestion, Grain, Intent, PlannerContext, QueryFilter, SemanticModel } from '../../platform/types.ts';
import { TODAY, fixtureProfile, plannerContext } from './planner-fixture.ts';

// ------------------------------------------------------------------------------------------------ helpers

type Want = Partial<Intent>;
/** A whole Intent from the parts that matter: anything left out is empty, and the kind is 'result'. */
const intent = (want: Want): Intent => ({ kind: 'result', measures: [], dimensions: [], filters: [], unmatched: [], ...want });
const only = (dimension: string, ...values: string[]): QueryFilter => ({ dimension, op: 'in', values });
const not = (dimension: string, ...values: string[]): QueryFilter => ({ dimension, op: 'not in', values });
const span = (from: string, to: string = from) => ({ from, to });
const by = (grain: Grain, range?: { from?: string; to?: string }) => ({ grain, ...(range ?? {}) });

const m = (...measures: string[]): Want => ({ measures });
const drivers = (measures: string[], now: [string, string], then: [string, string], more: Want = {}): Want => ({
  kind: 'drivers', measures, time: span(...now), against: span(...then), ...more,
});
const meaning = (subject: string, isMeasure = true): Want => ({ kind: 'definition', subject, measures: isMeasure ? [subject] : [] });
const lineage = (subject: string): Want => ({ kind: 'lineage', subject, measures: [subject] });

// The test project opens on Tuesday 31 March 2026.
const D = {
  today: span('2026-03-31'),
  yesterday: span('2026-03-30'),
  thisWeek: span('2026-03-30', '2026-03-31'),
  lastWeek: span('2026-03-23', '2026-03-29'),
  thisMonth: span('2026-03-01', '2026-03-31'),
  lastMonth: span('2026-02-01', '2026-02-28'),
  thisQuarter: span('2026-01-01', '2026-03-31'),
  lastQuarter: span('2025-10-01', '2025-12-31'),
  thisYear: span('2026-01-01', '2026-03-31'),
  lastYear: span('2025-01-01', '2025-12-31'),
  q1of2025: span('2025-01-01', '2025-03-31'),
};

type Case = [question: string, want: Want];

function check(cases: Case[], context: PlannerContext = plannerContext()): void {
  const wrong: string[] = [];
  for (const [question, want] of cases) {
    const got = keywordPlanner.plan(question, context);
    try {
      assert.deepStrictEqual(got, intent(want));
    } catch {
      wrong.push(`"${question}"\n   got  ${JSON.stringify(got)}\n   want ${JSON.stringify(intent(want))}`);
    }
  }
  assert.equal(wrong.length, 0, `${wrong.length} of ${cases.length} questions read wrongly:\n${wrong.join('\n')}`);
}

/** Questions asked one after another, each one planned with the reading of the one before. */
function conversation(turns: Case[], today: string = TODAY): void {
  let previous: Intent | undefined;
  const wrong: string[] = [];
  for (const [question, want] of turns) {
    const got = keywordPlanner.plan(question, { ...plannerContext(today), previous });
    try {
      assert.deepStrictEqual(got, intent(want));
    } catch {
      wrong.push(`"${question}"\n   got  ${JSON.stringify(got)}\n   want ${JSON.stringify(intent(want))}`);
    }
    previous = got;
  }
  assert.equal(wrong.length, 0, `${wrong.length} of ${turns.length} turns read wrongly:\n${wrong.join('\n')}`);
}

const TABLE: Record<string, Case[]> = {};
const CONVERSATIONS: Record<string, Case[]> = {};

// ------------------------------------------------------------------------------------------------ measures

TABLE['measures by name, label, synonym and glossary term'] = [
  ['revenue', m('revenue')],
  ['Revenue?', m('revenue')],
  ['REVENUE', m('revenue')],
  ['sales', m('revenue')],
  ['turnover', m('revenue')],
  ['income', m('revenue')],
  ['takings', m('revenue')],
  ['net sales', m('revenue')],
  ['cost of goods', m('cost')],
  ['cogs', m('cost')],
  ['cost of sales', m('cost')],
  ['cost', m('cost')],
  ['gross margin', m('gross_margin')],
  ['margin', m('gross_margin')],
  ['gross profit', m('gross_margin')],
  ['margin %', m('margin_pct')],
  ['margin percent', m('margin_pct')],
  ['margin rate', m('margin_pct')],
  ['margin pct', m('margin_pct')],
  ['margin_pct', m('margin_pct')],
  ['avg_order_value by order_status', { measures: ['avg_order_value'], dimensions: ['order_status'] }],
  ['orders', m('orders')],
  ['order count', m('orders')],
  ['number of orders', m('orders')],
  ['sales orders', m('orders')],
  ['units', m('units')],
  ['units sold', m('units')],
  ['quantity', m('units')],
  ['volume', m('units')],
  ['average order value', m('avg_order_value')],
  ['avg order value', m('avg_order_value')],
  ['aov', m('avg_order_value')],
  ['basket size', m('avg_order_value')],
  ['returned revenue', m('returned_revenue')],
  ['returns', m('returned_revenue')],
  ['refunds', m('returned_revenue')],
  ['goods returned', m('returned_revenue')],
  ['customers', m('customers')],
  ['active customers', m('customers')],
  ['buyers', m('customers')],
  ['active accounts', m('customers')],
  ['ordering customers', m('customers')],
  ['stock on hand', m('stock_on_hand')],
  ['inventory', m('stock_on_hand')],
  ['stock level', m('stock_on_hand')],
  ['stock', m('stock_on_hand')],
  ['units on hand', m('stock_on_hand')],
  ['revenue to date', m('revenue_to_date')],
  ['cumulative revenue', m('revenue_to_date')],
  ['lifetime revenue', m('revenue_to_date')],
  ['net cash flow', m('net_flow')],
  ['cash flow', m('net_flow')],
  ['net cash', m('net_flow')],
  ['cash movement', m('net_flow')],
  ['irr', m('irr')],
  ['return on cash', m('irr')],
  ['Return on cash (IRR)', m('irr')],
  ['internal rate of return', m('irr')],
  ['rate of return', m('irr')],
];

TABLE['the longest name wins, and several measures can be asked for at once'] = [
  ['average order value by region', { measures: ['avg_order_value'], dimensions: ['region'] }],
  ['gross margin by segment', { measures: ['gross_margin'], dimensions: ['segment'] }],
  ['orders by order status', { measures: ['orders'], dimensions: ['order_status'] }],
  ['units on hand by category', { measures: ['stock_on_hand'], dimensions: ['category'] }],
  ['returned revenue by category', { measures: ['returned_revenue'], dimensions: ['category'] }],
  ['revenue and margin by region', { measures: ['revenue', 'gross_margin'], dimensions: ['region'] }],
  ['revenue, margin and units by category', { measures: ['revenue', 'gross_margin', 'units'], dimensions: ['category'] }],
  ['orders and average order value by month', { measures: ['orders', 'avg_order_value'], time: by('month') }],
  ['revenue cost margin', m('revenue', 'cost', 'gross_margin')],
  ['revenue vs margin', m('revenue', 'gross_margin')],
  ['revenue and sales', m('revenue')],
  ['gross margin and margin % by category', { measures: ['gross_margin', 'margin_pct'], dimensions: ['category'] }],
  ['revenue and customers by region', { measures: ['revenue', 'customers'], dimensions: ['region'] }],
  ['customers and revenue by region', { measures: ['customers', 'revenue'], dimensions: ['region'] }],
];

// ------------------------------------------------------------------------------------------------ dimensions

TABLE['dimensions after by, per, for each, across, split by, broken down by, or bare'] = [
  ['revenue by region', { measures: ['revenue'], dimensions: ['region'] }],
  ['revenue per customer', { measures: ['revenue'], dimensions: ['customer'] }],
  ['revenue for each category', { measures: ['revenue'], dimensions: ['category'] }],
  ['revenue for every product', { measures: ['revenue'], dimensions: ['product'] }],
  ['revenue across regions', { measures: ['revenue'], dimensions: ['region'] }],
  ['revenue split by segment', { measures: ['revenue'], dimensions: ['segment'] }],
  ['revenue broken down by product category', { measures: ['revenue'], dimensions: ['category'] }],
  ['revenue grouped by order status', { measures: ['revenue'], dimensions: ['order_status'] }],
  ['units region', { measures: ['units'], dimensions: ['region'] }],
  ['region revenue', { measures: ['revenue'], dimensions: ['region'] }],
  ['revenue by region and segment', { measures: ['revenue'], dimensions: ['region', 'segment'] }],
  ['revenue by region, segment and category', { measures: ['revenue'], dimensions: ['region', 'segment', 'category'] }],
  ['revenue by territory', { measures: ['revenue'], dimensions: ['region'] }],
  ['buyers by area', { measures: ['customers'], dimensions: ['region'] }],
  ['revenue by client', { measures: ['revenue'], dimensions: ['customer'] }],
  ['basket size by customer type', { measures: ['avg_order_value'], dimensions: ['segment'] }],
  ['refunds by sku', { measures: ['returned_revenue'], dimensions: ['product'] }],
  ['units by item', { measures: ['units'], dimensions: ['product'] }],
  ['cogs by range', { measures: ['cost'], dimensions: ['category'] }],
  ['orders by status', { measures: ['orders'], dimensions: ['order_status'] }],
  ['net cash flow by bank account', { measures: ['net_flow'], dimensions: ['account'] }],
  ['revenue for all regions', { measures: ['revenue'], dimensions: ['region'] }],
  ['customers by segment', { measures: ['customers'], dimensions: ['segment'] }],
  ['customer count by segment', { measures: ['customers'], dimensions: ['segment'] }],
  ['number of customers by region', { measures: ['customers'], dimensions: ['region'] }],
  ['revenue by customer', { measures: ['revenue'], dimensions: ['customer'] }],
];

// ------------------------------------------------------------------------------------------------ filters

TABLE["filters from the data's own values"] = [
  ['revenue in the North', { measures: ['revenue'], filters: [only('region', 'North')] }],
  ['revenue for Trade customers', { measures: ['revenue'], filters: [only('segment', 'Trade')] }],
  ['revenue for TRADE', { measures: ['revenue'], filters: [only('segment', 'Trade')] }],
  ['revenue for North and South', { measures: ['revenue'], filters: [only('region', 'North', 'South')] }],
  ['revenue in the south, east and west', { measures: ['revenue'], filters: [only('region', 'South', 'East', 'West')] }],
  ['revenue excluding Online', { measures: ['revenue'], filters: [not('segment', 'Online')] }],
  ['orders not returned', { measures: ['orders'], filters: [not('order_status', 'returned')] }],
  ['revenue for the North region', { measures: ['revenue'], filters: [only('region', 'North')] }],
  ['revenue where region is North', { measures: ['revenue'], filters: [only('region', 'North')] }],
  ['revenue for segment Trade', { measures: ['revenue'], filters: [only('segment', 'Trade')] }],
  ['revenue for the Trade segment', { measures: ['revenue'], filters: [only('segment', 'Trade')] }],
  ['revenue for the North region by segment', { measures: ['revenue'], dimensions: ['segment'], filters: [only('region', 'North')] }],
  ['revenue by region for North and South', { measures: ['revenue'], dimensions: ['region'], filters: [only('region', 'North', 'South')] }],
  ['revenue for Trade in the North', { measures: ['revenue'], filters: [only('segment', 'Trade'), only('region', 'North')] }],
  [
    'revenue for trade and retail customers in the north or south',
    { measures: ['revenue'], filters: [only('segment', 'Trade', 'Retail'), only('region', 'North', 'South')] },
  ],
  ['revenue except West', { measures: ['revenue'], filters: [not('region', 'West')] }],
  ['revenue without Online', { measures: ['revenue'], filters: [not('segment', 'Online')] }],
  ['revenue other than Trade', { measures: ['revenue'], filters: [not('segment', 'Trade')] }],
  ['revenue for non-trade customers', { measures: ['revenue'], filters: [not('segment', 'Trade')] }],
  ['revenue apart from the North', { measures: ['revenue'], filters: [not('region', 'North')] }],
  ['revenue outside the West', { measures: ['revenue'], filters: [not('region', 'West')] }],
  ["revenue that isn't Online", { measures: ['revenue'], filters: [not('segment', 'Online')] }],
  ['revenue excluding Online and Trade', { measures: ['revenue'], filters: [not('segment', 'Online', 'Trade')] }],
  ['revenue excluding the Online segment', { measures: ['revenue'], filters: [not('segment', 'Online')] }],
  ['revenue excluding Online in the North', { measures: ['revenue'], filters: [not('segment', 'Online'), only('region', 'North')] }],
  ['revenue for Trade not in the North', { measures: ['revenue'], filters: [only('segment', 'Trade'), not('region', 'North')] }],
  ['revenue from online not in the north', { measures: ['revenue'], filters: [only('segment', 'Online'), not('region', 'North')] }],
  ['returned orders by category', { measures: ['orders'], dimensions: ['category'], filters: [only('order_status', 'returned')] }],
  ['placed and shipped orders', { measures: ['orders'], filters: [only('order_status', 'placed', 'shipped')] }],
  ['revenue without returned lines', { measures: ['revenue'], filters: [not('order_status', 'returned')] }],
  ['stock on hand for hand tools', { measures: ['stock_on_hand'], filters: [only('category', 'Hand tools')] }],
  ['stock of paint and fixings', { measures: ['stock_on_hand'], filters: [only('category', 'Paint', 'Fixings')] }],
  ['units of hand tool', { measures: ['units'], filters: [only('category', 'Hand tools')] }],
  ['stock level of electrical', { measures: ['stock_on_hand'], filters: [only('category', 'Electrical')] }],
  ['net cash flow for the savings account', { measures: ['net_flow'], filters: [only('account', 'Savings')] }],
  ['cash flow in the tax reserve account by month', { measures: ['net_flow'], filters: [only('account', 'Tax reserve')], time: by('month') }],
  ['how many Trade customers do we have', { measures: ['customers'], filters: [only('segment', 'Trade')] }],
  ['revenue split by trade and retail', { measures: ['revenue'], dimensions: ['segment'], filters: [only('segment', 'Trade', 'Retail')] }],
  ['North vs South revenue', { measures: ['revenue'], dimensions: ['region'], filters: [only('region', 'North', 'South')] }],
  ['revenue in north compared to south', { measures: ['revenue'], dimensions: ['region'], filters: [only('region', 'North', 'South')] }],
  // Two values either side of "vs" are set side by side; it is not a comparison of periods.
  [
    'trade vs retail revenue last quarter',
    { measures: ['revenue'], dimensions: ['segment'], filters: [only('segment', 'Trade', 'Retail')], time: D.lastQuarter },
  ],
];

TABLE['customers and products by name, or by the leading words of a name'] = [
  ['revenue for Ushnax Joinery', { measures: ['revenue'], filters: [only('customer', 'Ushnax Joinery')] }],
  ['revenue for ushnax joinery last quarter', { measures: ['revenue'], filters: [only('customer', 'Ushnax Joinery')], time: D.lastQuarter }],
  ['revenue for Vosha', { measures: ['revenue'], filters: [only('customer', 'Vosha Online')] }],
  ['revenue for Vosha Online', { measures: ['revenue'], filters: [only('customer', 'Vosha Online')] }],
  ['revenue for zucid electrical', { measures: ['revenue'], filters: [only('customer', 'Zucid Electrical Services')] }],
  ['units sold of Shaush claw hammer by month', { measures: ['units'], filters: [only('product', 'Shaush claw hammer')], time: by('month') }],
  ['revenue for kacid extension', { measures: ['revenue'], filters: [only('product', 'Kacid extension lead 5m')] }],
  ['units of Ushfen floor paint 2.5L', { measures: ['units'], filters: [only('product', 'Ushfen floor paint 2.5L')] }],
  ['revenue for Ushnax Joinery and Lomdor Direct', { measures: ['revenue'], filters: [only('customer', 'Ushnax Joinery', 'Lomdor Direct')] }],
  // Two values start with "Zucid", a customer and a product, so the word alone is not read as either.
  ['revenue for zucid', { measures: ['revenue'], unmatched: ['zucid'] }],
  // "Electrical" is a category in its own right; "services" is the rest of several customers' names.
  ['revenue for electrical services', { measures: ['revenue'], filters: [only('category', 'Electrical')], unmatched: ['services'] }],
];

// ------------------------------------------------------------------------------------------------ time

const r = (range: { from?: string; to?: string }): Want => ({ measures: ['revenue'], time: range });

TABLE['time ranges relative to today'] = [
  ['revenue today', r(D.today)],
  ['revenue yesterday', r(D.yesterday)],
  ['revenue this week', r(D.thisWeek)],
  ['revenue last week', r(D.lastWeek)],
  ['revenue this month', r(D.thisMonth)],
  ['revenue last month', r(D.lastMonth)],
  ['revenue previous month', r(D.lastMonth)],
  ['revenue this quarter', r(D.thisQuarter)],
  ['revenue last quarter', r(D.lastQuarter)],
  ['revenue this year', r(D.thisYear)],
  ['revenue last year', r(D.lastYear)],
  ['revenue prior year', r(D.lastYear)],
  ['revenue last 6 months', r(span('2025-10-01', '2026-03-31'))],
  ['revenue past 90 days', r(span('2026-01-01', '2026-03-31'))],
  ['revenue last 7 days', r(span('2026-03-25', '2026-03-31'))],
  ['revenue last 4 weeks', r(span('2026-03-09', '2026-03-31'))],
  ['revenue last 2 quarters', r(span('2025-10-01', '2026-03-31'))],
  ['revenue last 2 years', r(span('2025-01-01', '2026-03-31'))],
  ['revenue over the last three months', r(span('2026-01-01', '2026-03-31'))],
  ['revenue trailing 12 months', r(span('2025-04-01', '2026-03-31'))],
  ['revenue year to date', r(D.thisYear)],
  ['revenue year-to-date', r(D.thisYear)],
  ['revenue ytd', r(D.thisYear)],
  ['revenue so far this year', r(D.thisYear)],
  ['revenue this year so far', r(D.thisYear)],
  ['revenue month to date', r(D.thisMonth)],
  ['revenue mtd', r(D.thisMonth)],
  ['revenue qtd', r(D.thisQuarter)],
  ['revenue for the month', r(D.thisMonth)],
  ['revenue in the quarter', r(D.thisQuarter)],
  ['revenue since the start of the year', r(D.thisYear)],
  ['revenue 3 months ago', r(span('2025-12-01', '2025-12-31'))],
  ['revenue a year ago', r(D.lastYear)],
  ['sales all time', m('revenue')],
  ['sales to date', m('revenue')],
];

TABLE['named years, quarters, months and days'] = [
  ['revenue in 2025', r(D.lastYear)],
  ['revenue 2025', r(D.lastYear)],
  ['revenue during 2025', r(D.lastYear)],
  ['revenue for the year 2025', r(D.lastYear)],
  ['revenue in 2027', r(span('2027-01-01', '2027-12-31'))],
  ['revenue q3 2025', r(span('2025-07-01', '2025-09-30'))],
  ['revenue 2025 q3', r(span('2025-07-01', '2025-09-30'))],
  ['revenue in Q3 of 2025', r(span('2025-07-01', '2025-09-30'))],
  ['revenue in the third quarter of 2025', r(span('2025-07-01', '2025-09-30'))],
  ['revenue in the last quarter of 2025', r(D.lastQuarter)],
  ['revenue q4', r(D.lastQuarter)],
  ['revenue q1', r(D.thisQuarter)],
  ['revenue q2', r(span('2025-04-01', '2025-06-30'))],
  ['revenue h1 2025', r(span('2025-01-01', '2025-06-30'))],
  ['revenue in the first half of 2025', r(span('2025-01-01', '2025-06-30'))],
  ['revenue in the second half of 2025', r(span('2025-07-01', '2025-12-31'))],
  ['revenue march 2026', r(D.thisMonth)],
  ['revenue in mar 2026', r(D.thisMonth)],
  ['revenue in March', r(D.thisMonth)],
  ['revenue in april', r(span('2025-04-01', '2025-04-30'))],
  ['revenue in december', r(span('2025-12-01', '2025-12-31'))],
  ['revenue in may', r(span('2025-05-01', '2025-05-31'))],
  ['revenue may 2025', r(span('2025-05-01', '2025-05-31'))],
  ['may I see revenue', m('revenue')],
  ['revenue in february 2024', r(span('2024-02-01', '2024-02-29'))],
  ['revenue last march', r(span('2025-03-01', '2025-03-31'))],
  ['revenue this march', r(D.thisMonth)],
  ['revenue in the month of february', r(D.lastMonth)],
  ['revenue on 15 march', r(span('2026-03-15'))],
  ['revenue on the 15th of march', r(span('2026-03-15'))],
  ['revenue on march 15 2026', r(span('2026-03-15'))],
  ['revenue on 2026-03-15', r(span('2026-03-15'))],
  ['revenue on 31 december', r(span('2025-12-31'))],
];

TABLE['since, between, until'] = [
  ['revenue since january', r(span('2026-01-01', '2026-03-31'))],
  ['revenue since 2025', r(span('2025-01-01', '2026-03-31'))],
  ['revenue since q3 2025', r(span('2025-07-01', '2026-03-31'))],
  ['revenue since last month', r(span('2026-02-01', '2026-03-31'))],
  ['revenue since november', r(span('2025-11-01', '2026-03-31'))],
  ['revenue since 15 january', r(span('2026-01-15', '2026-03-31'))],
  ['revenue from february', r(span('2026-02-01', '2026-03-31'))],
  ['revenue after january', r(span('2026-02-01', '2026-03-31'))],
  ['revenue between january and march', r(span('2026-01-01', '2026-03-31'))],
  ['revenue between january and march 2025', r(D.q1of2025)],
  ['revenue from january to march 2025', r(D.q1of2025)],
  ['revenue january to march', r(span('2026-01-01', '2026-03-31'))],
  ['revenue jan - mar 2025', r(D.q1of2025)],
  ['revenue between november and february', r(span('2025-11-01', '2026-02-28'))],
  ['revenue from november 2025 to february', r(span('2025-11-01', '2026-02-28'))],
  ['revenue between 2024 and 2025', r(span('2024-01-01', '2025-12-31'))],
  ['revenue between q1 and q2 2025', r(span('2025-01-01', '2025-06-30'))],
  ['revenue from 2025-01-01 to 2025-03-31', r(D.q1of2025)],
  ['revenue between 2025-01-10 and 2025-02-20', r(span('2025-01-10', '2025-02-20'))],
  ['revenue from 1 january 2025 to 31 march 2025', r(D.q1of2025)],
  ['revenue until yesterday', r({ to: '2026-03-30' })],
  ['revenue before 2026', r({ to: '2025-12-31' })],
  ['revenue up to february', r({ to: '2026-02-28' })],
  ['revenue in jan and feb', r(span('2026-01-01', '2026-02-28'))],
  ['revenue in 2024 and 2025', r(span('2024-01-01', '2025-12-31'))],
  // Said the wrong way round, a range is still a range.
  ['revenue between 2025 and 2024', r(span('2024-01-01', '2025-12-31'))],
  ['revenue from q3 2025 to q1 2025', r(span('2025-01-01', '2025-09-30'))],
  // Since a day that has not come: the period itself, never a range that runs backwards.
  ['revenue since 2027', r(span('2027-01-01', '2027-12-31'))],
  ['revenue after 2026', r(span('2027-01-01', '2027-01-01'))],
];

// ------------------------------------------------------------------------------------------------ grains

TABLE['grains'] = [
  ['revenue by month', { measures: ['revenue'], time: by('month') }],
  ['monthly revenue', { measures: ['revenue'], time: by('month') }],
  ['orders per quarter', { measures: ['orders'], time: by('quarter') }],
  ['weekly units', { measures: ['units'], time: by('week') }],
  ['revenue each year', { measures: ['revenue'], time: by('year') }],
  ['revenue every week', { measures: ['revenue'], time: by('week') }],
  ['revenue by day last week', { measures: ['revenue'], time: by('day', D.lastWeek) }],
  ['daily orders this week', { measures: ['orders'], time: by('day', D.thisWeek) }],
  ['revenue annually', { measures: ['revenue'], time: by('year') }],
  ['quarterly revenue by segment', { measures: ['revenue'], dimensions: ['segment'], time: by('quarter') }],
  ['revenue by month and region', { measures: ['revenue'], dimensions: ['region'], time: by('month') }],
  ['revenue per region per month', { measures: ['revenue'], dimensions: ['region'], time: by('month') }],
  ['revenue for each quarter in 2025', { measures: ['revenue'], time: by('quarter', D.lastYear) }],
  ['revenue year over year', { measures: ['revenue'], time: by('year') }],
  ['revenue month on month', { measures: ['revenue'], time: by('month') }],
  ['yoy revenue', { measures: ['revenue'], time: by('year') }],
  ['revenue over time', { measures: ['revenue'], time: by('month') }],
  ['margin trend', { measures: ['gross_margin'], time: by('month') }],
  ['revenue history', { measures: ['revenue'], time: by('month') }],
  ['revenue over time in 2025', { measures: ['revenue'], time: by('month', D.lastYear) }],
  ['revenue over the years', { measures: ['revenue'], time: by('year') }],
  // A trend over a month or less is by day, since by month it would be one point.
  ['revenue trend this month', { measures: ['revenue'], time: by('day', D.thisMonth) }],
  ['margin percentage from month to month', { measures: ['margin_pct'], time: by('month') }],
  // Asked with a grain, "is it up" wants the series, not a comparison of two periods.
  ['is revenue up month by month', { measures: ['revenue'], time: by('month') }],
  ['has stock on hand grown over time', { measures: ['stock_on_hand'], time: by('month') }],
  ['revenue past 2 weeks trend', { measures: ['revenue'], time: by('day', span('2026-03-23', '2026-03-31')) }],
  ['revenue last 12 months by month', { measures: ['revenue'], time: by('month', span('2025-04-01', '2026-03-31')) }],
  ['cumulative revenue by month', { measures: ['revenue_to_date'], time: by('month') }],
];

// ------------------------------------------------------------------------------------------------ ranking

TABLE['ranking'] = [
  ['top 5 customers by revenue', { measures: ['revenue'], dimensions: ['customer'], order: 'top', limit: 5 }],
  ['bottom 3 products by units', { measures: ['units'], dimensions: ['product'], order: 'bottom', limit: 3 }],
  ['top five products by revenue', { measures: ['revenue'], dimensions: ['product'], order: 'top', limit: 5 }],
  ['show me the 3 best products by margin', { measures: ['gross_margin'], dimensions: ['product'], order: 'top', limit: 3 }],
  ['5 biggest customers by revenue', { measures: ['revenue'], dimensions: ['customer'], order: 'top', limit: 5 }],
  ['top-10 customers by gross margin this year', { measures: ['gross_margin'], dimensions: ['customer'], time: D.thisYear, order: 'top', limit: 10 }],
  ['which region has the most revenue', { measures: ['revenue'], dimensions: ['region'], order: 'top', limit: 1 }],
  ['which regions have the lowest revenue', { measures: ['revenue'], dimensions: ['region'], order: 'bottom' }],
  ['best region for revenue', { measures: ['revenue'], dimensions: ['region'], order: 'top', limit: 1 }],
  ['worst region for revenue', { measures: ['revenue'], dimensions: ['region'], order: 'bottom', limit: 1 }],
  // Returns and cost are better when lower, so "worst" means the most and "best" the least.
  ['worst category for returns', { measures: ['returned_revenue'], dimensions: ['category'], order: 'top', limit: 1 }],
  ['best category for cost', { measures: ['cost'], dimensions: ['category'], order: 'bottom', limit: 1 }],
  ['highest revenue by region', { measures: ['revenue'], dimensions: ['region'], order: 'top' }],
  ['revenue by region highest first', { measures: ['revenue'], dimensions: ['region'], order: 'top' }],
  ['revenue by region, lowest first', { measures: ['revenue'], dimensions: ['region'], order: 'bottom' }],
  ['least revenue by segment', { measures: ['revenue'], dimensions: ['segment'], order: 'bottom' }],
  ['lowest margin category', { measures: ['gross_margin'], dimensions: ['category'], order: 'bottom', limit: 1 }],
  ['our biggest customer by revenue', { measures: ['revenue'], dimensions: ['customer'], order: 'top', limit: 1 }],
  ['biggest customers by revenue', { measures: ['revenue'], dimensions: ['customer'], order: 'top' }],
  ['which product category has the highest margin percent', { measures: ['margin_pct'], dimensions: ['category'], order: 'top', limit: 1 }],
  ['what was our best month for revenue', { measures: ['revenue'], time: by('month'), order: 'top', limit: 1 }],
  ['which month had the highest revenue in 2025', { measures: ['revenue'], time: by('month', D.lastYear), order: 'top', limit: 1 }],
  ['top 3 months for revenue', { measures: ['revenue'], time: by('month'), order: 'top', limit: 3 }],
  ['top 3 regions by revenue each quarter', { measures: ['revenue'], dimensions: ['region'], time: by('quarter'), order: 'top', limit: 3 }],
  ['revenue top 5', { measures: ['revenue'], order: 'top', limit: 5 }],
  ['top 1000 customers by revenue', { measures: ['revenue'], dimensions: ['customer'], order: 'top', limit: 1000 }],
  ['most recent revenue', m('revenue')],
];

// Every word that asks for one end of a list. "Best" and "worst" follow what is good news for the measure;
// the others mean the same end whatever the measure.
const RANK_WORDS: [word: string, order: 'top' | 'bottom', aware: boolean][] = [
  ['shortest', 'bottom', false], ['longest', 'top', false], ['fewest', 'bottom', false], ['least', 'bottom', false], ['most', 'top', false],
  ['smallest', 'bottom', false], ['largest', 'top', false], ['lowest', 'bottom', false], ['highest', 'top', false],
  ['best', 'top', true], ['worst', 'bottom', true], ['top', 'top', false], ['bottom', 'bottom', false],
];
const flipped = (order: 'top' | 'bottom'): 'top' | 'bottom' => (order === 'top' ? 'bottom' : 'top');
TABLE['every ranking word, for a measure where more is good and for one where less is'] = RANK_WORDS.flatMap(([word, order, aware]): Case[] => [
  [`${word} revenue by region`, { measures: ['revenue'], dimensions: ['region'], order }],
  [`which region has the ${word} revenue`, { measures: ['revenue'], dimensions: ['region'], order, limit: 1 }],
  // Returns are better when lower: "best" means the lowest, and only "best" and "worst" turn round.
  [`${word} returns by category`, { measures: ['returned_revenue'], dimensions: ['category'], order: aware ? flipped(order) : order }],
  [`${word} 3 products by units`, { measures: ['units'], dimensions: ['product'], order, limit: 3 }],
]);

// ------------------------------------------------------------------------------------------------ why

const FEB:[string, string] = ['2026-02-01', '2026-02-28'];
const JAN: [string, string] = ['2026-01-01', '2026-01-31'];
const Q1: [string, string] = ['2026-01-01', '2026-03-31'];
const Q4: [string, string] = ['2025-10-01', '2025-12-31'];
const Y25: [string, string] = ['2025-01-01', '2025-12-31'];
const Y24: [string, string] = ['2024-01-01', '2024-12-31'];

TABLE['why questions become drivers, with a period and the one before it'] = [
  ['why did revenue drop last month', drivers(['revenue'], FEB, JAN)],
  ['what drove the change in margin this quarter', drivers(['gross_margin'], Q1, Q4)],
  ['revenue this quarter vs last quarter', drivers(['revenue'], Q1, Q4)],
  ['revenue last quarter vs this quarter', drivers(['revenue'], Q1, Q4)],
  // With no period given: the last whole month against the one before.
  ['why is revenue down', drivers(['revenue'], FEB, JAN)],
  ['why did margin fall in 2025', drivers(['gross_margin'], Y25, Y24)],
  ['why did sales drop in the North last month', drivers(['revenue'], FEB, JAN, { filters: [only('region', 'North')] })],
  ['why did revenue change by region last quarter', drivers(['revenue'], Q4, ['2025-07-01', '2025-09-30'], { dimensions: ['region'] })],
  ['what caused the drop in orders in q3 2025', drivers(['orders'], ['2025-07-01', '2025-09-30'], ['2025-04-01', '2025-06-30'])],
  ["what's behind the fall in units this week", drivers(['units'], ['2026-03-30', '2026-03-31'], ['2026-03-23', '2026-03-24'])],
  ['how come returns are up this year', drivers(['returned_revenue'], Q1, ['2025-01-01', '2025-03-31'])],
  ['reasons for the change in revenue this year by segment', drivers(['revenue'], Q1, ['2025-01-01', '2025-03-31'], { dimensions: ['segment'] })],
  ['why did revenue drop today', drivers(['revenue'], ['2026-03-31', '2026-03-31'], ['2026-03-30', '2026-03-30'])],
  ['why did revenue drop over the last 6 months', drivers(['revenue'], ['2025-10-01', '2026-03-31'], ['2025-04-01', '2025-09-30'])],
  ['why did revenue drop between january and march', drivers(['revenue'], Q1, Q4)],
  ['did revenue fall last month', drivers(['revenue'], FEB, JAN)],
  ['is margin up this year', drivers(['gross_margin'], Q1, ['2025-01-01', '2025-03-31'])],
  ['what happened to margin in february', drivers(['gross_margin'], FEB, JAN)],
  ['explain the drop in revenue last month', drivers(['revenue'], FEB, JAN)],
  ['revenue 2025 vs 2024', drivers(['revenue'], Y25, Y24)],
  ['revenue 2024 versus 2025', drivers(['revenue'], Y25, Y24)],
  ['compare revenue 2025 to 2024', drivers(['revenue'], Y25, Y24)],
  ['revenue 2025 compared to 2024 by region', drivers(['revenue'], Y25, Y24, { dimensions: ['region'] })],
  ['how does revenue this month compare with last month', drivers(['revenue'], ['2026-03-01', '2026-03-31'], FEB)],
  ['revenue march vs february', drivers(['revenue'], ['2026-03-01', '2026-03-31'], FEB)],
  // A year said once is meant for both sides.
  ['revenue q1 vs q2 2025', drivers(['revenue'], ['2025-04-01', '2025-06-30'], ['2025-01-01', '2025-03-31'])],
  ['revenue march 2025 vs february', drivers(['revenue'], ['2025-03-01', '2025-03-31'], ['2025-02-01', '2025-02-28'])],
  // Against "last year" means the same stretch a year earlier, not the whole of last year.
  ['revenue vs last year', drivers(['revenue'], Q1, ['2025-01-01', '2025-03-31'])],
  ['is revenue higher than last year', drivers(['revenue'], Q1, ['2025-01-01', '2025-03-31'])],
  ['revenue this month compared to last year', drivers(['revenue'], ['2026-03-01', '2026-03-31'], ['2025-03-01', '2025-03-31'])],
  ['revenue last month vs the same month last year', drivers(['revenue'], FEB, ['2025-02-01', '2025-02-28'], { unmatched: ['month'] })],
  ['revenue for Trade in 2025 against 2024', drivers(['revenue'], Y25, Y24, { filters: [only('segment', 'Trade')] })],
  ['revenue last month versus the month before', drivers(['revenue'], FEB, JAN)],
  ['revenue last quarter vs the quarter before', drivers(['revenue'], Q4, ['2025-07-01', '2025-09-30'])],
  ['revenue this month vs the previous month', drivers(['revenue'], ['2026-03-01', '2026-03-31'], FEB)],
  ['revenue vs the year before', drivers(['revenue'], Q1, ['2025-01-01', '2025-03-31'])],
  // "Since" in a why question compares now with then, rather than asking about the whole stretch between.
  ['has revenue increased since last year', drivers(['revenue'], Q1, ['2025-01-01', '2025-03-31'])],
  ['why has margin fallen since january', drivers(['gross_margin'], ['2026-03-01', '2026-03-31'], JAN)],
  ['why has margin fallen since 2024', drivers(['gross_margin'], Q1, ['2024-01-01', '2024-03-31'])],
  // The year so far against a named year is the same stretch of that year.
  ['revenue this year vs 2024', drivers(['revenue'], Q1, ['2024-01-01', '2024-03-31'])],
  ['revenue 2026 vs 2024', drivers(['revenue'], ['2026-01-01', '2026-12-31'], Y24)],
];

// ------------------------------------------------------------------------------------------------ definitions and lineage

TABLE['definitions'] = [
  ['what is gross margin', meaning('gross_margin')],
  ['what does stock on hand mean', meaning('stock_on_hand')],
  ['define revenue', meaning('revenue')],
  ['definition of returns', meaning('returned_revenue')],
  ['what do we mean by active customer', meaning('customers')],
  ['what counts as an order', meaning('orders')],
  ['meaning of margin %', meaning('margin_pct')],
  ['what does aov stand for', meaning('avg_order_value')],
  ['explain gross margin', meaning('gross_margin')],
  ['describe net cash flow', meaning('net_flow')],
  ['what are returns', meaning('returned_revenue')],
  ['what is revenue', meaning('revenue')],
  ['What is revenue?', meaning('revenue')],
  ['how is revenue defined', meaning('revenue')],
  // "the" and "our" ask for the number, not the meaning.
  ['what is the revenue', m('revenue')],
  ['what is our revenue last month', { measures: ['revenue'], time: D.lastMonth }],
  ['what is revenue by region', { measures: ['revenue'], dimensions: ['region'] }],
  // Glossary terms that no measure stands behind.
  ['what is a trade customer', meaning('trade-customer', false)],
  ['what does trade customer mean', meaning('trade-customer', false)],
  ['what is the trade', meaning('trade-customer', false)],
  ['what is lead time', meaning('lead-time', false)],
  ['supplier lead time', meaning('lead-time', false)],
  ['lead time by product', meaning('lead-time', false)],
  ['where does lead time come from', meaning('lead-time', false)],
];

TABLE['lineage'] = [
  ['where does revenue come from', lineage('revenue')],
  ['how is margin calculated', lineage('gross_margin')],
  ['which sources feed stock on hand', lineage('stock_on_hand')],
  ['how is average order value worked out', lineage('avg_order_value')],
  ['what is net cash flow based on', lineage('net_flow')],
  ['what tables feed revenue', lineage('revenue')],
  ['where do returns come from', lineage('returned_revenue')],
  ['how do we calculate margin %', lineage('margin_pct')],
  ['lineage of units', lineage('units')],
  ['what goes into gross margin', lineage('gross_margin')],
  ['what is cost of goods made up of', lineage('cost')],
  ['source of the inventory figure', lineage('stock_on_hand')],
  ['how is the irr derived', lineage('irr')],
];

// ------------------------------------------------------------------------------------------------ typos and filler

TABLE['small typos'] = [
  ['show me reveune by regoin', { measures: ['revenue'], dimensions: ['region'] }],
  ['avarage order value by segmant', { measures: ['avg_order_value'], dimensions: ['segment'] }],
  ['revnue in the nroth', { measures: ['revenue'], filters: [only('region', 'North')] }],
  ['gross margn by catgory', { measures: ['gross_margin'], dimensions: ['category'] }],
  ['revenue by custmer', { measures: ['revenue'], dimensions: ['customer'] }],
  ['ordrs last month', { measures: ['orders'], time: D.lastMonth }],
  ['revenue for Trde', { measures: ['revenue'], filters: [only('segment', 'Trade')] }],
  ['units by prodcut', { measures: ['units'], dimensions: ['product'] }],
  ['stok by category', { measures: ['stock_on_hand'], dimensions: ['category'] }],
  ['revenue yesterdy', r(D.yesterday)],
  ['revenue exclduing Online', { measures: ['revenue'], filters: [not('segment', 'Online')] }],
  ['revenue in Febuary', r(D.lastMonth)],
  ['revenue last quater', r(D.lastQuarter)],
  ['revenue for Ushnax Joinry', { measures: ['revenue'], filters: [only('customer', 'Ushnax Joinery')] }],
  ['inventry by categories', { measures: ['stock_on_hand'], dimensions: ['category'] }],
  // Not mended: an ordinary word that happens to sit one letter from a value, and a word two edits out.
  ['revenue for worth', { measures: ['revenue'], unmatched: ['worth'] }],
  ['revenue by regin and sgmnt', { measures: ['revenue'], dimensions: ['region'], unmatched: ['sgmnt'] }],
  ['revenue in the detail', { measures: ['revenue'], unmatched: ['detail'] }],
  // One edit from "north" and from "month" alike, so it is read as neither.
  ['revenue for morth', { measures: ['revenue'], unmatched: ['morth'] }],
];

TABLE['filler words'] = [
  ['can you tell me how many orders we had last month please', { measures: ['orders'], time: D.lastMonth }],
  ["what's our revenue this year", { measures: ['revenue'], time: D.thisYear }],
  ['how much stock do we have', m('stock_on_hand')],
  ['hi, could you show me the total revenue for last quarter, thanks', { measures: ['revenue'], time: D.lastQuarter }],
  ['I would like to see units sold by product category', { measures: ['units'], dimensions: ['category'] }],
  ['give me a breakdown of sales by customer type for last quarter', { measures: ['revenue'], dimensions: ['segment'], time: D.lastQuarter }],
  ['how many customers do we have', m('customers')],
  ['how much revenue did we make in 2025', { measures: ['revenue'], time: D.lastYear }],
  ["what's the margin % like in the North", { measures: ['margin_pct'], filters: [only('region', 'North')] }],
  ['please list revenue per region', { measures: ['revenue'], dimensions: ['region'] }],
  ['how are sales doing', m('revenue')],
  ['what were total sales in the north region in q4 2025', { measures: ['revenue'], filters: [only('region', 'North')], time: D.lastQuarter }],
  ['Show me: revenue, by region!', { measures: ['revenue'], dimensions: ['region'] }],
];

// ------------------------------------------------------------------------------------------------ everything together

TABLE['combinations'] = [
  [
    'top 5 customers by revenue in the North last quarter',
    { measures: ['revenue'], dimensions: ['customer'], filters: [only('region', 'North')], time: D.lastQuarter, order: 'top', limit: 5 },
  ],
  ['monthly revenue for Trade customers in 2025', { measures: ['revenue'], filters: [only('segment', 'Trade')], time: by('month', D.lastYear) }],
  [
    'gross margin and margin % by category for Retail this year',
    { measures: ['gross_margin', 'margin_pct'], dimensions: ['category'], filters: [only('segment', 'Retail')], time: D.thisYear },
  ],
  ['how many orders did Vosha Online place in 2025', { measures: ['orders'], filters: [only('customer', 'Vosha Online')], time: D.lastYear, unmatched: ['place'] }],
  [
    'units sold by product for hand tools last 6 months top 3',
    { measures: ['units'], dimensions: ['product'], filters: [only('category', 'Hand tools')], time: span('2025-10-01', '2026-03-31'), order: 'top', limit: 3 },
  ],
  [
    'revenue by quarter for Trade and Retail excluding the West',
    { measures: ['revenue'], filters: [only('segment', 'Trade', 'Retail'), not('region', 'West')], time: by('quarter') },
  ],
  ['quarterly revenue by segment since 2025', { measures: ['revenue'], dimensions: ['segment'], time: by('quarter', span('2025-01-01', '2026-03-31')) }],
  ['net cash flow by account last month', { measures: ['net_flow'], dimensions: ['account'], time: D.lastMonth }],
  ['inventory by product category at the end of last month', { measures: ['stock_on_hand'], dimensions: ['category'], time: D.lastMonth }],
  [
    'bottom 3 categories by margin % excluding Online in 2025',
    { measures: ['margin_pct'], dimensions: ['category'], filters: [not('segment', 'Online')], time: D.lastYear, order: 'bottom', limit: 3 },
  ],
  [
    'average order value by segment for the North and South between january and march 2025 by month',
    { measures: ['avg_order_value'], dimensions: ['segment'], filters: [only('region', 'North', 'South')], time: by('month', D.q1of2025) },
  ],
  [
    'compare Trade and Retail revenue by month',
    { measures: ['revenue'], dimensions: ['segment'], filters: [only('segment', 'Trade', 'Retail')], time: by('month') },
  ],
  [
    'returns by category excluding Electrical last year lowest first',
    { measures: ['returned_revenue'], dimensions: ['category'], filters: [not('category', 'Electrical')], time: D.lastYear, order: 'bottom' },
  ],
  [
    'shipped orders last week by region',
    { measures: ['orders'], dimensions: ['region'], filters: [only('order_status', 'shipped')], time: D.lastWeek },
  ],
  [
    'revenue and units for paint in the east since november by week',
    { measures: ['revenue', 'units'], filters: [only('category', 'Paint'), only('region', 'East')], time: by('week', span('2025-11-01', '2026-03-31')) },
  ],
  [
    'which customer had the highest revenue in the South in q1',
    { measures: ['revenue'], dimensions: ['customer'], filters: [only('region', 'South')], time: D.thisQuarter, order: 'top', limit: 1 },
  ],
  [
    'weekly stock on hand for Shaush claw hammer this year',
    { measures: ['stock_on_hand'], filters: [only('product', 'Shaush claw hammer')], time: by('week', D.thisYear) },
  ],
];

// ------------------------------------------------------------------------------------------------ words that matched nothing

TABLE['a question it can answer in part says which words it left out'] = [
  ['revenue for Germany', { measures: ['revenue'], unmatched: ['germany'] }],
  ['revenue against target', { measures: ['revenue'], unmatched: ['target'] }],
  ['revenue excluding weekends', { measures: ['revenue'], unmatched: ['excluding', 'weekends'] }],
  ['revenue not', { measures: ['revenue'], unmatched: ['not'] }],
  ['sales growth by month', { measures: ['revenue'], time: by('month'), unmatched: ['growth'] }],
  ['revenue 5', { measures: ['revenue'], unmatched: ['5'] }],
  ['revenue month', { measures: ['revenue'], unmatched: ['month'] }],
  ['revenue in january and march', { measures: ['revenue'], time: span('2026-01-01', '2026-01-31'), unmatched: ['march'] }],
  ['how many customers ordered last month', { measures: ['customers'], time: D.lastMonth, unmatched: ['ordered'] }],
  ['light switch revenue', { measures: ['revenue'], unmatched: ['light', 'switch'] }],
];

TABLE['decline when no measure, term, dimension or value matched'] = [
  ['what is the weather tomorrow', { kind: 'decline', unmatched: ['weather', 'tomorrow'] }],
  ['asdf qwer', { kind: 'decline', unmatched: ['asdf', 'qwer'] }],
  ['tell me a joke', { kind: 'decline', unmatched: ['joke'] }],
  ['who is the ceo', { kind: 'decline', unmatched: ['ceo'] }],
  ['', { kind: 'decline' }],
  ['???', { kind: 'decline' }],
  ['hello', { kind: 'decline' }],
  ['last month', { kind: 'decline' }],
  ['top 5', { kind: 'decline' }],
  ['why', { kind: 'decline' }],
  ['what does that mean', { kind: 'decline' }],
  ['by month', { kind: 'decline' }],
  ['5', { kind: 'decline', unmatched: ['5'] }],
  ['write me a poem about spreadsheets', { kind: 'decline', unmatched: ['write', 'poem', 'spreadsheets'] }],
  ['DROP TABLE core.fact_order_line; --', { kind: 'decline', unmatched: ['drop', 'core', 'fact_order_line'] }],
];

// ------------------------------------------------------------------------------------------------ the tables, run

for (const [name, cases] of Object.entries(TABLE)) {
  test(`${name} (${cases.length})`, () => check(cases));
}

// ------------------------------------------------------------------------------------------------ clarify

const CLARIFY: [question: string, candidates: string[], more: Want][] = [
  // "cash" is part of two measures' names. A rate of return cannot be split by month, so only one is offered.
  ['cash by month', ['Net cash flow by month'], { unmatched: ['cash'] }],
  ['cash last year', ['Net cash flow, last year', 'Return on cash (IRR), last year'], { unmatched: ['cash'] }],
  ['rate by month', ['Margin % by month'], { unmatched: ['rate'] }],
  // Neither can be split by region, so both are offered and the semantic layer says why not.
  ['cash by region', ['Net cash flow by region', 'Return on cash (IRR) by region'], { dimensions: ['region'], unmatched: ['cash'] }],
  ['profit by region', ['Gross margin by region'], { dimensions: ['region'], unmatched: ['profit'] }],
  ['order value by region', ['Average order value by region'], { dimensions: ['region'] }],
  ['order value for Trade last quarter', ['Average order value, last quarter, Trade only'], { filters: [only('segment', 'Trade')] }],
  ['by region', ['Revenue by region', 'Gross margin by region', 'Margin % by region', 'Units sold by region'], { dimensions: ['region'] }],
  ['Trade', ['Revenue, Trade only', 'Gross margin, Trade only', 'Margin %, Trade only', 'Units sold, Trade only'], { filters: [only('segment', 'Trade')] }],
  [
    'top 5 customers',
    ['Revenue by customer, top 5', 'Gross margin by customer, top 5', 'Margin % by customer, top 5', 'Units sold by customer, top 5'],
    { dimensions: ['customer'] },
  ],
  [
    'best region',
    ['Revenue by region, top 1', 'Gross margin by region, top 1', 'Margin % by region, top 1', 'Units sold by region, top 1'],
    { dimensions: ['region'] },
  ],
  [
    'which customers bought the most',
    ['Revenue by customer, highest first', 'Gross margin by customer, highest first', 'Margin % by customer, highest first', 'Units sold by customer, highest first'],
    { dimensions: ['customer'] },
  ],
  // Only measures that can be split this way are offered: the bank accounts reach cash flow and nothing else.
  ['by account', ['Net cash flow by account', 'Return on cash (IRR) by account'], { dimensions: ['account'] }],
  ['Savings last month', ['Net cash flow, last month, Savings only', 'Return on cash (IRR), last month, Savings only'], { filters: [only('account', 'Savings')] }],
  [
    'paint by month',
    ['Revenue by month, Paint only', 'Gross margin by month, Paint only', 'Margin % by month, Paint only', 'Units sold by month, Paint only'],
    { filters: [only('category', 'Paint')] },
  ],
];

test(`clarify offers readings that can each be asked as they stand (${CLARIFY.length})`, () => {
  const context = plannerContext();
  for (const [question, candidates, more] of CLARIFY) {
    const got = keywordPlanner.plan(question, context);
    assert.deepStrictEqual(got, intent({ kind: 'clarify', candidates, ...more }), question);
    for (const candidate of candidates) {
      const again = keywordPlanner.plan(candidate, context);
      assert.ok(again.kind === 'result', `"${candidate}" (offered for "${question}") reads as ${again.kind}`);
      assert.deepEqual(again.unmatched, [], candidate);
      assert.equal(describeIntent(again, context), candidate, 'and says itself back the same way');
    }
  }
});

test('clarify when two measures share a name', () => {
  const base = plannerContext();
  const model = structuredClone(base.model);
  model.measures.find((x) => x.name === 'units')?.synonyms?.push('sales');
  const context = { ...base, model };
  assert.deepStrictEqual(
    keywordPlanner.plan('sales by region last month', context),
    intent({ kind: 'clarify', dimensions: ['region'], candidates: ['Revenue by region, last month', 'Units sold by region, last month'] }),
  );
  // The other measure in the question is kept in each reading, in the order it was asked.
  assert.deepStrictEqual(
    keywordPlanner.plan('orders and sales', context),
    intent({ kind: 'clarify', measures: ['orders'], candidates: ['Orders and revenue', 'Orders and units sold'] }),
  );
  // A longer name still wins outright.
  assert.deepStrictEqual(keywordPlanner.plan('net sales by region', context), intent({ measures: ['revenue'], dimensions: ['region'] }));
});

test('a value that belongs to two dimensions is settled by nearby words, by the measure, by the last question, or asked about', () => {
  const base = plannerContext();
  const profile = fixtureProfile();
  // A made-up clash: a product range called Online as well as the Online segment.
  profile.dimensions.category.values.push('Online');
  const context: PlannerContext = { ...base, profile };
  const plan = (question: string, previous?: Intent) => keywordPlanner.plan(question, { ...context, previous });

  assert.deepStrictEqual(
    plan('revenue for Online'),
    intent({ kind: 'clarify', measures: ['revenue'], candidates: ['Revenue, segment Online only', 'Revenue, category Online only'] }),
  );
  for (const candidate of ['Revenue, segment Online only', 'Revenue, category Online only']) {
    assert.equal(describeIntent(plan(candidate), context), candidate);
  }
  // Nearby words.
  assert.deepStrictEqual(plan('revenue for the Online segment'), intent({ measures: ['revenue'], filters: [only('segment', 'Online')] }));
  assert.deepStrictEqual(plan('revenue for category Online'), intent({ measures: ['revenue'], filters: [only('category', 'Online')] }));
  assert.deepStrictEqual(plan('revenue where the range is Online'), intent({ measures: ['revenue'], filters: [only('category', 'Online')] }));
  assert.deepStrictEqual(plan('revenue for Online customers'), intent({ measures: ['revenue'], filters: [only('segment', 'Online')] }));
  assert.deepStrictEqual(plan('revenue for Online products'), intent({ measures: ['revenue'], filters: [only('category', 'Online')] }));
  assert.deepStrictEqual(plan('revenue excluding the Online segment'), intent({ measures: ['revenue'], filters: [not('segment', 'Online')] }));
  // The measure: stock is not held by segment.
  assert.deepStrictEqual(plan('stock on hand for Online'), intent({ measures: ['stock_on_hand'], filters: [only('category', 'Online')] }));
  // The last question.
  const before = plan('revenue by category');
  assert.deepStrictEqual(plan('just Online', before), intent({ measures: ['revenue'], dimensions: ['category'], filters: [only('category', 'Online')] }));
  // Nothing to go on.
  assert.deepStrictEqual(
    plan('Online'),
    intent({
      kind: 'clarify',
      candidates: ['Revenue, segment Online only', 'Gross margin, segment Online only', 'Revenue, category Online only', 'Gross margin, category Online only'],
    }),
  );
});

test('the leading words of a name are enough only when they could be nothing else', () => {
  const base = plannerContext();
  const profile = fixtureProfile();
  profile.dimensions.customer.values.push('Arc Robotics', 'Daily Bread Bakery', 'Average Joe Hardware', 'North Quay Builders', 'Quay Street Paints');
  const context: PlannerContext = { ...base, profile };
  const plan = (question: string) => keywordPlanner.plan(question, context);

  assert.deepStrictEqual(plan('revenue for arc'), intent({ measures: ['revenue'], filters: [only('customer', 'Arc Robotics')] }));
  assert.deepStrictEqual(plan('revenue for daily bread'), intent({ measures: ['revenue'], filters: [only('customer', 'Daily Bread Bakery')] }));
  // "daily" has a job of its own, and "average" is part of a measure's name.
  assert.deepStrictEqual(plan('daily revenue'), intent({ measures: ['revenue'], time: by('day') }));
  assert.deepStrictEqual(plan('average revenue'), intent({ measures: ['revenue'], unmatched: ['average'] }));
  assert.deepStrictEqual(plan('average order value'), intent({ measures: ['avg_order_value'] }));
  // A whole value beats the start of a longer one, and the longer one wins when more of it is typed.
  assert.deepStrictEqual(plan('revenue for north'), intent({ measures: ['revenue'], filters: [only('region', 'North')] }));
  assert.deepStrictEqual(plan('revenue for north quay'), intent({ measures: ['revenue'], filters: [only('customer', 'North Quay Builders')] }));
  // "quay" starts one name and sits inside another: only the start counts.
  assert.deepStrictEqual(plan('revenue for quay'), intent({ measures: ['revenue'], filters: [only('customer', 'Quay Street Paints')] }));
});

test('a value that is nothing but an everyday word is not read as a filter', () => {
  const base = plannerContext();
  const profile = fixtureProfile();
  profile.dimensions.segment.values.push('All', 'Top', 'Monthly');
  const context: PlannerContext = { ...base, profile };
  const plan = (question: string) => keywordPlanner.plan(question, context);
  assert.deepStrictEqual(plan('revenue for all segments'), intent({ measures: ['revenue'], dimensions: ['segment'] }));
  assert.deepStrictEqual(plan('top 5 customers by revenue'), intent({ measures: ['revenue'], dimensions: ['customer'], order: 'top', limit: 5 }));
  assert.deepStrictEqual(plan('top customers by revenue'), intent({ measures: ['revenue'], dimensions: ['customer'], order: 'top' }));
  assert.deepStrictEqual(plan('monthly revenue'), intent({ measures: ['revenue'], time: by('month') }));
});

// ------------------------------------------------------------------------------------------------ follow-ups

CONVERSATIONS['narrowing a result step by step'] = [
  ['revenue by segment last quarter', { measures: ['revenue'], dimensions: ['segment'], time: D.lastQuarter }],
  ['and by region?', { measures: ['revenue'], dimensions: ['region'], time: D.lastQuarter }],
  ['what about last year?', { measures: ['revenue'], dimensions: ['region'], time: D.lastYear }],
  ['just Trade', { measures: ['revenue'], dimensions: ['region'], filters: [only('segment', 'Trade')], time: D.lastYear }],
  ['top 5 only', { measures: ['revenue'], dimensions: ['region'], filters: [only('segment', 'Trade')], time: D.lastYear, order: 'top', limit: 5 }],
  ['why?', drivers(['revenue'], Y25, Y24, { dimensions: ['region'], filters: [only('segment', 'Trade')] })],
];

CONVERSATIONS['changing the measure, the filters and the grain'] = [
  ['revenue by region', { measures: ['revenue'], dimensions: ['region'] }],
  ['what about margin?', { measures: ['gross_margin'], dimensions: ['region'] }],
  ['and units?', { measures: ['gross_margin', 'units'], dimensions: ['region'] }],
  ['excluding Online', { measures: ['gross_margin', 'units'], dimensions: ['region'], filters: [not('segment', 'Online')] }],
  ['by month', { measures: ['gross_margin', 'units'], dimensions: ['region'], filters: [not('segment', 'Online')], time: by('month') }],
  [
    'what about the North?',
    { measures: ['gross_margin', 'units'], dimensions: ['region'], filters: [not('segment', 'Online'), only('region', 'North')], time: by('month') },
  ],
  ['all regions', { measures: ['gross_margin', 'units'], dimensions: ['region'], filters: [not('segment', 'Online')], time: by('month') }],
  ['same for orders', { measures: ['orders'], dimensions: ['region'], filters: [not('segment', 'Online')], time: by('month') }],
];

CONVERSATIONS['a ranking, then what it is and where it comes from'] = [
  ['top 5 customers by revenue in 2025', { measures: ['revenue'], dimensions: ['customer'], time: D.lastYear, order: 'top', limit: 5 }],
  ['and the bottom?', { measures: ['revenue'], dimensions: ['customer'], time: D.lastYear, order: 'bottom', limit: 5 }],
  ['bottom 10', { measures: ['revenue'], dimensions: ['customer'], time: D.lastYear, order: 'bottom', limit: 10 }],
  ['where does it come from?', lineage('revenue')],
  ['what does that mean?', meaning('revenue')],
  ['by region?', { measures: ['revenue'], dimensions: ['region'] }],
];

CONVERSATIONS['from a definition to numbers'] = [
  ['what is gross margin', meaning('gross_margin')],
  ['by region?', { measures: ['gross_margin'], dimensions: ['region'] }],
  ['last quarter', { measures: ['gross_margin'], dimensions: ['region'], time: D.lastQuarter }],
  ['only the North', { measures: ['gross_margin'], dimensions: ['region'], filters: [only('region', 'North')], time: D.lastQuarter }],
  ['how is it calculated?', lineage('gross_margin')],
];

CONVERSATIONS['a why question, followed up'] = [
  ['why did revenue drop last month', drivers(['revenue'], FEB, JAN)],
  ['by segment', drivers(['revenue'], FEB, JAN, { dimensions: ['segment'] })],
  ['what about this quarter?', drivers(['revenue'], Q1, Q4, { dimensions: ['segment'] })],
  ['what about margin', drivers(['gross_margin'], Q1, Q4, { dimensions: ['segment'] })],
  ['just the North', drivers(['gross_margin'], Q1, Q4, { dimensions: ['segment'], filters: [only('region', 'North')] })],
  // Asking for it over time turns it back into a plain result.
  ['by month', { measures: ['gross_margin'], dimensions: ['segment'], filters: [only('region', 'North')], time: by('month', D.thisQuarter) }],
];

CONVERSATIONS['a number, then why'] = [
  ['revenue last month', { measures: ['revenue'], time: D.lastMonth }],
  ['why', drivers(['revenue'], FEB, JAN)],
  ['also by region', drivers(['revenue'], FEB, JAN, { dimensions: ['region'] })],
  ['and by category too', drivers(['revenue'], FEB, JAN, { dimensions: ['region', 'category'] })],
];

CONVERSATIONS['swapping and lifting filters'] = [
  ['revenue for Trade in the North last quarter', { measures: ['revenue'], filters: [only('segment', 'Trade'), only('region', 'North')], time: D.lastQuarter }],
  ['Retail instead', { measures: ['revenue'], filters: [only('region', 'North'), only('segment', 'Retail')], time: D.lastQuarter }],
  [
    'not returned',
    { measures: ['revenue'], filters: [only('region', 'North'), only('segment', 'Retail'), not('order_status', 'returned')], time: D.lastQuarter },
  ],
  ['all time', { measures: ['revenue'], filters: [only('region', 'North'), only('segment', 'Retail'), not('order_status', 'returned')] }],
];

CONVERSATIONS['adding to a filter, and lifting them all'] = [
  ['revenue for Trade', { measures: ['revenue'], filters: [only('segment', 'Trade')] }],
  ['and Retail?', { measures: ['revenue'], filters: [only('segment', 'Trade', 'Retail')] }],
  ['in the North', { measures: ['revenue'], filters: [only('segment', 'Trade', 'Retail'), only('region', 'North')] }],
  ['what about Online', { measures: ['revenue'], filters: [only('region', 'North'), only('segment', 'Online')] }],
  ['also the South', { measures: ['revenue'], filters: [only('region', 'North', 'South'), only('segment', 'Online')] }],
  ['excluding returned', { measures: ['revenue'], filters: [only('region', 'North', 'South'), only('segment', 'Online'), not('order_status', 'returned')] }],
  ['remove the filters', { measures: ['revenue'] }],
  ['by segment for the West', { measures: ['revenue'], dimensions: ['segment'], filters: [only('region', 'West')] }],
  ['all regions', { measures: ['revenue'], dimensions: ['region'] }],
];

CONVERSATIONS['changing the grain and the range'] = [
  ['orders by month in 2025', { measures: ['orders'], time: by('month', D.lastYear) }],
  ['weekly', { measures: ['orders'], time: by('week', D.lastYear) }],
  ['this year', { measures: ['orders'], time: by('week', D.thisYear) }],
  ['for Vosha', { measures: ['orders'], filters: [only('customer', 'Vosha Online')], time: by('week', D.thisYear) }],
  ['and for the year?', { measures: ['orders'], filters: [only('customer', 'Vosha Online')], time: by('week', D.thisYear) }],
];

CONVERSATIONS['a new question with a measure of its own starts afresh'] = [
  ['revenue by region last year', { measures: ['revenue'], dimensions: ['region'], time: D.lastYear }],
  ['margin by segment', { measures: ['gross_margin'], dimensions: ['segment'] }],
  ['how many orders last week', { measures: ['orders'], time: D.lastWeek }],
];

CONVERSATIONS['comparing with the last question'] = [
  ['revenue in 2025', { measures: ['revenue'], time: D.lastYear }],
  ['vs 2024', drivers(['revenue'], Y25, Y24)],
  ['revenue last month', { measures: ['revenue'], time: D.lastMonth }],
  ['vs the month before', drivers(['revenue'], FEB, JAN)],
  ['revenue in 2024', { measures: ['revenue'], time: span('2024-01-01', '2024-12-31') }],
  ['compared to 2025', drivers(['revenue'], Y25, Y24)],
];

CONVERSATIONS['why did it drop, after a breakdown'] = [
  ['margin by category this quarter', { measures: ['gross_margin'], dimensions: ['category'], time: D.thisQuarter }],
  ['why did it drop?', drivers(['gross_margin'], Q1, Q4, { dimensions: ['category'] })],
];

CONVERSATIONS['ordering what is already there'] = [
  ['stock by category', { measures: ['stock_on_hand'], dimensions: ['category'] }],
  ['which is the highest?', { measures: ['stock_on_hand'], dimensions: ['category'], order: 'top' }],
  ['top 2', { measures: ['stock_on_hand'], dimensions: ['category'], order: 'top', limit: 2 }],
];

CONVERSATIONS['nothing to build on after a decline'] = [
  ['tell me a joke', { kind: 'decline', unmatched: ['joke'] }],
  ['last month', { kind: 'decline' }],
  ['why?', { kind: 'decline' }],
];

for (const [name, turns] of Object.entries(CONVERSATIONS)) {
  test(`follow-ups: ${name} (${turns.length})`, () => conversation(turns));
}

// ------------------------------------------------------------------------------------------------ other days

test('the same words on other days', () => {
  // A Saturday in the middle of a month and a quarter.
  check(
    [
      ['revenue this week', r(span('2026-02-09', '2026-02-14'))],
      ['revenue last week', r(span('2026-02-02', '2026-02-08'))],
      ['revenue this month', r(span('2026-02-01', '2026-02-14'))],
      ['revenue this quarter', r(span('2026-01-01', '2026-02-14'))],
      ['revenue last quarter', r(D.lastQuarter)],
      ['revenue last 6 months', r(span('2025-09-01', '2026-02-14'))],
      ['revenue in march', r(span('2025-03-01', '2025-03-31'))],
      ['revenue in february', r(span('2026-02-01', '2026-02-28'))],
      ['revenue q1', r(span('2026-01-01', '2026-03-31'))],
      ['revenue q2', r(span('2025-04-01', '2025-06-30'))],
      ['revenue since december', r(span('2025-12-01', '2026-02-14'))],
      ['revenue between november and february', r(span('2025-11-01', '2026-02-28'))],
      ['revenue last march', r(span('2025-03-01', '2025-03-31'))],
      ['revenue on 20 february', r(span('2025-02-20'))],
      // So far this month against the same days of last month.
      ['why did revenue drop this month', drivers(['revenue'], ['2026-02-01', '2026-02-14'], ['2026-01-01', '2026-01-14'])],
      ['revenue this quarter vs last quarter', drivers(['revenue'], ['2026-01-01', '2026-02-14'], ['2025-10-01', '2025-11-14'])],
      ['revenue this year vs last year', drivers(['revenue'], ['2026-01-01', '2026-02-14'], ['2025-01-01', '2025-02-14'])],
      ['why did revenue drop', drivers(['revenue'], ['2026-01-01', '2026-01-31'], ['2025-12-01', '2025-12-31'])],
      // A year so far against a quarter is taken as said: there is no like-for-like quarter of a year.
      ['revenue this year vs last quarter', drivers(['revenue'], ['2026-01-01', '2026-02-14'], ['2025-10-01', '2025-12-31'])],
      ['revenue this month vs last year', drivers(['revenue'], ['2026-02-01', '2026-02-14'], ['2025-02-01', '2025-02-14'])],
      ['why has revenue dropped since january', drivers(['revenue'], ['2026-02-01', '2026-02-14'], ['2026-01-01', '2026-01-14'])],
      ['revenue this quarter vs q3 2025', drivers(['revenue'], ['2026-01-01', '2026-02-14'], ['2025-07-01', '2025-08-14'])],
      ['revenue this month vs the month before', drivers(['revenue'], ['2026-02-01', '2026-02-14'], ['2026-01-01', '2026-01-14'])],
      ['the month before', { kind: 'decline', unmatched: ['month', 'before'] }],
      ['revenue trend this month', { measures: ['revenue'], time: by('day', span('2026-02-01', '2026-02-14')) }],
    ],
    plannerContext('2026-02-14'),
  );
  // The last day of February in a leap year.
  check(
    [
      ['revenue last year', r(span('2023-01-01', '2023-12-31'))],
      ['revenue this month', r(span('2024-02-01', '2024-02-29'))],
      ['why did revenue drop this month', drivers(['revenue'], ['2024-02-01', '2024-02-29'], ['2024-01-01', '2024-01-31'])],
      ['revenue vs last year', drivers(['revenue'], ['2024-01-01', '2024-02-29'], ['2023-01-01', '2023-02-28'])],
      ['revenue in february', r(span('2024-02-01', '2024-02-29'))],
    ],
    plannerContext('2024-02-29'),
  );
  // New Year's Day, a Thursday.
  check(
    [
      ['revenue last month', r(span('2025-12-01', '2025-12-31'))],
      ['revenue last quarter', r(D.lastQuarter)],
      ['revenue ytd', r(span('2026-01-01'))],
      ['revenue this week', r(span('2025-12-29', '2026-01-01'))],
      ['revenue in december', r(span('2025-12-01', '2025-12-31'))],
      ['revenue in january', r(span('2026-01-01', '2026-01-31'))],
      ['revenue last 3 months', r(span('2025-11-01', '2026-01-01'))],
    ],
    plannerContext('2026-01-01'),
  );
});

// ------------------------------------------------------------------------------------------------ smaller pieces

test('resolveTime reads a whole phrase or nothing', () => {
  assert.deepEqual(resolveTime('last quarter', TODAY), D.lastQuarter);
  assert.deepEqual(resolveTime('in the last quarter', TODAY), D.lastQuarter);
  assert.deepEqual(resolveTime('for the month', TODAY), D.thisMonth);
  assert.deepEqual(resolveTime('Q3 2025', TODAY), span('2025-07-01', '2025-09-30'));
  assert.deepEqual(resolveTime('since January', TODAY), span('2026-01-01', '2026-03-31'));
  assert.deepEqual(resolveTime('until 15 March 2026', TODAY), { to: '2026-03-15' });
  assert.deepEqual(resolveTime('all time', TODAY), {});
  assert.equal(resolveTime('last quarter please', TODAY), undefined);
  assert.equal(resolveTime('revenue', TODAY), undefined);
  assert.equal(resolveTime('', TODAY), undefined);
  assert.equal(resolveTime('30 february 2026', TODAY), undefined, 'not a real day');
});

test('describeIntent says an intent in one plain line', () => {
  const context = plannerContext();
  const say = (question: string, previous?: Intent) => describeIntent(keywordPlanner.plan(question, { ...context, previous }), context);
  assert.equal(say('revenue by region for Trade last quarter'), 'Revenue by region, last quarter, Trade only');
  assert.equal(say('top 5 customers by sales in 2025'), 'Revenue by customer, last year, top 5');
  assert.equal(say('revenue and margin by month for north and south excluding online'), 'Revenue and gross margin by month, North and South only, excluding Online');
  assert.equal(say('irr'), 'Return on cash (IRR)');
  assert.equal(say('why did revenue drop last month'), 'Why revenue changed, February 2026 against January 2026');
  assert.equal(say('revenue 2025 vs 2024 by region for trade'), 'Why revenue changed, 2025 against 2024, by region, Trade only');
  assert.equal(say('what is gross margin'), 'What gross margin means');
  assert.equal(say('what is a trade customer'), 'What trade customer means');
  assert.equal(say('how is margin % calculated'), 'Where margin % comes from');
  assert.equal(say('revenue between 2025-01-10 and 2025-02-20'), 'Revenue, 10 January 2025 to 20 February 2025');
  assert.equal(say('revenue until yesterday'), 'Revenue, until 30 March 2026');
  assert.equal(say('revenue last 6 months'), 'Revenue, last 6 months');
  assert.equal(say('cash last year'), 'Could mean: Net cash flow, last year / Return on cash (IRR), last year');
  assert.equal(say('what is the weather tomorrow'), 'Nothing I can answer. Not recognised: weather, tomorrow');
  assert.equal(say(''), 'Nothing I can answer');
});

test('readQuestion shows what each part matched and what was mended', () => {
  const context = plannerContext();
  const read = readQuestion('Show me reveune by regoin for Trade last quarter, top 5', context);
  assert.deepStrictEqual(read.intent, keywordPlanner.plan('Show me reveune by regoin for Trade last quarter, top 5', context));
  assert.deepStrictEqual(read.corrected, [
    { from: 'reveune', to: 'revenue' },
    { from: 'regoin', to: 'region' },
  ]);
  assert.deepStrictEqual(read.matches, [
    { text: 'reveune', as: 'measure', name: 'revenue' },
    { text: 'regoin', as: 'dimension', name: 'region' },
    { text: 'Trade', as: 'value', name: 'segment=Trade' },
    { text: 'last quarter', as: 'time', name: '2025-10-01..2025-12-31' },
    { text: 'top 5', as: 'ranking', name: 'top 5' },
  ]);
  assert.deepStrictEqual(readQuestion('margin by month', context).matches, [
    { text: 'margin', as: 'measure', name: 'gross_margin' },
    { text: 'month', as: 'grain', name: 'month' },
  ]);
});

test('matching is by whole word, never inside a word', () => {
  const context = plannerContext();
  // "north" inside "northern", "units" inside "reunits", "paint" inside "painting", "east" inside "least".
  for (const [question, unmatched] of [
    ['revenue for northernmost', ['northernmost']],
    ['reunits', ['reunits']],
    ['revenue for painting', ['painting']],
    ['salesforce', ['salesforce']],
    ['revenue in eastbourne', ['eastbourne']],
  ] as [string, string[]][]) {
    const got = keywordPlanner.plan(question, context);
    assert.deepEqual(got.unmatched, unmatched, question);
    assert.deepEqual(got.filters, [], question);
  }
});

test('the same question always gives the same intent, and planning changes nothing it was given', () => {
  const context = plannerContext();
  const previous = keywordPlanner.plan('revenue by region for Trade last year', context);
  const frozen = JSON.stringify({ context, previous });
  const first = keywordPlanner.plan('and by segment, excluding the North?', { ...context, previous });
  const second = keywordPlanner.plan('and by segment, excluding the North?', { ...context, previous });
  assert.deepStrictEqual(first, second);
  assert.deepStrictEqual(first, intent({ measures: ['revenue'], dimensions: ['segment'], filters: [only('segment', 'Trade'), not('region', 'North')], time: D.lastYear }));
  first.filters[0].values.push('Retail');
  assert.equal(JSON.stringify({ context, previous }), frozen, 'the previous intent is not shared with the new one');
  // The same for a follow-up that changes nothing but the period.
  const third = keywordPlanner.plan('last month', { ...context, previous });
  third.measures.push('units');
  third.dimensions.push('segment');
  third.filters[0].values.push('Online');
  assert.equal(JSON.stringify({ context, previous }), frozen);
  const why = keywordPlanner.plan('why?', { ...context, previous });
  why.dimensions.push('segment');
  (why.against as { from: string }).from = '1999-01-01';
  assert.equal(JSON.stringify({ context, previous }), frozen);
});

test('a profile that gains a value in place is read afresh', () => {
  const base = plannerContext();
  const profile = fixtureProfile();
  const context: PlannerContext = { ...base, profile };
  assert.deepStrictEqual(keywordPlanner.plan('revenue for Kestrel', context), intent({ measures: ['revenue'], unmatched: ['kestrel'] }));
  // The same object, with a customer added: what a second profiling run after a new day's load looks like.
  profile.dimensions.customer.values.push('Kestrel Yard Builders');
  assert.deepStrictEqual(
    keywordPlanner.plan('revenue for Kestrel', context),
    intent({ measures: ['revenue'], filters: [only('customer', 'Kestrel Yard Builders')] }),
  );
});

test('a question from the interviews, typed as it was asked, gets the reading written down for it', () => {
  const context = plannerContext();
  const answered = context.knowledge.questions.filter((q) => q.status === 'answered');
  assert.equal(answered.length, 12);
  for (const q of answered) {
    const want: Want = { measures: q.measures, dimensions: q.dimensions ?? [] };
    if (q.grain) want.time = by(q.grain);
    if (q.id === 'biggest-customers') want.order = 'top';
    // "Is stock creeping up over the year?": the written reading has the measure and the grain, the words have the year.
    if (q.id === 'stock-trend') want.time = by('month', D.thisYear);
    assert.deepStrictEqual(keywordPlanner.plan(q.question, context), intent(want), q.question);
    // Capitals, punctuation and filler make no difference. A previous question is not built on.
    const loose = `ok so ${q.question.toLowerCase().replace(/[?:,.]/g, ' ')} please`;
    assert.deepStrictEqual(keywordPlanner.plan(loose, { ...context, previous: keywordPlanner.plan('cost for Trade last year', context) }), intent(want), loose);
    assert.deepStrictEqual(readQuestion(q.question, context).matches, [{ text: q.question, as: 'question', name: q.id }]);
  }
  // Most of them are far too loosely worded to be read any other way.
  assert.deepStrictEqual(
    keywordPlanner.plan('Which regions are pulling their weight?', context),
    intent({ measures: ['revenue', 'customers'], dimensions: ['region'] }),
  );
  assert.deepStrictEqual(
    keywordPlanner.plan('Which regions are pulling their weight in the North?', context),
    intent({
      kind: 'clarify',
      dimensions: ['region'],
      filters: [only('region', 'North')],
      candidates: ['Revenue by region, North only', 'Gross margin by region, North only', 'Margin % by region, North only', 'Units sold by region, North only'],
      unmatched: ['pulling', 'weight'],
    }),
  );
  assert.deepStrictEqual(keywordPlanner.plan('Who are our biggest custmers?', context), intent({ measures: ['revenue'], dimensions: ['customer'], order: 'top' }));
  // Any other word in it and it is no longer that question: it is read in the ordinary way.
  assert.equal(keywordPlanner.plan('Who are our five biggest customers?', context).kind, 'clarify');

  // The two open questions have no reading to give: the data cannot answer them, and the planner does not pretend.
  for (const q of context.knowledge.questions.filter((x) => x.status === 'open')) {
    const got = keywordPlanner.plan(q.question, context);
    assert.ok(got.kind === 'clarify' || got.kind === 'decline', `${q.question} reads as ${got.kind}`);
  }
});

test('a question from the interviews keeps what its words say beyond the written reading', () => {
  const base = plannerContext();
  const written: BusinessQuestion[] = [
    { id: 'orders-this-year', question: 'How many orders have we had this year?', askedBy: 'owner', measures: ['orders'], grain: 'month', priority: 1, status: 'answered' },
    { id: 'north-buyers', question: 'Who buys the most in the North?', askedBy: 'owner', measures: ['revenue'], dimensions: ['customer'], priority: 1, status: 'answered' },
    { id: 'not-paint', question: 'What moves apart from Paint, week by week?', askedBy: 'warehouse', measures: ['units'], dimensions: ['product'], priority: 1, status: 'answered' },
    { id: 'cash-north', question: 'What is left in the bank for the North?', askedBy: 'finance', measures: ['net_flow'], dimensions: ['account'], priority: 1, status: 'answered' },
    { id: 'return-today', question: 'What does the cash earn, quarter by quarter?', askedBy: 'finance', measures: ['irr'], priority: 1, status: 'answered' },
  ];
  const context: PlannerContext = { ...base, knowledge: { ...base.knowledge, questions: [...base.knowledge.questions, ...written] } };
  const read = (question: string): Intent => keywordPlanner.plan(question, context);

  // The period is in the words and nowhere else. Before, only the written grain came through and this ran over all time.
  assert.deepStrictEqual(read('How many orders have we had this year?'), intent({ measures: ['orders'], time: by('month', D.thisYear) }));
  // A value to keep, and which end comes first.
  assert.deepStrictEqual(read('Who buys the most in the North?'), intent({ measures: ['revenue'], dimensions: ['customer'], filters: [only('region', 'North')], order: 'top' }));
  // A value to leave out, and a grain when none was written down.
  assert.deepStrictEqual(read('What moves apart from Paint, week by week?'), intent({ measures: ['units'], dimensions: ['product'], filters: [not('category', 'Paint')], time: by('week') }));
  // A value the written measure cannot be filtered by is left off, where it would otherwise sink the whole answer.
  assert.deepStrictEqual(read('What is left in the bank for the North?'), intent({ measures: ['net_flow'], dimensions: ['account'] }));
  // A rate of return has no value per period, so a grain in the words is not added to one.
  assert.deepStrictEqual(read('What does the cash earn, quarter by quarter?'), intent({ measures: ['irr'] }));
  // Naming every value a dimension has restricts nothing: no filter. Naming some of them does.
  assert.deepStrictEqual(read('Who is the money coming from: trade, retail or online?'), intent({ measures: ['revenue'], dimensions: ['segment'] }));
  // What the question is about stays as written, whatever its words would read as on their own.
  const alone: PlannerContext = { ...base, knowledge: { ...base.knowledge, questions: [] } };
  assert.deepStrictEqual(keywordPlanner.plan('What margin do we make on each range?', alone), intent({ measures: ['gross_margin'], dimensions: ['category'] }));
  assert.deepStrictEqual(read('What margin do we make on each range?'), intent({ measures: ['gross_margin', 'margin_pct'], dimensions: ['category'] }));
  assert.equal(keywordPlanner.plan('Is stock creeping up over the year?', alone).kind, 'drivers');
  assert.deepStrictEqual(read('Is stock creeping up over the year?'), intent({ measures: ['stock_on_hand'], time: by('month', D.thisYear) }));
});

// ------------------------------------------------------------------------------------------------ a word in two dimensions

test('a word that names two dimensions means the one every measure in the question can be split by', () => {
  const base = plannerContext();
  // "account" is the bank account, and here also what sales calls a customer. "kind" is a customer's segment or a product's category.
  const model: SemanticModel = {
    ...base.model,
    dimensions: base.model.dimensions.map((d) => {
      if (d.name === 'customer') return { ...d, synonyms: [...(d.synonyms ?? []), 'account'] };
      if (d.name === 'segment' || d.name === 'category') return { ...d, synonyms: [...(d.synonyms ?? []), 'kind'] };
      return d;
    }),
  };
  const context: PlannerContext = { ...base, model };
  const read = (question: string, previous?: Intent): Intent => keywordPlanner.plan(question, { ...context, previous });

  // Revenue reaches customers and not bank accounts; cash flow the other way round. Before, the first dimension
  // in the model was taken whatever the measure, and cash flow "by account" was declined.
  assert.deepStrictEqual(read('revenue by account'), intent({ measures: ['revenue'], dimensions: ['customer'] }));
  assert.deepStrictEqual(read('net cash flow by account'), intent({ measures: ['net_flow'], dimensions: ['account'] }));
  assert.deepStrictEqual(read('return on cash per account'), intent({ measures: ['irr'], dimensions: ['account'] }));
  assert.deepStrictEqual(read('top 3 accounts by revenue last year'), intent({ measures: ['revenue'], dimensions: ['customer'], time: D.lastYear, order: 'top', limit: 3 }));
  assert.deepStrictEqual(read('stock on hand by kind'), intent({ measures: ['stock_on_hand'], dimensions: ['category'] }));
  // Every measure has to reach it.
  assert.deepStrictEqual(read('revenue and stock on hand by kind'), intent({ measures: ['revenue', 'stock_on_hand'], dimensions: ['category'] }));
  // A follow-up goes by the measure of the question before.
  assert.deepStrictEqual(read('and by account?', read('net cash flow last year')), intent({ measures: ['net_flow'], dimensions: ['account'], time: D.lastYear }));
  assert.deepStrictEqual(read('and by account?', read('revenue last year')), intent({ measures: ['revenue'], dimensions: ['customer'], time: D.lastYear }));
  // The working shows the dimension that was meant.
  assert.deepStrictEqual(readQuestion('net cash flow by account', context).matches, [
    { text: 'net cash flow', as: 'measure', name: 'net_flow' },
    { text: 'account', as: 'dimension', name: 'account' },
  ]);

  // Revenue can be split by segment and by category alike: only then is it a question back.
  assert.deepStrictEqual(read('revenue by kind'), intent({ kind: 'clarify', measures: ['revenue'], dimensions: ['segment'], candidates: ['Revenue by segment', 'Revenue by category'] }));
  for (const choice of read('revenue by kind').candidates ?? []) assert.equal(read(choice).kind, 'result', choice);
  // When no measure reaches any of them, the first stands, and the answer can say why it cannot be done.
  assert.deepStrictEqual(read('revenue and net cash flow by account'), intent({ measures: ['revenue', 'net_flow'], dimensions: ['customer'] }));
  // With no measure at all, each dimension is offered with measures that fit it.
  const bare = read('by account');
  assert.equal(bare.kind, 'clarify');
  assert.ok(bare.candidates?.some((c) => / by customer$/.test(c)) && bare.candidates?.some((c) => / by account$/.test(c)), JSON.stringify(bare.candidates));

  // The word next to a value still only says what kind of thing the value is.
  assert.deepStrictEqual(read('revenue for account Ushnax Joinery'), intent({ measures: ['revenue'], filters: [only('customer', 'Ushnax Joinery')] }));
  assert.deepStrictEqual(read('net cash flow for the Savings account'), intent({ measures: ['net_flow'], filters: [only('account', 'Savings')] }));
});

// ------------------------------------------------------------------------------------------------ what it still gets wrong

/**
 * Questions a person would expect to work, that do not. Each is pinned to what the planner does today, so a
 * change that mends one shows up here and the question can move to the tables above.
 */
const MISSES: [question: string, wanted: string, got: Want][] = [
  ['what is the average revenue per order', 'average order value', { measures: ['revenue', 'orders'], unmatched: ['average'] }],
  ['revenue per order', 'average order value', { measures: ['revenue', 'orders'] }],
  ['how much did we sell last month', 'revenue last month: "sell" is not a synonym in the model', { kind: 'decline' }],
  ['revenue and profit by region', 'revenue and gross margin: "profit" alone is only part of a synonym', { measures: ['revenue'], dimensions: ['region'], unmatched: ['profit'] }],
  ['customers who have not ordered this year', 'cannot be answered, and should say so', { measures: ['customers'], time: D.thisYear, unmatched: ['not', 'ordered'] }],
  ['percentage of revenue from Trade', "Trade's share of revenue", { measures: ['revenue'], filters: [only('segment', 'Trade')], unmatched: ['percentage'] }],
  ['customers with revenue over 10000', 'a threshold on a measure', { measures: ['revenue'], unmatched: ['10000'] }],
  ['revenue in the first week of march', 'the first week of March', { measures: ['revenue'], time: D.thisMonth, unmatched: ['week'] }],
  ['revenue for customers who signed up in 2025', 'a filter on the sign-up date, not the order date', { measures: ['revenue'], time: D.lastYear, unmatched: ['signed', 'up'] }],
  ['which products are stuck', '"stuck" is a real word one letter from "stock", so it is read as stock', { measures: ['stock_on_hand'], dimensions: ['product'] }],
  [
    'revnu by region',
    'revenue by region: two letters are missing, and only one edit is mended',
    {
      kind: 'clarify',
      dimensions: ['region'],
      candidates: ['Revenue by region', 'Gross margin by region', 'Margin % by region', 'Units sold by region'],
      unmatched: ['revnu'],
    },
  ],
];

test(`known misses, pinned to what happens today (${MISSES.length})`, () => {
  const context = plannerContext();
  for (const [question, wanted, got] of MISSES) {
    assert.deepStrictEqual(keywordPlanner.plan(question, context), intent(got), `${question} (a person would want: ${wanted})`);
  }
});

test('a bare measure after another question starts afresh, where a person might mean "the same again for this"', () => {
  const context = plannerContext();
  const previous = keywordPlanner.plan('revenue by region last year', context);
  assert.deepStrictEqual(keywordPlanner.plan('margin?', { ...context, previous }), intent({ measures: ['gross_margin'] }));
  // Saying so works.
  assert.deepStrictEqual(
    keywordPlanner.plan('same for margin', { ...context, previous }),
    intent({ measures: ['gross_margin'], dimensions: ['region'], time: D.lastYear }),
  );
});

// ------------------------------------------------------------------------------------------------ property: random questions

// A calendar worked out with the JavaScript Date, to check the planner's own date arithmetic against.
const utc = (day: string): Date => new Date(`${day}T00:00:00Z`);
const iso = (date: Date): string => date.toISOString().slice(0, 10);
const shift = (day: string, days: number): string => iso(new Date(utc(day).getTime() + days * 86400000));
const ymd = (y: number, month: number, d: number): string => iso(new Date(Date.UTC(y, month - 1, d)));
const monthEnd = (y: number, month: number): string => iso(new Date(Date.UTC(y, month, 0)));
const parts = (day: string) => ({ y: Number(day.slice(0, 4)), month: Number(day.slice(5, 7)), d: Number(day.slice(8, 10)) });
const weekStart = (day: string): string => shift(day, -((utc(day).getUTCDay() + 6) % 7));
const quarterOf = (month: number): number => Math.floor((month - 1) / 3) + 1;

interface TimeChoice {
  text: string;
  range?: (today: string) => { from: string; to: string };
  grain?: Grain;
}

const TIME_CHOICES: TimeChoice[] = [
  { text: 'today', range: (t) => span(t) },
  { text: 'yesterday', range: (t) => span(shift(t, -1)) },
  { text: 'this week', range: (t) => span(weekStart(t), t) },
  { text: 'last week', range: (t) => span(shift(weekStart(t), -7), shift(weekStart(t), -1)) },
  { text: 'this month', range: (t) => span(ymd(parts(t).y, parts(t).month, 1), t) },
  { text: 'last month', range: (t) => { const { y, month } = parts(t); return span(ymd(y, month - 1, 1), monthEnd(y, month - 1)); } },
  { text: 'this quarter', range: (t) => { const { y, month } = parts(t); return span(ymd(y, (quarterOf(month) - 1) * 3 + 1, 1), t); } },
  { text: 'last quarter', range: (t) => { const { y, month } = parts(t); const q = quarterOf(month) - 1; return span(ymd(y, (q - 1) * 3 + 1, 1), monthEnd(y, q * 3)); } },
  { text: 'this year', range: (t) => span(ymd(parts(t).y, 1, 1), t) },
  { text: 'year to date', range: (t) => span(ymd(parts(t).y, 1, 1), t) },
  { text: 'last year', range: (t) => span(ymd(parts(t).y - 1, 1, 1), ymd(parts(t).y - 1, 12, 31)) },
  { text: 'in the last 6 months', range: (t) => { const { y, month } = parts(t); return span(ymd(y, month - 5, 1), t); } },
  { text: 'over the past 90 days', range: (t) => span(shift(t, -89), t) },
  { text: 'in 2025', range: () => span('2025-01-01', '2025-12-31') },
  { text: 'in q3 2025', range: () => span('2025-07-01', '2025-09-30') },
  { text: 'in march 2026', range: () => span('2026-03-01', '2026-03-31') },
  { text: 'in may 2025', range: () => span('2025-05-01', '2025-05-31') },
  { text: 'since 2025', range: (t) => (t >= '2025-01-01' ? span('2025-01-01', t) : span('2025-01-01', '2025-12-31')) },
  { text: 'between 2025-02-03 and 2025-04-05', range: () => span('2025-02-03', '2025-04-05') },
  { text: 'from january 2025 to march 2025', range: () => span('2025-01-01', '2025-03-31') },
  { text: 'monthly', grain: 'month' },
  { text: 'by quarter', grain: 'quarter' },
  { text: 'per week in 2025', grain: 'week', range: () => span('2025-01-01', '2025-12-31') },
  { text: 'each year', grain: 'year' },
];

const DIMENSION_MARKERS = ['by', 'per', 'for each', 'across', 'split by', 'broken down by'];
const FILTER_SHAPES: [template: string, op: 'in' | 'not in'][] = [
  ['for {v}', 'in'],
  ['in {v}', 'in'],
  ['{v} only', 'in'],
  ['excluding {v}', 'not in'],
  ['not {v}', 'not in'],
  ['without {v}', 'not in'],
];
const RANK_SHAPES: [text: string, order: 'top' | 'bottom', limit: number | undefined][] = [
  ['top 5', 'top', 5],
  ['bottom 3', 'bottom', 3],
  ['top ten', 'top', 10],
  ['highest first', 'top', undefined],
  ['lowest first', 'bottom', undefined],
];

/** The words a model and glossary give a measure, or a dimension. */
function phrasesOf(context: PlannerContext, kind: 'measure' | 'dimension', name: string): string[] {
  if (kind === 'dimension') {
    const d = context.model.dimensions.find((x) => x.name === name);
    return d ? [d.name.replace(/_/g, ' '), d.label, ...(d.synonyms ?? [])] : [];
  }
  const found = context.model.measures.find((x) => x.name === name);
  if (!found) return [];
  const glossary = context.knowledge.glossary.filter((t) => t.measure === name).flatMap((t) => [t.term, ...(t.aliases ?? [])]);
  return [found.name.replace(/_/g, ' '), found.label, ...(found.synonyms ?? []), ...glossary];
}

function plural(phrase: string): string {
  if (phrase.endsWith('y')) return phrase.slice(0, -1) + 'ies';
  if (phrase.endsWith('s')) return phrase + 'es';
  return phrase + 's';
}

test('property: a random measure, dimension, filter, time phrase and ranking, said several ways, are read back exactly', () => {
  const random = rng(31032026);
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
  const maybe = <T>(list: T[], chance: number): T | undefined => (random() < chance ? pick(list) : undefined);
  const days = ['2026-03-31', '2026-02-14', '2025-12-31', '2026-01-01', '2024-02-29', '2025-07-17', '2026-05-04', '2025-10-01'];
  const profile = fixtureProfile();
  const values = Object.entries(profile.dimensions).flatMap(([dimension, p]) => p.values.map((value) => ({ dimension, value })));

  const rounds = 4000;
  const seen = { dimension: 0, filter: 0, time: 0, rank: 0, all: 0, templates: new Set<number>() };
  for (let round = 0; round < rounds; round++) {
    const today = pick(days);
    const context = plannerContext(today);
    const measure = pick(context.model.measures);
    const measureText = pick(phrasesOf(context, 'measure', measure.name));
    // "customers" is a count and a thing to group by; grouping the count of customers by customer is not a question.
    const dimensions = context.model.dimensions.filter((d) => !(measure.name === 'customers' && d.name === 'customer'));
    const dimension = maybe(dimensions, 0.6);
    const dimensionText = dimension ? pick(phrasesOf(context, 'dimension', dimension.name)) : '';
    const filter = maybe(values, 0.5);
    const filterShape = pick(FILTER_SHAPES);
    const time = maybe(TIME_CHOICES, 0.6);
    const rank = maybe(RANK_SHAPES, 0.4);

    const byText = dimension ? `${pick(DIMENSION_MARKERS)} ${dimensionText}` : '';
    const filterText = filter ? filterShape[0].replace('{v}', random() < 0.5 ? filter.value : filter.value.toLowerCase()) : '';
    const timeText = time?.text ?? '';
    const rankText = rank?.[0] ?? '';

    // The same parts in several orders and wrappings.
    const templates: string[] = [
      `${measureText} ${byText} ${filterText} ${timeText} ${rankText}`,
      `show me ${measureText} ${timeText} ${byText} ${filterText}, ${rankText}`,
      `what is the ${measureText} ${filterText} ${byText} ${timeText} ${rankText}?`,
      `${timeText}: ${measureText} ${byText}, ${filterText}, ${rankText}`,
      `Can you tell me ${measureText.toUpperCase()} ${byText} ${timeText} ${filterText} ${rankText} please`,
      `${dimensionText} ${measureText}, ${filterText} ${timeText} ${rankText}`,
    ];
    if (dimension && rank && rank[2] !== undefined) {
      templates.push(`${rankText} ${plural(dimensionText)} by ${measureText} ${filterText} ${timeText}`);
    }
    const which = Math.floor(random() * templates.length);
    const question = templates[which].replace(/\s+/g, ' ').replace(/ ,/g, ',').trim();

    const want: Want = { measures: [measure.name] };
    if (dimension) want.dimensions = [dimension.name];
    if (filter) want.filters = [{ dimension: filter.dimension, op: filterShape[1], values: [filter.value] }];
    if (time) want.time = { ...(time.grain ? { grain: time.grain } : {}), ...(time.range ? time.range(today) : {}) };
    if (rank) {
      want.order = rank[1];
      if (rank[2] !== undefined) want.limit = rank[2];
    }

    const got = keywordPlanner.plan(question, context);
    assert.deepStrictEqual(got, intent(want), `round ${round}, on ${today}: "${question}"`);

    // And the planner's own one-line reading of it is a question that reads back to the same thing.
    const said = describeIntent(got, context);
    assert.deepStrictEqual(keywordPlanner.plan(said, context), got, `round ${round}, on ${today}: "${question}" said back as "${said}"`);

    seen.templates.add(which);
    if (dimension) seen.dimension++;
    if (filter) seen.filter++;
    if (time) seen.time++;
    if (rank) seen.rank++;
    if (dimension && filter && time && rank) seen.all++;
  }
  assert.equal(seen.templates.size, 7, 'every template was used');
  for (const key of ['dimension', 'filter', 'time', 'rank'] as const) assert.ok(seen[key] > rounds * 0.3, `${key} was in ${seen[key]} questions`);
  assert.ok(seen.all > 100, `all four parts together in ${seen.all} questions`);
});

test('property: one typo in a word of the question does not change the reading', () => {
  const random = rng(7);
  const context = plannerContext();
  // Words of five letters or more from the model and the data, each in a question that uses it.
  const questions: [string, string][] = [
    ['revenue', 'revenue by region last month'],
    ['region', 'revenue by region last month'],
    ['margin', 'gross margin by category for Trade'],
    ['category', 'gross margin by category for Trade'],
    ['trade', 'gross margin by category for Trade'],
    ['inventory', 'inventory by product in 2025'],
    ['product', 'inventory by product in 2025'],
    ['turnover', 'turnover for Retail by segment'],
    ['retail', 'turnover for Retail by segment'],
    ['segment', 'turnover for Retail by segment'],
    ['orders', 'top 5 customers by orders'],
    ['customers', 'top 5 customers by orders'],
    ['north', 'units in the North excluding returned'],
    ['returned', 'units in the North excluding returned'],
    ['excluding', 'units in the North excluding returned'],
    ['electrical', 'stock on hand for electrical'],
    ['quantity', 'quantity by territory since january'],
    ['territory', 'quantity by territory since january'],
    ['january', 'quantity by territory since january'],
    ['yesterday', 'refunds yesterday'],
    ['refunds', 'refunds yesterday'],
    ['savings', 'net cash flow for savings by month'],
    ['month', 'net cash flow for savings by month'],
    ['quarter', 'income last quarter'],
    ['income', 'income last quarter'],
  ];
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  let tried = 0;
  let mended = 0;
  const wrong: string[] = [];
  for (const [word, question] of questions) {
    const want = keywordPlanner.plan(question, context);
    assert.equal(want.unmatched.length, 0, question);
    for (let k = 0; k < 40; k++) {
      // One edit: drop a letter, add one, change one, or swap two neighbours. The first letter is left alone.
      const at = 1 + Math.floor(random() * (word.length - 1));
      const letter = letters[Math.floor(random() * letters.length)];
      const kind = Math.floor(random() * 4);
      let typo = word;
      if (kind === 0) typo = word.slice(0, at) + word.slice(at + 1);
      else if (kind === 1) typo = word.slice(0, at) + letter + word.slice(at);
      else if (kind === 2) typo = word.slice(0, at) + letter + word.slice(at + 1);
      else if (at < word.length - 1) typo = word.slice(0, at) + word[at + 1] + word[at] + word.slice(at + 2);
      if (typo === word) continue;
      const typed = question.replace(new RegExp(`\\b${word}\\b`, 'i'), typo);
      const got = keywordPlanner.plan(typed, context);
      tried++;
      try {
        assert.deepStrictEqual(got, want);
        mended++;
      } catch {
        wrong.push(`${word} -> ${typo}`);
      }
    }
  }
  // A typo is left alone when it lands on another word the planner knows ("north" -> "month"), or within one
  // edit of two words at once. Those are the only ones that may differ.
  assert.ok(tried > 900, `${tried} typos tried`);
  assert.ok(mended / tried > 0.97, `${mended} of ${tried} typos were read as the word meant. Not mended: ${wrong.join(', ')}`);
});

// ------------------------------------------------------------------------------------------------ property: why questions

const daysIn = (y: number, month: number): number => new Date(Date.UTC(y, month, 0)).getUTCDate();
/** The same day of the month k months earlier, pulled back to the month's end when the month is short. */
function monthsBack(day: string, k: number): string {
  const { y, month, d } = parts(day);
  const first = new Date(Date.UTC(y, month - 1 - k, 1));
  const yy = first.getUTCFullYear();
  const mm = first.getUTCMonth() + 1;
  return ymd(yy, mm, Math.min(d, daysIn(yy, mm)));
}
const isMonthEnd = (day: string): boolean => parts(day).d === daysIn(parts(day).y, parts(day).month);
const monthEndBack = (day: string, k: number): string => {
  const { y, month } = parts(day);
  return iso(new Date(Date.UTC(y, month - k, 0)));
};
/** The end of the stretch before, when the stretch is counted in months: a month end stays a month end. */
const endBack = (to: string, months: number, wholeWhen: boolean): string => (wholeWhen ? monthEndBack(to, months) : monthsBack(to, months));

interface WhyChoice {
  text: string;
  now: (today: string) => { from: string; to: string };
  then: (today: string) => { from: string; to: string };
}

const monthStart = (t: string) => ymd(parts(t).y, parts(t).month, 1);
const quarterStart = (t: string) => ymd(parts(t).y, (quarterOf(parts(t).month) - 1) * 3 + 1, 1);
const isQuarterEnd = (t: string) => isMonthEnd(t) && parts(t).month % 3 === 0;
const isYearEnd = (t: string) => t.endsWith('-12-31');

const WHY_CHOICES: WhyChoice[] = [
  { text: 'today', now: (t) => span(t), then: (t) => span(shift(t, -1)) },
  { text: 'yesterday', now: (t) => span(shift(t, -1)), then: (t) => span(shift(t, -2)) },
  { text: 'this week', now: (t) => span(weekStart(t), t), then: (t) => span(shift(weekStart(t), -7), shift(t, -7)) },
  { text: 'last week', now: (t) => span(shift(weekStart(t), -7), shift(weekStart(t), -1)), then: (t) => span(shift(weekStart(t), -14), shift(weekStart(t), -8)) },
  { text: 'this month', now: (t) => span(monthStart(t), t), then: (t) => span(monthsBack(monthStart(t), 1), endBack(t, 1, isMonthEnd(t))) },
  { text: 'last month', now: (t) => span(monthsBack(monthStart(t), 1), monthEndBack(t, 1)), then: (t) => span(monthsBack(monthStart(t), 2), monthEndBack(t, 2)) },
  { text: 'this quarter', now: (t) => span(quarterStart(t), t), then: (t) => span(monthsBack(quarterStart(t), 3), endBack(t, 3, isQuarterEnd(t))) },
  { text: 'this year', now: (t) => span(ymd(parts(t).y, 1, 1), t), then: (t) => span(ymd(parts(t).y - 1, 1, 1), endBack(t, 12, isYearEnd(t))) },
  { text: 'year to date', now: (t) => span(ymd(parts(t).y, 1, 1), t), then: (t) => span(ymd(parts(t).y - 1, 1, 1), endBack(t, 12, isYearEnd(t))) },
  { text: 'last year', now: (t) => span(ymd(parts(t).y - 1, 1, 1), ymd(parts(t).y - 1, 12, 31)), then: (t) => span(ymd(parts(t).y - 2, 1, 1), ymd(parts(t).y - 2, 12, 31)) },
  { text: 'in the last 6 months', now: (t) => span(monthsBack(monthStart(t), 5), t), then: (t) => span(monthsBack(monthStart(t), 11), endBack(t, 6, isMonthEnd(t))) },
  { text: 'over the past 90 days', now: (t) => span(shift(t, -89), t), then: (t) => span(shift(t, -179), shift(t, -90)) },
  { text: 'in 2025', now: () => span('2025-01-01', '2025-12-31'), then: () => span('2024-01-01', '2024-12-31') },
  { text: 'in q3 2025', now: () => span('2025-07-01', '2025-09-30'), then: () => span('2025-04-01', '2025-06-30') },
  { text: 'in march 2024', now: () => span('2024-03-01', '2024-03-31'), then: () => span('2024-02-01', '2024-02-29') },
  { text: 'between 2025-02-03 and 2025-04-05', now: () => span('2025-02-03', '2025-04-05'), then: () => span('2024-12-03', '2025-02-02') },
];

test('property: a why question gives the period asked about and the like-for-like stretch before it, on any day', () => {
  const random = rng(20260214);
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
  const maybe = <T>(list: T[], chance: number): T | undefined => (random() < chance ? pick(list) : undefined);
  const profile = fixtureProfile();
  const values = Object.entries(profile.dimensions).flatMap(([dimension, p]) => p.values.map((value) => ({ dimension, value })));
  let withPeriod = 0;

  for (let round = 0; round < 3000; round++) {
    // Any day from 2024 to 2027, month ends and leap days among them.
    let today = shift('2024-01-01', Math.floor(random() * 1461));
    if (random() < 0.25) today = monthEnd(parts(today).y, parts(today).month);
    if (random() < 0.03) today = '2024-02-29';
    const context = plannerContext(today);
    const measure = pick(context.model.measures);
    const measureText = pick(phrasesOf(context, 'measure', measure.name));
    const dimension = maybe(context.model.dimensions.filter((d) => !(measure.name === 'customers' && d.name === 'customer')), 0.5);
    const filter = maybe(values, 0.5);
    const filterShape = pick(FILTER_SHAPES);
    const time = maybe(WHY_CHOICES, 0.85);

    const byText = dimension ? `${pick(DIMENSION_MARKERS)} ${pick(phrasesOf(context, 'dimension', dimension.name))}` : '';
    const filterText = filter ? filterShape[0].replace('{v}', filter.value) : '';
    const timeText = time?.text ?? '';
    const question = pick([
      `why did ${measureText} drop ${timeText} ${byText} ${filterText}`,
      `what drove the change in ${measureText} ${filterText} ${timeText} ${byText}?`,
      `Explain the fall in ${measureText} ${timeText}, ${byText}, ${filterText}`,
      `${timeText}: how come ${measureText} is down ${byText} ${filterText}`,
    ])
      .replace(/\s+/g, ' ')
      .replace(/ ,/g, ',')
      .trim();

    // With no period: the last whole month against the one before it.
    const now = time ? time.now(today) : span(monthsBack(monthStart(today), 1), monthEndBack(today, 1));
    const then = time ? time.then(today) : span(monthsBack(monthStart(today), 2), monthEndBack(today, 2));
    const want: Want = { kind: 'drivers', measures: [measure.name], time: now, against: then };
    if (dimension) want.dimensions = [dimension.name];
    if (filter) want.filters = [{ dimension: filter.dimension, op: filterShape[1], values: [filter.value] }];

    const got = keywordPlanner.plan(question, context);
    assert.deepStrictEqual(got, intent(want), `round ${round}, on ${today}: "${question}"`);
    assert.ok(got.time && got.against && got.against.to < (got.time.from as string), 'the earlier stretch ends before the later one starts');
    const said = describeIntent(got, context);
    assert.deepStrictEqual(keywordPlanner.plan(said, context), got, `round ${round}, on ${today}: "${question}" said back as "${said}"`);
    if (time) withPeriod++;
  }
  assert.ok(withPeriod > 2000);
});

// ------------------------------------------------------------------------------------------------ property: anything at all

test('property: any string of words gives a well-formed intent, the same one every time, and never throws', () => {
  const random = rng(424242);
  const context0 = plannerContext();
  const profile = fixtureProfile();
  const bag: string[] = [
    ...context0.model.measures.flatMap((x) => phrasesOf(context0, 'measure', x.name)),
    ...context0.model.dimensions.flatMap((x) => phrasesOf(context0, 'dimension', x.name)),
    ...Object.values(profile.dimensions).flatMap((p) => p.values),
    ...TIME_CHOICES.map((t) => t.text),
    ...'by per for each across top bottom best worst highest lowest 5 3 ten why what is are does mean define explain how calculated come from where and or , ; : ? vs versus compared to than not excluding except without only just all also too instead same about last this next past since between until before after ago to date so far over time trend q1 q5 h2 2025 1999 2026-02-30 2025-06-15 may march 31 0 000 32 %'.split(
      ' ',
    ),
    ...['zzz', 'lorem', "o'clock", "isn't", "what's", 'caf\u00e9', '\u2014', '--', '_', 'fact_order_line', 'DROP', 'null', 'undefined', '\ud83d\ude00', '  ', '\n', '\t'],
  ];
  const measures = new Set(context0.model.measures.map((x) => x.name));
  const dimensions = new Set(context0.model.dimensions.map((x) => x.name));
  const kinds = new Set(['result', 'drivers', 'definition', 'lineage', 'clarify', 'decline']);
  const isDay = (text: unknown) => typeof text === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(text) && iso(utc(text)) === text;
  const counts: Record<string, number> = {};
  let previous: Intent | undefined;

  for (let round = 0; round < 20000; round++) {
    const length = Math.floor(random() * 12);
    const question = Array.from({ length }, () => bag[Math.floor(random() * bag.length)]).join(random() < 0.9 ? ' ' : '');
    const context: PlannerContext = { ...context0, previous: random() < 0.4 ? previous : undefined };
    let got: Intent;
    try {
      got = keywordPlanner.plan(question, context);
      assert.deepStrictEqual(keywordPlanner.plan(question, context), got);
      assert.equal(typeof describeIntent(got, context), 'string');
      readQuestion(question, context);
    } catch (error) {
      throw new Error(`round ${round}: ${JSON.stringify(question)} failed: ${(error as Error).stack}`);
    }
    const where = `round ${round}: ${JSON.stringify(question)} -> ${JSON.stringify(got)}`;
    assert.ok(kinds.has(got.kind), where);
    for (const name of got.measures) assert.ok(measures.has(name), where);
    assert.equal(new Set(got.measures).size, got.measures.length, where);
    for (const name of got.dimensions) assert.ok(dimensions.has(name), where);
    assert.equal(new Set(got.dimensions).size, got.dimensions.length, where);
    for (const filter of got.filters) {
      assert.ok(dimensions.has(filter.dimension), where);
      assert.ok(filter.values.length > 0, where);
      for (const value of filter.values) assert.ok(profile.dimensions[filter.dimension].values.includes(value), where);
    }
    if (got.time) {
      assert.ok(got.time.grain !== undefined || got.time.from !== undefined || got.time.to !== undefined, where);
      if (got.time.from !== undefined) assert.ok(isDay(got.time.from), where);
      if (got.time.to !== undefined) assert.ok(isDay(got.time.to), where);
      if (got.time.from !== undefined && got.time.to !== undefined) assert.ok(got.time.from <= got.time.to, where);
    }
    if (got.limit !== undefined) assert.ok(Number.isInteger(got.limit) && got.limit >= 1, where);
    for (const word of got.unmatched) assert.equal(typeof word, 'string', where);
    if (got.kind === 'result' || got.kind === 'drivers') assert.ok(got.measures.length > 0, where);
    if (got.kind === 'drivers') {
      assert.ok(got.time?.from !== undefined && got.time.to !== undefined && got.time.grain === undefined, where);
      assert.ok(got.against !== undefined && isDay(got.against.from) && isDay(got.against.to) && got.against.from <= got.against.to, where);
      assert.equal(got.limit, undefined, where);
    } else {
      assert.equal(got.against, undefined, where);
    }
    if (got.kind === 'definition' || got.kind === 'lineage') {
      assert.ok(got.subject !== undefined && (measures.has(got.subject) || context.knowledge.glossary.some((t) => t.id === got.subject)), where);
      if (got.kind === 'lineage') assert.ok(measures.has(got.subject as string), where);
    } else {
      assert.equal(got.subject, undefined, where);
    }
    if (got.kind === 'clarify') {
      assert.ok(got.candidates !== undefined && got.candidates.length > 0, where);
      for (const candidate of got.candidates ?? []) {
        const again = keywordPlanner.plan(candidate, context0);
        assert.ok(again.kind !== 'clarify' && again.kind !== 'decline', `${where}: the choice "${candidate}" reads as ${again.kind}`);
      }
    } else {
      assert.equal(got.candidates, undefined, where);
    }
    if (got.kind === 'decline') assert.deepEqual([got.measures, got.dimensions, got.filters], [[], [], []], where);
    for (const [key, value] of Object.entries(got)) assert.notEqual(value, undefined, `${where}: "${key}" is present but undefined`);
    counts[got.kind] = (counts[got.kind] ?? 0) + 1;
    previous = got;
  }
  for (const kind of kinds) assert.ok((counts[kind] ?? 0) > 50, `${kind} came up ${counts[kind] ?? 0} times: ${JSON.stringify(counts)}`);
});

// Dashboards laid out by rule. Nothing here is placed by hand: which chart a query gets, how wide it is,
// which tiles a person sees and which filters a dashboard offers all follow from the semantic model, the
// questions people asked and counts taken from the data. Every tile says which rule put it there.

import { formatPeriod } from './format.ts';
import { baseMeasures, checkQuery, listOrder, measureFacts, reachable, runQuery } from './semantic.ts';
import { addDays, addPeriods, diffDays, endOf, isDay, startOf } from './text.ts';
import type {
  BusinessQuestion,
  ChartKind,
  Dashboard,
  DimensionDef,
  Engine,
  Grain,
  MeasureDef,
  MetricQuery,
  Profile,
  Project,
  QueryFilter,
  SemanticModel,
  Tile,
  TileData,
} from './types.ts';

/** The most values a dimension can have and still be stacked over time. */
export const STACK_LIMIT = 6;
/** The most values a dimension can have on a bar chart, or on one side of a heatmap. */
export const BAR_LIMIT = 12;
/** How many rows a table keeps when a dimension has too many values for a bar chart. */
export const TOP_ROWS = 10;
/** How many of each kind of tile the overview takes. */
export const OVERVIEW = { kpis: 4, series: 2, breakdowns: 4 };

const PLURAL: Record<Grain, string> = { day: 'days', week: 'weeks', month: 'months', quarter: 'quarters', year: 'years' };

function unique<T>(items: T[]): T[] {
  return items.filter((item, i) => items.indexOf(item) === i);
}

function lowerFirst(label: string): string {
  // "Order status" becomes "order status". A first word with a capital further in (IRR, TVPI) is left alone.
  const first = label.split(/\s/)[0];
  if (/[A-Z0-9]/.test(first.slice(1))) return label;
  return label.charAt(0).toLowerCase() + label.slice(1);
}

/**
 * What the rows kept from a long list are called: the top ones, or the lowest ones when the measure lists
 * its smallest first. The semantic layer puts them in that order, so the word is true of the rows.
 */
export function keptWord(measure: MeasureDef | undefined): 'top' | 'lowest' {
  return listOrder(measure) === 'asc' ? 'lowest' : 'top';
}

function listed(words: string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

// ------------------------------------------------------------------------------------------------ what the rules look at

type TimeMode = 'additive' | 'last' | 'cumulative';

/** How each aggregate under a measure treats time. A rate of return counts as a running figure. */
function timeModes(model: SemanticModel, measure: MeasureDef): TimeMode[] {
  if (measure.type === 'xirr') return ['cumulative'];
  return unique(baseMeasures(model, measure.name).map((base) => base.time ?? 'additive'));
}

/** True when the measure is a figure as of a day (a balance, a running total, a rate of return), not a sum over a span. */
function asOf(model: SemanticModel, measure: MeasureDef): boolean {
  return timeModes(model, measure).every((mode) => mode !== 'additive');
}

/** Whether a measure's parts add up to its whole, so they can be stacked. Sums and counts do; ratios and averages do not. */
function stacks(model: SemanticModel, measure: MeasureDef, seen: string[] = []): boolean {
  if (measure.type === 'sum' || measure.type === 'count') return true;
  if (measure.type !== 'derived' || seen.includes(measure.name)) return false;
  if (/[*/]/.test(measure.expr)) return false;
  const names = [...measure.expr.matchAll(/\{([^}]*)\}/g)].map((m) => m[1].trim());
  return names.every((name) => {
    const part = model.measures.find((m) => m.name === name);
    return part !== undefined && stacks(model, part, [...seen, measure.name]);
  });
}

/** How many values of a dimension a query can return: the count in the data, less whatever its filters remove. */
function valueCount(dimension: DimensionDef, q: MetricQuery, profile: Profile): number | undefined {
  const known = profile.dimensions[dimension.name];
  if (!known) return undefined;
  let count = known.distinct;
  for (const filter of q.filters ?? []) {
    if (filter.dimension !== dimension.name) continue;
    const values = unique(filter.values);
    if (filter.op === 'in') count = Math.min(count, values.length);
    else count = Math.max(0, count - values.filter((v) => known.values.includes(v)).length);
  }
  return count;
}

/** The first and last day the facts under these measures hold, from the profile. */
function dataSpan(model: SemanticModel, measures: MeasureDef[], profile: Profile): { min?: string; max?: string } {
  let min: string | undefined;
  let max: string | undefined;
  for (const measure of measures) {
    for (const fact of measureFacts(model, measure.name)) {
      const span = profile.time[fact.name] ?? profile.time[fact.table];
      if (!span) continue;
      if (isDay(span.min) && (min === undefined || span.min < min)) min = span.min;
      if (isDay(span.max) && (max === undefined || span.max > max)) max = span.max;
    }
  }
  return { min, max };
}

/** How many periods a series will have, when the query and the profile say enough to know. */
function periodCount(model: SemanticModel, measures: MeasureDef[], q: MetricQuery, profile: Profile): number | undefined {
  const grain = q.time?.grain;
  if (!grain) return undefined;
  const span = dataSpan(model, measures, profile);
  const from = q.time?.from ?? span.min;
  const to = q.time?.to ?? span.max;
  if (!isDay(from) || !isDay(to)) return undefined;
  const last = startOf(to as string, grain);
  let at = startOf(from as string, grain);
  let count = 0;
  while (at <= last && count < 5000) {
    count += 1;
    at = addPeriods(at, grain, 1);
  }
  return count;
}

// ------------------------------------------------------------------------------------------------ one chart

/**
 * How to draw one query, and why. The rules, in order:
 *  - one measure, no dimension, no grain: a single figure;
 *  - a grain and no dimension: a line, filled when every measure is a balance or a running total; several
 *    measures share the chart only when they have the same format;
 *  - a grain and one dimension of at most 6 values: stacked, or a line each when the measure does not stack;
 *  - one dimension and no grain: bars up to 12 values, otherwise a table of the top 10 (the lowest 10 for a
 *    measure that lists its smallest first);
 *  - two dimensions and no grain: a heatmap when both have at most 12 values;
 *  - anything else: a table.
 */
export function chartFor(model: SemanticModel, q: MetricQuery, profile: Profile): { kind: ChartKind; width: Tile['width']; why: string } {
  const measures = unique(q.measures ?? []).map((name) => model.measures.find((m) => m.name === name));
  const dimensions = unique(q.dimensions ?? []).map((name) => model.dimensions.find((d) => d.name === name));
  const grain = q.time?.grain;
  const columns = measures.length + dimensions.length + (grain ? 1 : 0);
  const table = (why: string) => ({ kind: 'table' as const, width: (columns >= 5 ? 12 : 6) as Tile['width'], why });

  if (measures.length === 0 || measures.includes(undefined) || dimensions.includes(undefined)) {
    return table('The query names something the model does not have: a table.');
  }
  const ms = measures as MeasureDef[];
  const ds = dimensions as DimensionDef[];
  const formats = unique(ms.map((m) => m.format));
  const mixed = `${ms.length} measures in different formats (${formats.join(', ')}) cannot share an axis`;

  if (!grain && ds.length === 0) {
    if (ms.length === 1) return { kind: 'kpi', width: 3, why: 'One measure with no split and no time grain: a single figure.' };
    return table(`${ms.length} measures with no split and no time grain: a one-row table.`);
  }

  if (grain && ds.length === 0) {
    if (formats.length > 1) return table(`${mixed}: a table by ${grain}.`);
    const periods = periodCount(model, ms, q, profile);
    const over = periods !== undefined ? `over ${periods} ${periods === 1 ? grain : PLURAL[grain]}` : 'over time';
    const width: Tile['width'] = periods !== undefined && periods > 18 ? 8 : 6;
    const filled = ms.every((m) => m.type !== 'ratio' && m.type !== 'derived' && m.type !== 'xirr' && (m.time === 'last' || m.time === 'cumulative'));
    if (ms.length === 1) {
      if (!filled) return { kind: 'line', width, why: `One measure ${over} with no split: a line.` };
      const what = (ms[0] as { time?: string }).time === 'last' ? 'a balance' : 'a running total';
      return { kind: 'area', width, why: `${ms[0].label} is ${what}, ${over} with no split: a filled line.` };
    }
    if (filled) return { kind: 'area', width, why: `${ms.length} balances or running totals in the same format (${formats[0]}) ${over}: filled lines on one chart.` };
    return { kind: 'line', width, why: `${ms.length} measures in the same format (${formats[0]}) ${over}: a line each on one chart.` };
  }

  if (grain && ds.length === 1) {
    const d = ds[0];
    if (ms.length > 1) return table(`${ms.length} measures split by ${lowerFirst(d.label)} over time is more than one chart can show: a table.`);
    const count = valueCount(d, q, profile);
    if (count === undefined) return table(`${d.label} has no count in the data profile, so there is no telling how many series it makes: a table.`);
    if (count > STACK_LIMIT) return table(`${d.label} has ${count} values, more than the ${STACK_LIMIT} that can be told apart over time: a table.`);
    const periods = periodCount(model, ms, q, profile);
    const width: Tile['width'] = periods !== undefined && periods > 18 ? 8 : 6;
    const values = `${d.label} has ${count} ${count === 1 ? 'value' : 'values'}, within the ${STACK_LIMIT} that can be told apart over time`;
    if (stacks(model, ms[0])) return { kind: 'stacked', width, why: `${values}: stacked by ${lowerFirst(d.label)}.` };
    const reason = ms[0].type === 'ratio' ? 'is a ratio, and ratios do not stack' : 'does not add up across its parts, so it cannot be stacked';
    return { kind: 'line', width, why: `${values}, but ${ms[0].label} ${reason}: a line for each ${lowerFirst(d.label)}.` };
  }

  if (!grain && ds.length === 1) {
    const d = ds[0];
    if (formats.length > 1) return table(`${mixed}: a table by ${lowerFirst(d.label)}.`);
    const all = valueCount(d, q, profile);
    if (all === undefined) return table(`${d.label} has no count in the data profile, so there is no telling how many bars it makes: a table.`);
    const count = q.limit !== undefined ? Math.min(all, q.limit) : all;
    if (count > BAR_LIMIT) {
      return table(`${d.label} has ${all} values, more than the ${BAR_LIMIT} a bar chart can hold: a table of the ${keptWord(ms[0])} ${TOP_ROWS}.`);
    }
    const width: Tile['width'] = count <= STACK_LIMIT && ms.length === 1 ? 4 : 6;
    if (count < all) return { kind: 'bar', width, why: `${count} of the ${all} ${lowerFirst(d.label)} values are asked for, within the ${BAR_LIMIT} a bar chart can hold: a bar for each.` };
    return { kind: 'bar', width, why: `${d.label} has ${count} ${count === 1 ? 'value' : 'values'}, within the ${BAR_LIMIT} a bar chart can hold: a bar for each.` };
  }

  if (!grain && ds.length === 2) {
    if (ms.length > 1) return table(`${ms.length} measures split two ways is more than one chart can show: a table.`);
    const counts = ds.map((d) => valueCount(d, q, profile));
    for (let i = 0; i < 2; i++) {
      const count = counts[i];
      if (count === undefined) return table(`${ds[i].label} has no count in the data profile: a table.`);
      if (count > BAR_LIMIT) return table(`${ds[i].label} has ${count} values, more than the ${BAR_LIMIT} one side of a heatmap can hold: a table.`);
    }
    const [a, b] = counts as number[];
    return {
      kind: 'heatmap',
      width: Math.max(a, b) > STACK_LIMIT ? 8 : 6,
      why: `${ds[0].label} has ${a} ${a === 1 ? 'value' : 'values'} and ${ds[1].label} has ${b}, both within ${BAR_LIMIT}: a heatmap of ${a * b} cells.`,
    };
  }

  return table(`${ds.length} dimensions${grain ? ' and a time grain' : ''} is more than one chart can show: a table.`);
}

// ------------------------------------------------------------------------------------------------ tiles

interface Ask {
  measures: string[];
  dimensions: string[];
  grain?: Grain;
  question?: string;
}

/** How far back a series reaches, in whole periods before the current one. */
const SERIES_BACK: Record<Grain, number> = { day: 30, week: 12, month: 12, quarter: 8, year: 4 };

function signature(q: MetricQuery): string {
  return JSON.stringify([q.measures, q.dimensions ?? [], q.time ?? {}, q.filters ?? [], q.orderBy ?? [], q.limit ?? null]);
}

/** Builds the tile for one ask, or nothing when the model cannot answer it. */
function buildTile(model: SemanticModel, profile: Profile, today: string, ask: Ask, id: string): Tile | undefined {
  const measures = unique(ask.measures).map((name) => model.measures.find((m) => m.name === name));
  const dimensions = unique(ask.dimensions).map((name) => model.dimensions.find((d) => d.name === name));
  if (measures.length === 0 || measures.includes(undefined) || dimensions.includes(undefined)) return undefined;
  const ms = measures as MeasureDef[];
  const ds = dimensions as DimensionDef[];
  const q: MetricQuery = { measures: ms.map((m) => m.name) };
  if (ds.length > 0) q.dimensions = ds.map((d) => d.name);
  if (checkQuery(model, { ...q, time: ask.grain ? { grain: ask.grain } : undefined }).length > 0) return undefined;

  const day = formatPeriod(today, 'day');
  let range: string;
  if (ask.grain) {
    // The last whole periods and the current one, but never from before the data starts.
    const back = SERIES_BACK[ask.grain];
    let from = addPeriods(startOf(today, ask.grain), ask.grain, -back);
    range = `The last ${back} whole ${PLURAL[ask.grain]} and the current one.`;
    const first = dataSpan(model, ms, profile).min;
    if (first !== undefined && startOf(first, ask.grain) > from) {
      from = startOf(first, ask.grain);
      range = `From ${formatPeriod(from, ask.grain)}, where the data starts, to ${day}.`;
    }
    q.time = { grain: ask.grain, from, to: today };
  } else if (ms.some((m) => m.type === 'xirr')) {
    q.time = { to: today };
    range = `Everything up to ${day}.`;
  } else if (ms.every((m) => asOf(model, m))) {
    q.time = { to: today };
    range = `As of ${day}.`;
  } else {
    q.time = { from: startOf(today, 'year'), to: today };
    range = `This year to ${day}.`;
  }

  const chart = chartFor(model, q, profile);
  let why = chart.why;
  let top = false;
  const kept = keptWord(ms[0]);
  if (!ask.grain && ds.length === 1) {
    const count = valueCount(ds[0], q, profile);
    if (chart.kind === 'table' && count !== undefined && count > BAR_LIMIT) {
      // Too many values to list: the table keeps the first rows, whatever made it a table. With no order
      // given the semantic layer lists them by the first measure, largest first unless the measure says otherwise.
      q.limit = TOP_ROWS;
      top = true;
      if (!why.includes(`${kept} ${TOP_ROWS}`)) why += ` ${ds[0].label} has ${count} values, so only the ${kept} ${TOP_ROWS} are kept.`;
    } else if (chart.kind === 'bar' && ds[0].sortBy !== undefined) {
      // A dimension with an order of its own (stages, bands) keeps it; otherwise the bars follow the measure.
      q.orderBy = [{ field: ds[0].name, dir: 'asc' }];
    } else if (chart.kind === 'bar' && kept === 'lowest') {
      why = `${why.replace(/\.$/, '')}, lowest first.`;
    }
  }
  if (chart.kind === 'heatmap') q.orderBy = ds.map((d) => ({ field: d.name, dir: 'asc' as const }));
  if (checkQuery(model, q).length > 0) return undefined;

  const what = listed([ms[0].label, ...ms.slice(1).map((m) => lowerFirst(m.label))]);
  const by = ds.length > 0 ? ` by ${listed(ds.map((d) => lowerFirst(d.label)))}` : '';
  const tile: Tile = {
    id,
    kind: chart.kind,
    title: `${what}${by}${ask.grain ? ' over time' : ''}${top ? `, ${kept} ${TOP_ROWS}` : ''}`,
    query: q,
    width: chart.width,
    why: `${why} ${range}`,
  };
  if (chart.kind === 'kpi') {
    tile.compare = 'previous_year';
    tile.why = `${why} ${range.replace(/\.$/, '')}, against ${asOf(model, ms[0]) ? 'a year earlier' : 'the same days a year before'}.`;
  }
  if (ask.question !== undefined) tile.question = ask.question;
  return tile;
}

/** The category dimensions with 2 to 12 values that every measure on the dashboard can be filtered by. */
function sharedFilters(model: SemanticModel, profile: Profile, tiles: Tile[]): string[] {
  if (tiles.length === 0) return [];
  const reach = unique(tiles.flatMap((t) => t.query.measures)).map((name) => reachable(model, name));
  return model.dimensions
    .filter((d) => {
      const known = profile.dimensions[d.name];
      return d.kind === 'category' && known !== undefined && known.distinct >= 2 && known.distinct <= BAR_LIMIT && reach.every((names) => names.includes(d.name));
    })
    .map((d) => d.name);
}

function kpisFirst(tiles: Tile[]): Tile[] {
  return [...tiles.filter((t) => t.kind === 'kpi'), ...tiles.filter((t) => t.kind !== 'kpi')];
}

/**
 * The dashboards for a project: an overview, then one for each person who asked a question the data answers.
 * A person's dashboard has a tile for each of their answered questions, most important first, single figures
 * leading. The overview takes the measures asked about most as single figures, then the most important
 * series and breakdowns from everyone. The same input always gives the same dashboards.
 */
export function layoutDashboards(project: Project, profile: Profile, today: string): Dashboard[] {
  if (!isDay(today)) throw new Error(`Today must be a day written YYYY-MM-DD, not ${JSON.stringify(today)}.`);
  const model = project.semantic;
  const answered: BusinessQuestion[] = project.knowledge.questions
    .map((question, index) => ({ question, index }))
    .filter((x) => x.question.status === 'answered' && x.question.measures.length > 0)
    .sort((a, b) => a.question.priority - b.question.priority || a.index - b.index)
    .map((x) => x.question);
  const askOf = (question: BusinessQuestion): Ask => ({
    measures: question.measures,
    dimensions: question.dimensions ?? [],
    grain: question.grain,
    question: question.id,
  });

  // The overview.
  const overview: Tile[] = [];
  const used = new Set<string>();
  const take = (tile: Tile | undefined): boolean => {
    if (!tile || used.has(signature(tile.query))) return false;
    used.add(signature(tile.query));
    overview.push(tile);
    return true;
  };
  const asked = new Map<string, { count: number; priority: number }>();
  for (const question of answered) {
    for (const name of unique(question.measures)) {
      const entry = asked.get(name) ?? { count: 0, priority: question.priority };
      entry.count += 1;
      entry.priority = Math.min(entry.priority, question.priority);
      asked.set(name, entry);
    }
  }
  const mostAsked = [...asked.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].priority - b[1].priority || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name]) => name);
  let taken = 0;
  for (const name of mostAsked) {
    if (taken >= OVERVIEW.kpis) break;
    // If someone asked for exactly this figure, the tile points back at their question.
    const exact = answered.find((q) => q.measures.length === 1 && q.measures[0] === name && (q.dimensions ?? []).length === 0 && !q.grain);
    if (take(buildTile(model, profile, today, { measures: [name], dimensions: [], question: exact?.id }, `overview.kpi.${name}`))) taken += 1;
  }
  taken = 0;
  for (const question of answered) {
    if (taken >= OVERVIEW.series) break;
    if (!question.grain) continue;
    if (take(buildTile(model, profile, today, askOf(question), `overview.${question.id}`))) taken += 1;
  }
  taken = 0;
  for (const question of answered) {
    if (taken >= OVERVIEW.breakdowns) break;
    if (question.grain || (question.dimensions ?? []).length === 0) continue;
    if (take(buildTile(model, profile, today, askOf(question), `overview.${question.id}`))) taken += 1;
  }

  const dashboards: Dashboard[] = [{ id: 'overview', title: 'Overview', filters: sharedFilters(model, profile, overview), tiles: overview }];

  // One for each person, in the order the people are listed.
  for (const person of project.knowledge.people) {
    const tiles: Tile[] = [];
    const seen = new Set<string>();
    for (const question of answered) {
      if (question.askedBy !== person.id) continue;
      const tile = buildTile(model, profile, today, askOf(question), `${person.id}.${question.id}`);
      if (!tile || seen.has(signature(tile.query))) continue;
      seen.add(signature(tile.query));
      tiles.push(tile);
    }
    if (tiles.length === 0) continue;
    const ordered = kpisFirst(tiles);
    dashboards.push({
      id: `person-${person.id}`,
      title: `${person.name} (${person.role})`,
      audience: person.id,
      filters: sharedFilters(model, profile, ordered),
      tiles: ordered,
    });
  }
  return dashboards;
}

// ------------------------------------------------------------------------------------------------ data for a tile

function firstNumber(rows: TileData['result']['rows'], measure: string): number | null {
  const value = rows.length > 0 ? rows[0][measure] : null;
  return typeof value === 'number' ? value : null;
}

/**
 * Runs a tile's query with the dashboard's filters added. A filter on a dimension the tile's measures cannot
 * reach is left off that tile. For a single figure it also fetches the figure for the comparison period and
 * twelve monthly points for a sparkline.
 */
export async function tileData(engine: Engine, project: Project, tile: Tile, today: string, filters?: QueryFilter[]): Promise<TileData> {
  const model = project.semantic;
  const reach = unique(tile.query.measures).map((name) => (model.measures.some((m) => m.name === name) ? reachable(model, name) : []));
  const usable = (filters ?? []).filter((f) => reach.every((names) => names.includes(f.dimension)));
  const query: MetricQuery = usable.length > 0 ? { ...tile.query, filters: [...(tile.query.filters ?? []), ...usable] } : tile.query;
  const result = await runQuery(engine, model, query, today);
  if (tile.kind !== 'kpi') return { tile, result };

  const name = query.measures[0];
  const measure = model.measures.find((m) => m.name === name) as MeasureDef;
  const base: MetricQuery = { measures: [name] };
  if (query.filters) base.filters = query.filters;
  const from = query.time?.from;
  const to = query.time?.to ?? today;
  const data: TileData = { tile, result };

  if (tile.compare === 'previous_year') {
    const time = from ? { from: addPeriods(from, 'year', -1), to: addPeriods(to, 'year', -1) } : { to: addPeriods(to, 'year', -1) };
    data.previous = firstNumber((await runQuery(engine, model, { ...base, time }, today)).rows, name);
  } else if (tile.compare === 'previous_period') {
    // The span of the same length just before this one; for a figure as of a day, a month earlier.
    const time = from ? { from: addDays(from, -(diffDays(from, to) + 1)), to: addDays(from, -1) } : { to: addPeriods(to, 'month', -1) };
    data.previous = firstNumber((await runQuery(engine, model, { ...base, time }, today)).rows, name);
  }

  const firstMonth = addPeriods(startOf(to, 'month'), 'month', -11);
  if (measure.type === 'xirr') {
    // A rate of return has no value per month, so the sparkline is the rate as it stood at each month end.
    data.series = [];
    for (let i = 0; i < 12; i++) {
      const period = addPeriods(firstMonth, 'month', i);
      const end = i === 11 ? to : endOf(period, 'month');
      if (from !== undefined && from > end) {
        data.series.push({ period, value: null });
        continue;
      }
      const time = from ? { from, to: end } : { to: end };
      data.series.push({ period, value: firstNumber((await runQuery(engine, model, { ...base, time }, today)).rows, name) });
    }
  } else {
    const monthly = await runQuery(engine, model, { ...base, time: { grain: 'month', from: firstMonth, to } }, today);
    data.series = monthly.rows.map((row) => ({ period: String(row.period), value: typeof row[name] === 'number' ? (row[name] as number) : null }));
  }
  return data;
}

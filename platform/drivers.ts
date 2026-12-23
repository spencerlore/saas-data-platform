// What moved a measure between two periods: the measure in each period, then the measure by each dimension
// in each period, with the values that moved most first.
//
// Everything is asked through the semantic layer, two queries for the total and two for each dimension.
// Nothing here guesses at a cause. It lines two periods up and takes one from the other.
//
// A change only splits into parts that add up for a measure that is a plain sum or count (or sums added
// and taken away). For a ratio, a distinct count, a balance or an average each value's own change is
// reported, and those changes do not add up to the change in the total. partsAddUp says which is which.
//
// When the parts do add up, explainChange picks out what a person would name: the one value behind most of
// the move, at the finest split that has one, with the coarser splits that agree and any value that moved
// hard the other way. When they do not, rankByConcentration orders the splits by how uneven each is.

import { runQuery } from './semantic.ts';
import type { Engine, MetricQuery, QueryFilter, SemanticModel, Value } from './types.ts';

export interface PeriodRange {
  from: string;
  to: string;
}

export interface DriverRequest {
  measure: string;
  current: PeriodRange;
  previous: PeriodRange;
  dimensions: string[];
  filters?: QueryFilter[];
}

export interface DriverRow {
  value: string;
  current: number | null;
  previous: number | null;
  /** Current less previous. Null when there is nothing to take one from the other. */
  change: number | null;
}

export interface DriverTotal {
  current: number | null;
  previous: number | null;
}

export interface Drivers {
  total: DriverTotal;
  by: { dimension: string; rows: DriverRow[] }[];
  /** Every statement that ran, in order. */
  sql: string[];
}

/** What a row with no value for the dimension is called. */
export const NO_DIMENSION_VALUE = '(none)';

/**
 * Whether a measure's parts add up to its whole: a sum or a count, or sums and counts added and taken away.
 * A ratio, a distinct count, an average, a balance ('last') and a rate of return do not.
 */
export function partsAddUp(model: SemanticModel, measure: string, seen: string[] = []): boolean {
  const def = model.measures.find((m) => m.name === measure);
  if (def === undefined) return false;
  if (def.type === 'sum' || def.type === 'count') return def.time !== 'last';
  if (def.type !== 'derived' || seen.includes(measure)) return false;
  // Only {names}, plus, minus and brackets. A constant or a product breaks the adding up.
  if (def.expr.replace(/\{[^}]*\}/g, '').replace(/[\s+\-()]/g, '') !== '') return false;
  const names = [...def.expr.matchAll(/\{([^}]*)\}/g)].map((m) => m[1].trim());
  return names.length > 0 && names.every((name) => partsAddUp(model, name, [...seen, measure]));
}

/** Whether a value with no rows in a period stands at zero there: true for sums and counts of any kind. */
function startsFromZero(model: SemanticModel, measure: string): boolean {
  if (partsAddUp(model, measure)) return true;
  const def = model.measures.find((m) => m.name === measure);
  return def !== undefined && def.type === 'count_distinct' && def.time !== 'last';
}

function numberOf(value: Value | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** One figure less another, without the stray last digits binary arithmetic leaves: 74853.39 - 71874.19 is 2979.2. */
function less(a: number, b: number): number {
  return Number((a - b).toPrecision(15));
}

function changeOf(current: number | null, previous: number | null, fromZero: boolean): number | null {
  if (current === null && previous === null) return null;
  if (current !== null && previous !== null) return less(current, previous);
  return fromZero ? less(current ?? 0, previous ?? 0) : null;
}

/** The change in the total, worked out the same way as a row's. */
export function totalChange(model: SemanticModel, measure: string, total: DriverTotal): number | null {
  return changeOf(total.current, total.previous, startsFromZero(model, measure));
}

function periodQuery(request: Omit<DriverRequest, 'dimensions'>, range: PeriodRange, dimension?: string): MetricQuery {
  const q: MetricQuery = { measures: [request.measure], time: { from: range.from, to: range.to } };
  if (dimension !== undefined) q.dimensions = [dimension];
  if (request.filters !== undefined && request.filters.length > 0) q.filters = request.filters;
  return q;
}

/** The measure in both periods, with no split. */
export async function comparePeriods(
  engine: Engine,
  model: SemanticModel,
  request: Omit<DriverRequest, 'dimensions'>,
  today: string,
): Promise<{ total: DriverTotal; sql: string[] }> {
  const current = await runQuery(engine, model, periodQuery(request, request.current), today);
  const previous = await runQuery(engine, model, periodQuery(request, request.previous), today);
  return {
    total: {
      current: numberOf(current.rows[0]?.[request.measure]),
      previous: numberOf(previous.rows[0]?.[request.measure]),
    },
    sql: [...current.sql, ...previous.sql],
  };
}

/** The measure by one dimension in both periods. Rows with the largest change come first, ties by value name. */
export async function driversBy(
  engine: Engine,
  model: SemanticModel,
  request: Omit<DriverRequest, 'dimensions'>,
  dimension: string,
  today: string,
): Promise<{ dimension: string; rows: DriverRow[]; sql: string[] }> {
  const current = await runQuery(engine, model, periodQuery(request, request.current, dimension), today);
  const previous = await runQuery(engine, model, periodQuery(request, request.previous, dimension), today);
  const fromZero = startsFromZero(model, request.measure);

  const label = (value: Value | undefined): string => (value === null || value === undefined ? NO_DIMENSION_VALUE : String(value));
  const found = new Map<string, { current: number | null; previous: number | null }>();
  for (const row of current.rows) found.set(label(row[dimension]), { current: numberOf(row[request.measure]), previous: null });
  for (const row of previous.rows) {
    const value = label(row[dimension]);
    const entry = found.get(value);
    if (entry) entry.previous = numberOf(row[request.measure]);
    else found.set(value, { current: null, previous: numberOf(row[request.measure]) });
  }

  const rows: DriverRow[] = [...found].map(([value, v]) => ({ value, current: v.current, previous: v.previous, change: changeOf(v.current, v.previous, fromZero) }));
  rows.sort((a, b) => {
    if (a.change === null || b.change === null) {
      if (a.change !== null) return -1;
      if (b.change !== null) return 1;
    } else if (Math.abs(a.change) !== Math.abs(b.change)) {
      return Math.abs(b.change) - Math.abs(a.change);
    }
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  });
  return { dimension, rows, sql: [...current.sql, ...previous.sql] };
}

/**
 * How unevenly a change is spread over a dimension's values: 0 when every value moved by the same amount,
 * 1 when one value moved and the rest stood still. It is the sum of squared shares of the movement, scaled
 * so that the number of values does not matter. Movement is counted without its sign, so a rise in one
 * value and a fall in another both count.
 */
export function concentration(rows: { change: number | null }[]): number {
  const moves = rows.filter((row) => row.change !== null).map((row) => Math.abs(row.change as number));
  const total = moves.reduce((sum, move) => sum + move, 0);
  if (moves.length < 2 || total === 0) return 0;
  const squares = moves.reduce((sum, move) => sum + (move / total) ** 2, 0);
  const even = 1 / moves.length;
  return Math.max(0, (squares - even) / (1 - even));
}

/**
 * The same splits with the most concentrated first. Ties keep their order. Used for measures whose parts do
 * not add up, where no value can be said to account for a share of the change. Concentration favours a
 * dimension with few values, so for measures that do add up explainChange is used instead.
 */
export function rankByConcentration<T extends { rows: { change: number | null }[] }>(by: T[]): T[] {
  return by
    .map((entry, index) => ({ entry, index, score: concentration(entry.rows) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.entry);
}

/** A share of the change at or above this explains it: the value is named as what the change is. */
export const EXPLAINS = 0.5;
/** Below EXPLAINS, a share at or above this is still worth naming as the largest part. Below it nothing stands out. */
export const NOTABLE = 0.25;
/** How many other dimensions are given as context beside the one that leads. */
export const CONTEXT_LIMIT = 2;

/** The value of one dimension that moved most in one direction. */
export interface Mover {
  dimension: string;
  row: DriverRow;
  /** The value's change, never null or zero. */
  change: number;
  /** The change over the total change. Above 1 when the value moved by more than the total did. Negative for a counter-mover. */
  share: number;
}

export interface Explanation {
  /**
   * The value to name first: at the most specific dimension where one value accounts for at least EXPLAINS
   * of the change, or failing that the value with the largest share anywhere, when that is at least NOTABLE.
   * Undefined when nothing stands out and the change is spread.
   */
  lead?: Mover;
  /** True when the lead accounts for at least EXPLAINS of the change. */
  explains: boolean;
  /**
   * Up to CONTEXT_LIMIT other dimensions whose top mover also accounts for at least EXPLAINS, coarsest first.
   * Dimensions that describe the same thing as the lead (a company's sector beside the company) are taken
   * before the rest.
   */
  context: Mover[];
  /**
   * At the most specific dimension looked at: the value that moved most against the total, when its move is
   * at least NOTABLE of the total's size. It is what a net figure hides.
   */
  counter?: Mover;
  /** Every dimension's top mover in the direction of the total, in the order the dimensions were given. */
  movers: Mover[];
  /** The most specific dimension looked at. Its values are the things themselves, and go by name alone. */
  finest?: string;
}

/**
 * What explains a change in a measure whose parts add up. `total` is the change in the total, and `by` the
 * change of each value along each dimension looked at (driversBy's rows).
 *
 * For each dimension the top mover is the value with the largest change in the same direction as the total,
 * and its share is that change over the total. Two values tied for the largest are no top mover: neither
 * stands out from the other.
 *
 * How specific a dimension is goes by how many values it has: `sizes` when given (the counts in the data),
 * otherwise the number of values in the split. Customers are more specific than regions. Ties in
 * specificity go to the larger share, then to the order given. `tables` says which table each dimension
 * sits on, so that the context can start with the dimensions on the lead's own table.
 */
export function explainChange(
  total: number | null,
  by: { dimension: string; rows: DriverRow[] }[],
  known: { sizes?: Record<string, number | undefined>; tables?: Record<string, string | undefined> } = {},
): Explanation {
  const none: Explanation = { explains: false, context: [], movers: [] };
  if (total === null || total === 0 || !Number.isFinite(total)) return none;
  const size = (split: { dimension: string; rows: DriverRow[] }): number => known.sizes?.[split.dimension] ?? split.rows.length;
  const table = (dimension: string): string | undefined => known.tables?.[dimension];
  const moving = (row: DriverRow): row is DriverRow & { change: number } => row.change !== null && row.change !== 0;

  /** The row that moved most in one direction, unless another moved exactly as far. */
  const top = (split: { dimension: string; rows: DriverRow[] }, sign: number): Mover | undefined => {
    const rows = split.rows.filter(moving).filter((row) => Math.sign(row.change) === sign);
    if (rows.length === 0) return undefined;
    const ordered = [...rows].sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
    if (ordered.length > 1 && Math.abs(ordered[0].change) === Math.abs(ordered[1].change)) return undefined;
    return { dimension: split.dimension, row: ordered[0], change: ordered[0].change, share: ordered[0].change / total };
  };

  const ranked = by.map((split, index) => ({ split, index, size: size(split), mover: top(split, Math.sign(total)) }));
  const withMover = ranked.filter((x): x is typeof x & { mover: Mover } => x.mover !== undefined);
  const movers = withMover.map((x) => x.mover);

  const explaining = withMover.filter((x) => x.mover.share >= EXPLAINS);
  let lead: Mover | undefined;
  if (explaining.length > 0) {
    lead = [...explaining].sort((a, b) => b.size - a.size || b.mover.share - a.mover.share || a.index - b.index)[0].mover;
  } else {
    const largest = [...withMover].sort((a, b) => b.mover.share - a.mover.share || b.size - a.size || a.index - b.index)[0];
    if (largest !== undefined && largest.mover.share >= NOTABLE) lead = largest.mover;
  }
  const kin = (x: { mover: Mover }): number => (lead !== undefined && table(lead.dimension) !== undefined && table(x.mover.dimension) === table(lead.dimension) ? 0 : 1);
  const coarsestFirst = (a: { size: number; index: number }, b: { size: number; index: number }): number => a.size - b.size || a.index - b.index;
  const context = explaining
    .filter((x) => x.mover !== lead)
    .sort((a, b) => kin(a) - kin(b) || coarsestFirst(a, b))
    .slice(0, CONTEXT_LIMIT)
    .sort(coarsestFirst)
    .map((x) => x.mover);

  const finest = [...ranked].sort((a, b) => b.size - a.size || a.index - b.index)[0];
  const against = finest === undefined ? undefined : top(finest.split, -Math.sign(total));
  const counter = against !== undefined && Math.abs(against.change) >= NOTABLE * Math.abs(total) ? against : undefined;

  const out: Explanation = { explains: lead !== undefined && lead.share >= EXPLAINS, context, movers };
  if (finest !== undefined) out.finest = finest.split.dimension;
  if (lead !== undefined) out.lead = lead;
  if (counter !== undefined) out.counter = counter;
  return out;
}

/**
 * The measure in both periods, in total and by each dimension asked for, in the order asked.
 *
 * For a measure whose parts add up, a value's change is its share of the change in the total, and a value
 * with no rows in one period counts as zero there. For any other measure a value's change is its own, the
 * changes do not add up to the total's, and a value missing from one period has no change (null).
 */
export async function findDrivers(engine: Engine, model: SemanticModel, request: DriverRequest, today: string): Promise<Drivers> {
  const { total, sql } = await comparePeriods(engine, model, request, today);
  const by: Drivers['by'] = [];
  for (const dimension of request.dimensions.filter((d, i, all) => all.indexOf(d) === i)) {
    const split = await driversBy(engine, model, request, dimension, today);
    by.push({ dimension: split.dimension, rows: split.rows });
    sql.push(...split.sql);
  }
  return { total, by, sql };
}

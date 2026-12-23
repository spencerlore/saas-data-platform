// The question box: a typed question in, an answer with its working out.
//
// There is no language model here. The planner turns the question into an Intent by matching words, and
// this file carries the intent out with real calls: a search of the notes, a check against the semantic
// model, queries through the semantic layer. Each call is recorded as a step, so the working can be shown.
//
// The answer's text is put together from templates. A sentence is a fixed frame with slots, and every figure
// in a slot is read from the rows a query returned and written with formatValue. Nothing is typed into a
// template as a number, and nothing is summarised by anything cleverer than picking the top rows.
//
// What it does for each kind of intent:
//   result      checks the query, runs it, describes the rows
//   drivers     the measure in two periods, then by each dimension worth splitting by
//   definition  the glossary's meaning, who owns it, and how the measure is defined in the model
//   lineage     the models and source tables behind a measure
//   clarify     the readings to choose between
//   decline     what was not matched, and questions it can answer

import { BAR_LIMIT, chartFor, keptWord, TOP_ROWS } from './dashboards.ts';
import { comparePeriods, concentration, driversBy, explainChange, NO_DIMENSION_VALUE, partsAddUp, rankByConcentration, totalChange } from './drivers.ts';
import type { DriverRow, DriverTotal, Explanation, Mover, PeriodRange } from './drivers.ts';
import { formatPeriod, formatValue } from './format.ts';
import { tokenize } from './knowledge.ts';
import { lineageOf } from './lineage.ts';
import { describeIntent, keywordPlanner, readQuestion, resolveTime } from './planner.ts';
import { baseMeasures, checkQuery, listOrder, measureFacts, reachable, runQuery } from './semantic.ts';
import { addDays, addPeriods, diffDays, endOf, startOf } from './text.ts';
import { isPlural, leadsWithRank, namedValue, percentMisleads, saysChange, singular, upperFirst } from './words.ts';
import type {
  AgentAnswer,
  AgentStep,
  AgentTurn,
  AnswerKind,
  BusinessQuestion,
  DimensionDef,
  Engine,
  EvalCase,
  GlossaryTerm,
  Grain,
  Intent,
  KnowledgeHit,
  Lineage,
  LineageNode,
  MeasureDef,
  MetricQuery,
  MetricResult,
  Planner,
  PlannerContext,
  Profile,
  Project,
  QueryFilter,
  QueryProblem,
  ResultColumn,
  Row,
  SemanticModel,
  Tile,
  Value,
} from './types.ts';

export interface AgentContext {
  engine: Engine;
  project: Project;
  profile: Profile;
  /** The platform's current day. */
  today: string;
  planner: Planner;
  search: { search(text: string, limit?: number): KnowledgeHit[] };
  /** The intent of the turn before, so a follow-up can build on it. */
  previous?: Intent;
  /** A clock in milliseconds, for timing each step. Without one every step takes 0. */
  timer?: () => number;
}

/** How many notes an answer cites. */
export const SOURCE_LIMIT = 3;
/** A dimension with more values than this is not split by when looking for what moved a measure. */
export const DRIVER_VALUES_MAX = 60;
/** For a measure whose parts do not add up: below this concentration no dimension is said to stand out. See concentration in drivers.ts. */
export const STANDS_OUT = 0.1;
/** How many questions suggestions offers at most. */
export const SUGGESTION_LIMIT = 12;

interface Run {
  ctx: AgentContext;
  /** The question as typed, so an answer can say a period in the words that were used for it. */
  question: string;
  model: SemanticModel;
  pctx: PlannerContext;
  currency: string;
  steps: AgentStep[];
  clock: () => number;
}

function record(run: Run, tool: AgentStep['tool'], input: Record<string, unknown>, started: number, out: { summary: string; sql?: string[]; rows?: number }): void {
  const step: AgentStep = { tool, input, summary: out.summary, ms: Math.max(0, run.clock() - started) };
  if (out.sql !== undefined) step.sql = out.sql;
  if (out.rows !== undefined) step.rows = out.rows;
  run.steps.push(step);
}

// ------------------------------------------------------------------------------------------------ words

/** Lower-cases the first letter of a label unless the label shouts ("IRR", "NAV"). */
function lowerFirst(label: string): string {
  const first = label.split(/\s/)[0];
  return first.length > 1 && first.slice(1) !== first.slice(1).toLowerCase() ? label : label.charAt(0).toLowerCase() + label.slice(1);
}

function joinWords(parts: string[], last: 'and' | 'or' = 'and'): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} ${last} ${parts[parts.length - 1]}`;
}

const quoted = (text: string): string => `"${text}"`;

function unique<T>(items: T[]): T[] {
  return items.filter((item, i) => items.indexOf(item) === i);
}

function measureOf(model: SemanticModel, name: string | undefined): MeasureDef | undefined {
  return model.measures.find((m) => m.name === name);
}

function dimensionOf(model: SemanticModel, name: string): DimensionDef | undefined {
  return model.dimensions.find((d) => d.name === name);
}

function dimensionLabel(model: SemanticModel, name: string): string {
  return lowerFirst(dimensionOf(model, name)?.label ?? name.replace(/_/g, ' '));
}

/** The dimensions a measure can be split by, or none when the model cannot place the measure. */
function reach(model: SemanticModel, measure: string): string[] {
  try {
    return reachable(model, measure);
  } catch {
    return [];
  }
}

/** True when the measure is a figure as of a day (a balance or a running total), not a sum over a span. */
function isBalance(model: SemanticModel, measure: string): boolean {
  const def = measureOf(model, measure);
  if (def === undefined || def.type === 'xirr') return false;
  try {
    const bases = baseMeasures(model, measure);
    return bases.length > 0 && bases.every((base) => base.time === 'last' || base.time === 'cumulative');
  } catch {
    return false;
  }
}

/** "the North region", "Fund I", "Brackenvolt", or "rows with no region" for a missing value. See namedValue. */
function valueWords(run: Run, dimension: string, value: string): string {
  const label = dimensionLabel(run.model, dimension);
  return value === NO_DIMENSION_VALUE ? `rows with no ${label}` : namedValue(label, value, run.ctx.profile.dimensions[dimension]?.distinct);
}

/** " for the Trade segment, excluding the Online segment", or nothing. */
function filterWords(run: Run, filters: QueryFilter[]): string {
  const { model } = run;
  const keep: string[] = [];
  const drop: string[] = [];
  for (const filter of filters) {
    const text =
      filter.values.length === 1
        ? valueWords(run, filter.dimension, filter.values[0])
        : `${dimensionLabel(model, filter.dimension)} ${joinWords(filter.values, 'or')}`;
    (filter.op === 'in' ? keep : drop).push(text);
  }
  const parts: string[] = [];
  if (keep.length > 0) parts.push(`for ${joinWords(keep)}`);
  if (drop.length > 0) parts.push(`excluding ${joinWords(drop)}`);
  return parts.length > 0 ? ` ${parts.join(', ')}` : '';
}

/** " I could not match ..." for the words the planner left out, or nothing. */
function leftOut(intent: Intent): string {
  const wordsLeft = unique(intent.unmatched);
  if (wordsLeft.length === 0) return '';
  return ` I could not match ${joinWords(wordsLeft.map(quoted))}, so ${wordsLeft.length === 1 ? 'it is' : 'they are'} left out.`;
}

// ------------------------------------------------------------------------------------------------ time in words

const dayLabel = (day: string): string => formatPeriod(day, 'day');

/**
 * A range as a person would say it: "last quarter", "in 2025", "since Jan 2026", "from 3 Mar 2026 to 9 Mar 2026".
 * Early in a year "this quarter" and "this year" are the same days: the one the question used is the one said back.
 */
function rangeWords(from: string | undefined, to: string | undefined, today: string, question = ''): string {
  if (from === undefined && to === undefined) return '';
  if (from === undefined) return `up to ${dayLabel(to as string)}`;
  if (to === undefined) return `since ${dayLabel(from)}`;
  const same = (phrase: string): boolean => {
    const back = resolveTime(phrase, today);
    return back !== undefined && back.from === from && back.to === to;
  };
  const relative = ['today', 'yesterday', 'this week', 'this month', 'this quarter', 'this year', 'last week', 'last month', 'last quarter', 'last year'];
  const fits = relative.filter(same);
  const asked = ` ${question.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
  const said = fits.find((phrase) => asked.includes(` ${phrase} `)) ?? fits[0];
  if (said !== undefined) return said;
  if (from === to) return `on ${dayLabel(from)}`;
  for (const grain of ['year', 'quarter', 'month'] as Grain[]) {
    if (startOf(from, grain) === from && endOf(from, grain) === to) return `in ${formatPeriod(from, grain)}`;
  }
  const monthStart = startOf(from, 'month') === from;
  if (to === today) return `since ${monthStart ? formatPeriod(from, 'month') : dayLabel(from)}`;
  if (monthStart && endOf(to, 'month') === to) return `from ${formatPeriod(from, 'month')} to ${formatPeriod(to, 'month')}`;
  return `from ${dayLabel(from)} to ${dayLabel(to)}`;
}

/** A period as a label: "Q4 2025", "Feb 2026", or its two ends when it is not a whole period. */
function spanLabel(range: PeriodRange): string {
  for (const grain of ['year', 'quarter', 'month', 'week', 'day'] as Grain[]) {
    if (startOf(range.from, grain) === range.from && endOf(range.from, grain) === range.to) return formatPeriod(range.from, grain);
  }
  return `${dayLabel(range.from)} to ${dayLabel(range.to)}`;
}

/** The first and last day the facts under these measures hold, from the profile. */
function dataSpan(run: Run, measures: string[]): { min?: string; max?: string } {
  let min: string | undefined;
  let max: string | undefined;
  for (const measure of measures) {
    let facts: { name: string }[] = [];
    try {
      facts = measureFacts(run.model, measure);
    } catch {
      facts = [];
    }
    for (const fact of facts) {
      const span = run.ctx.profile.time[fact.name];
      if (!span) continue;
      if (min === undefined || span.min < min) min = span.min;
      if (max === undefined || span.max > max) max = span.max;
    }
  }
  return { min, max };
}

interface When {
  /** The words that go into a sentence: "last quarter", "as of 31 Mar 2026". */
  text: string;
  /** The range alone, when the question gave one. */
  range: string;
  /** The period is over, so the sentence is in the past tense. */
  past: boolean;
}

/** The time a result covers, in words. When the question gave none, it says what was used. */
function whenOf(run: Run, intent: Intent): When {
  const { today } = run.ctx;
  const from = intent.time?.from;
  const to = intent.time?.to;
  const range = rangeWords(from, to, today, run.question);
  const span = dataSpan(run, intent.measures);
  const lastDay = span.max !== undefined && span.max < today ? span.max : today;
  if (intent.measures.length > 0 && intent.measures.every((m) => isBalance(run.model, m))) {
    // A balance on the latest day the data holds is how things stand: present tense. An earlier day is the past.
    const day = to !== undefined && to < lastDay ? to : lastDay;
    return { text: `as of ${dayLabel(day)}`, range, past: day < lastDay };
  }
  if (range === '') {
    const held = span.min !== undefined && span.min <= lastDay ? ` (${dayLabel(span.min)} to ${dayLabel(lastDay)})` : '';
    return { text: `over everything on record${held}`, range, past: false };
  }
  return { text: range, range, past: to !== undefined && to < today };
}

// ------------------------------------------------------------------------------------------------ intent to query

/**
 * The query an intent asks for. A ranking orders by the first measure. With the model given, a list nobody
 * asked an order for says so in the query when its first measure lists smallest first (MeasureBase.sort):
 * the semantic layer would order it that way regardless, and this way whoever reads the query sees it.
 */
export function queryFor(intent: Intent, model?: SemanticModel): MetricQuery {
  const q: MetricQuery = { measures: [...intent.measures] };
  if (intent.dimensions.length > 0) q.dimensions = [...intent.dimensions];
  const time: NonNullable<MetricQuery['time']> = {};
  if (intent.time?.grain !== undefined) time.grain = intent.time.grain;
  if (intent.time?.from !== undefined) time.from = intent.time.from;
  if (intent.time?.to !== undefined) time.to = intent.time.to;
  if (Object.keys(time).length > 0) q.time = time;
  if (intent.filters.length > 0) q.filters = intent.filters.map((f) => ({ dimension: f.dimension, op: f.op, values: [...f.values] }));
  if (intent.order !== undefined && intent.measures.length > 0) q.orderBy = [{ field: intent.measures[0], dir: intent.order === 'top' ? 'desc' : 'asc' }];
  else if (model !== undefined && intent.dimensions.length > 0 && intent.time?.grain === undefined && listOrder(measureOf(model, intent.measures[0])) === 'asc') {
    q.orderBy = [{ field: intent.measures[0], dir: 'asc' }];
  }
  if (intent.limit !== undefined) q.limit = intent.limit;
  return q;
}

function resultIntent(measures: string[], dimensions: string[], filters: QueryFilter[], time?: Intent['time']): Intent {
  const intent: Intent = { kind: 'result', measures, dimensions, filters, unmatched: [] };
  if (time !== undefined && Object.keys(time).length > 0) intent.time = time;
  return intent;
}

/** Which end of a long list is offered when only its first rows are: the top, or the bottom for a measure that lists smallest first. */
function endFirst(model: SemanticModel, measure: string | undefined): 'top' | 'bottom' {
  return listOrder(measureOf(model, measure)) === 'asc' ? 'bottom' : 'top';
}

/** Measures in the order to offer them: the ones people asked about first, most important first. */
function offerOrder(project: Project): string[] {
  const priority = new Map<string, number>();
  for (const q of project.knowledge.questions) {
    for (const name of q.measures) priority.set(name, Math.min(priority.get(name) ?? 9, q.priority));
  }
  return project.semantic.measures
    .map((m, index) => ({ name: m.name, rank: priority.get(m.name) ?? 9, index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((m) => m.name);
}

/** Whether the planner reads a question into something that can be answered, given the turn it follows. */
function understood(planner: Planner, pctx: PlannerContext, text: string, previous: Intent | undefined, kind?: AnswerKind): boolean {
  let intent: Intent;
  try {
    intent = planner.plan(text, { ...pctx, previous });
  } catch {
    return false;
  }
  if (intent.kind === 'clarify' || intent.kind === 'decline' || intent.unmatched.length > 0) return false;
  if (kind !== undefined && intent.kind !== kind) return false;
  if (intent.kind === 'result') return checkQuery(pctx.model, queryFor(intent)).length === 0;
  return true;
}

// ------------------------------------------------------------------------------------------------ a result in words

function resultText(run: Run, intent: Intent, result: MetricResult): string {
  const { model, currency } = run;
  const { today } = run.ctx;
  const measures = result.columns.filter((c) => c.role === 'measure');
  const dimensions = result.columns.filter((c) => c.role === 'dimension');
  const grain = result.query.time?.grain;
  const first = measures[0];
  const label = lowerFirst(first.label);
  const when = whenOf(run, intent);
  const filt = filterWords(run, intent.filters);
  const scope = `${filt} ${when.text}`;

  const numberAt = (row: Row, column: ResultColumn): number | null => {
    const value = row[column.name];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };
  const shown = (row: Row, column: ResultColumn): string => formatValue(row[column.name], column.format, currency);
  const period = (row: Row): string => formatPeriod(String(row.period), grain as Grain);
  const nameOf = (row: Row): string => {
    const values = dimensions.map((d) => (row[d.name] === null ? NO_DIMENSION_VALUE : formatValue(row[d.name], undefined, currency)));
    if (!grain) return values.join(', ');
    return values.length > 0 ? `${values.join(', ')} in ${period(row)}` : period(row);
  };
  /** The row where a measure is highest or lowest, the first of them when several tie. */
  const extreme = (rows: Row[], column: ResultColumn, pick: 'max' | 'min'): Row | undefined => {
    let best: Row | undefined;
    for (const row of rows) {
      const value = numberAt(row, column);
      if (value === null) continue;
      const held = best === undefined ? null : numberAt(best, column);
      if (held === null || (pick === 'max' ? value > held : value < held)) best = row;
    }
    return best;
  };

  const rows = result.rows.filter((row) => numberAt(row, first) !== null);
  if (rows.length === 0) return `Nothing matched${scope}: there is no ${label} to show.`;

  const keys = dimensions.length + (grain ? 1 : 0);

  // One row: a single figure, or a few side by side.
  if (keys === 0) {
    const row = rows[0];
    const others = measures.slice(1).filter((m) => numberAt(row, m) !== null);
    const rest = others.length > 0 ? `, with ${joinWords(others.map((m) => `${lowerFirst(m.label)} at ${shown(row, m)}`))}` : '';
    const many = isPlural(first.label);
    const value = numberAt(row, first) as number;
    if (first.format === 'integer' && many && Number.isInteger(value) && value >= 0) {
      // A count of things is said as things: "There are 2 companies under 6 months of cash", not "Companies ... is 2".
      if (value === 1) return `There ${when.past ? 'was' : 'is'} 1 ${lowerFirst(singular(first.label))}${scope}${rest}.`;
      return `There ${when.past ? 'were' : 'are'} ${value === 0 ? 'no' : shown(row, first)} ${label}${scope}${rest}.`;
    }
    return `${first.label}${scope} ${many ? (when.past ? 'were' : 'are') : when.past ? 'was' : 'is'} ${shown(row, first)}${rest}.`;
  }

  // A measure over time.
  if (grain && dimensions.length === 0 && intent.order === undefined) {
    const start = rows[0];
    const end = rows[rows.length - 1];
    const span = `${filt}${when.range === '' ? '' : ` ${when.range}`}`;
    if (rows.length === 1) return `${first.label}${span} was ${shown(start, first)} in ${period(start)}, the only ${grain} with any.`;
    const a = numberAt(start, first) as number;
    const b = numberAt(end, first) as number;
    let text: string;
    if (a === b) {
      text = `${first.label}${span} was ${shown(start, first)} in both ${period(start)} and ${period(end)}`;
    } else {
      // A figure that is itself a change "went from" one value to another: it did not rise or fall as a change in a change.
      text = `${first.label}${span} ${saysChange(first.label) ? 'went' : b > a ? 'rose' : 'fell'} from ${shown(start, first)} in ${period(start)} to ${shown(end, first)} in ${period(end)}`;
      if (a > 0 && first.format !== 'percent' && !percentMisleads(b, a)) text += `, ${b > a ? 'up' : 'down'} ${formatValue(Math.abs(b - a) / a, 'percent', currency)}`;
    }
    const peak = extreme(rows, first, 'max') as Row;
    const low = extreme(rows, first, 'min') as Row;
    if (peak !== start && peak !== end) text += `, peaking in ${period(peak)} at ${shown(peak, first)}`;
    else if (low !== start && low !== end) text += `, with a low of ${shown(low, first)} in ${period(low)}`;
    text += '.';
    for (const other of measures.slice(1, 2)) {
      if (numberAt(start, other) === null || numberAt(end, other) === null) continue;
      text += ` ${other.label} went from ${shown(start, other)} to ${shown(end, other)}.`;
    }
    const lastDay = intent.time?.to !== undefined && intent.time.to < today ? intent.time.to : today;
    if (grain !== 'day' && !isBalance(model, first.name) && end === result.rows[result.rows.length - 1] && endOf(String(end.period), grain) > lastDay) {
      text += ` ${period(end)} is not a full ${grain} yet.`;
    }
    return text;
  }

  // One thing to rank by: the values of a dimension, or periods put in order.
  if (keys === 1) {
    const ascending = result.query.orderBy?.[0]?.dir === 'asc';
    const complete = result.query.limit === undefined || result.rows.length < result.query.limit;
    const [one, two, three] = rows;
    const has = when.past ? 'had' : 'has';
    // A value that opens a sentence gets a capital: "Climate hardware leads", though the data has it in lower case.
    const opens = (row: Row): string => upperFirst(nameOf(row));
    let text: string;
    if (rows.length === 1) {
      if (result.query.limit !== 1) text = `Only ${nameOf(one)} ${has} any ${label}${scope}: ${shown(one, first)}.`;
      // "The highest shortest runway" reads badly, so a label that opens with such a word leads the sentence instead.
      else if (leadsWithRank(first.label)) text = `${first.label}${scope}: ${nameOf(one)} ${has} the ${ascending ? 'lowest' : 'highest'}, ${shown(one, first)}.`;
      else text = `${opens(one)} ${has} the ${ascending ? 'lowest' : 'highest'} ${label}${scope}: ${shown(one, first)}.`;
    } else {
      const others = `${nameOf(two)} (${shown(two, first)})${three ? ` and ${nameOf(three)} (${shown(three, first)})` : ''}`;
      if (ascending) {
        text = `${first.label}${scope}: ${nameOf(one)} ${has} the lowest, ${shown(one, first)}, then ${others}.`;
      } else {
        // A share of the total only means something when the parts add up and every part is on the page.
        const values = rows.map((row) => numberAt(row, first) as number);
        const total = values.reduce((sum, value) => sum + value, 0);
        const share =
          complete && partsAddUp(model, first.name) && total > 0 && values.every((value) => value >= 0)
            ? `, ${formatValue(values[0] / total, 'percent', currency)} of the total`
            : '';
        text = `${opens(one)} ${when.past ? 'led' : 'leads'} on ${label}${scope} with ${shown(one, first)}${share}, ahead of ${others}.`;
      }
      if (complete && rows.length >= 4) {
        const last = rows[rows.length - 1];
        text += ascending
          ? ` ${opens(last)} ${has} the highest, ${shown(last, first)}.`
          : ` ${opens(last)} ${when.past ? 'was' : 'is'} lowest with ${shown(last, first)}.`;
      }
      for (const other of measures.slice(1, 2)) {
        const top = extreme(result.rows, other, 'max');
        if (top !== undefined) text += ` On ${lowerFirst(other.label)}, ${nameOf(top)} ${when.past ? 'was' : 'is'} highest with ${shown(top, other)}.`;
      }
    }
    return text;
  }

  // Anything wider is a table: say what it holds and where its ends are.
  const by = joinWords([...(grain ? [grain as string] : []), ...dimensions.map((d) => lowerFirst(d.label))]);
  const high = extreme(rows, first, 'max') as Row;
  const low = extreme(rows, first, 'min') as Row;
  const count = formatValue(result.rows.length, 'integer', currency);
  let text = `${first.label} by ${by}${scope}: ${count} ${result.rows.length === 1 ? 'row' : 'rows'}.`;
  text += ` The highest is ${nameOf(high)} with ${shown(high, first)}`;
  if (low !== high) text += `, the lowest ${nameOf(low)} with ${shown(low, first)}`;
  return `${text}.`;
}

function tileFor(run: Run, intent: Intent, q: MetricQuery): Tile {
  const chart = chartFor(run.model, q, run.ctx.profile);
  // chartFor speaks for a dashboard, which keeps the first rows of a long list. Here every row is returned.
  const trimmed = `: a table of the ${keptWord(measureOf(run.model, q.measures[0]))} ${TOP_ROWS}.`;
  const why = q.limit === undefined && chart.why.endsWith(trimmed) ? `${chart.why.slice(0, -trimmed.length)}: a table.` : chart.why;
  return { id: 'answer', kind: chart.kind, title: describeIntent(intent, run.pctx), query: q, width: chart.width, why };
}

// ------------------------------------------------------------------------------------------------ what to offer

/** Category dimensions with a handful of values that every one of these measures can be split by, asked-about ones first. */
function splitChoices(run: Run, measures: string[], taken: string[], filters: QueryFilter[]): string[] {
  const { model } = run;
  const reaches = measures.map((m) => reach(model, m));
  const asked = new Set<string>();
  for (const q of run.ctx.project.knowledge.questions) {
    if (q.measures.some((m) => measures.includes(m))) for (const d of q.dimensions ?? []) asked.add(d);
  }
  const pinned = filters.filter((f) => f.op === 'in' && f.values.length === 1).map((f) => f.dimension);
  const fits = model.dimensions.filter((d) => {
    const known = run.ctx.profile.dimensions[d.name];
    return (
      d.kind === 'category' && known !== undefined && known.distinct >= 2 && known.distinct <= BAR_LIMIT &&
      !taken.includes(d.name) && !pinned.includes(d.name) && reaches.every((names) => names.includes(d.name))
    );
  });
  return [...fits.filter((d) => asked.has(d.name)), ...fits.filter((d) => !asked.has(d.name))].map((d) => d.name);
}

/** The grain that suits a range: days for a month or less, weeks for a quarter or so, months otherwise. */
function grainFor(time: Intent['time']): Grain {
  if (time?.from === undefined || time.to === undefined) return 'month';
  const days = diffDays(time.from, time.to) + 1;
  return days <= 31 ? 'day' : days <= 100 ? 'week' : 'month';
}

const WHY_FOLLOW_UP = 'Why did it change?';
const LINEAGE_FOLLOW_UP = 'Where does this come from?';
const MEANING_FOLLOW_UP = 'What does it mean?';

/** Questions that follow on from an intent. Each is checked with the planner, and dropped if it is not read. */
function followUpsFor(run: Run, intent: Intent, topDimension?: string): string[] {
  const { pctx } = run;
  const wanted: string[] = [];
  const range: Intent['time'] = {};
  if (intent.time?.from !== undefined) range.from = intent.time.from;
  if (intent.time?.to !== undefined) range.to = intent.time.to;
  const measures = intent.kind === 'result' ? intent.measures : intent.measures.slice(0, 1);
  if (measures.length === 0) return [];
  const splits = splitChoices(run, measures, intent.kind === 'result' ? intent.dimensions : [], intent.filters);
  const say = (next: Intent) => wanted.push(describeIntent(next, pctx));

  if (intent.kind === 'result') {
    const grain = intent.time?.grain;
    if (splits.length > 0) say(resultIntent(measures, [splits[0]], intent.filters, grain ? { ...range, grain } : range));
    if (!grain) say(resultIntent(measures, [], intent.filters, { ...range, grain: grainFor(intent.time) }));
    else if (splits.length > 1) say(resultIntent(measures, [splits[1]], intent.filters, range));
    wanted.push(WHY_FOLLOW_UP, LINEAGE_FOLLOW_UP);
  } else if (intent.kind === 'drivers') {
    const split = topDimension ?? splits[0];
    if (split !== undefined) say(resultIntent(measures, [split], intent.filters, range));
    say(resultIntent(measures, [], intent.filters, { grain: 'month' }));
    wanted.push(LINEAGE_FOLLOW_UP, MEANING_FOLLOW_UP);
  } else {
    wanted.push(intent.kind === 'definition' ? LINEAGE_FOLLOW_UP : MEANING_FOLLOW_UP);
    say(resultIntent(measures, [], [], { grain: 'month' }));
    if (splits.length > 0) say(resultIntent(measures, [splits[0]], []));
  }
  return unique(wanted).filter((text) => understood(run.ctx.planner, pctx, text, intent));
}

/**
 * About a dozen questions worth offering: the ones people asked for in the interviews, said in the model's
 * own words, then one of each other kind for the measure asked about most. Every one is read back by the
 * keyword planner before it is offered, so none leads nowhere.
 */
export function suggestions(project: Project, profile: Profile, today: string): string[] {
  const model = project.semantic;
  const pctx: PlannerContext = { model, knowledge: project.knowledge, profile, today };
  const out: string[] = [];
  const add = (text: string, kind: AnswerKind): void => {
    if (out.length >= SUGGESTION_LIMIT || out.includes(text)) return;
    if (understood(keywordPlanner, pctx, text, undefined, kind)) out.push(text);
  };

  const answered = project.knowledge.questions
    .map((q, index) => ({ q, index }))
    .filter(({ q }) => q.status === 'answered' && q.measures.length > 0)
    .sort((a, b) => a.q.priority - b.q.priority || a.index - b.index)
    .map(({ q }) => q);
  const asIntent = (q: BusinessQuestion): Intent => {
    const intent = resultIntent([...q.measures], [...(q.dimensions ?? [])], [], q.grain !== undefined ? { grain: q.grain } : undefined);
    // A long list is offered as its first rows: the top ones, or the lowest for a measure that lists smallest first.
    const only = intent.dimensions.length === 1 && q.grain === undefined ? profile.dimensions[intent.dimensions[0]] : undefined;
    if (only !== undefined && only.distinct > BAR_LIMIT) {
      intent.order = endFirst(model, intent.measures[0]);
      intent.limit = TOP_ROWS;
    }
    return intent;
  };
  const others = 4;
  for (const q of answered) {
    if (out.length >= SUGGESTION_LIMIT - others) break;
    add(describeIntent(asIntent(q), pctx), 'result');
  }

  const lead = measureOf(model, offerOrder(project)[0]);
  if (lead !== undefined) {
    const name = lowerFirst(lead.label);
    add(`Why did ${name} change last month?`, 'drivers');
    const quarter = addPeriods(startOf(today, 'quarter'), 'quarter', -1);
    const split = model.dimensions.find((d) => {
      const known = profile.dimensions[d.name];
      return d.kind === 'category' && known !== undefined && known.distinct >= 2 && known.distinct <= BAR_LIMIT && reach(model, lead.name).includes(d.name);
    });
    if (split !== undefined) add(describeIntent(resultIntent([lead.name], [split.name], [], { from: quarter, to: endOf(quarter, 'quarter') }), pctx), 'result');
    const defined = model.measures.find((m) => project.knowledge.glossary.some((t) => t.id === m.glossary || t.measure === m.name) && m.name !== lead.name) ?? lead;
    add(`What does ${lowerFirst(defined.label)} mean?`, 'definition');
    add(`Where does ${name} come from?`, 'lineage');
  }
  // Fill what is left with the rest of the people's questions.
  for (const q of answered) add(describeIntent(asIntent(q), pctx), 'result');
  return out;
}

/** Words that say nothing about what a question is about. Left out when two questions are compared. */
const QUESTION_WORDS = new Set(
  'a an and are by change come did do does for from how in is it last mean of on the this to what when where which who why'.split(' '),
);

/** Three questions to offer when one could not be answered: the suggestions that share most words with it. */
function offersFor(run: Run, question: string, lead: string[] = []): string[] {
  const asked = new Set(tokenize(question).filter((word) => !QUESTION_WORDS.has(word)));
  const ranked = suggestions(run.ctx.project, run.ctx.profile, run.ctx.today)
    .map((text, index) => ({ text, index, shared: unique(tokenize(text)).filter((word) => asked.has(word)).length }))
    .sort((a, b) => b.shared - a.shared || a.index - b.index)
    .map((s) => s.text);
  return unique([...lead, ...ranked]).slice(0, 3);
}

// ------------------------------------------------------------------------------------------------ result

/** What a query the model cannot answer could have been: the nearest questions that do work. */
function nearest(run: Run, intent: Intent): string[] {
  const { model, pctx } = run;
  const out: string[] = [];
  const offer = (candidate: Intent): void => {
    if (candidate.measures.length === 0 || checkQuery(model, queryFor(candidate)).length > 0) return;
    const text = describeIntent(candidate, pctx);
    if (!out.includes(text)) out.push(text);
  };
  const known = intent.measures.filter((name) => measureOf(model, name) !== undefined);
  const withoutGrain = (measures: string[]): Intent['time'] => {
    const time: NonNullable<Intent['time']> = { ...(intent.time ?? {}) };
    if (measures.some((name) => measureOf(model, name)?.type === 'xirr')) delete time.grain;
    return time;
  };
  const fitted = (measures: string[]): Intent => {
    const reaches = measures.map((name) => reach(model, name));
    const ok = (dimension: string): boolean => reaches.every((names) => names.includes(dimension));
    const next = resultIntent(measures, intent.dimensions.filter(ok), intent.filters.filter((f) => ok(f.dimension)), withoutGrain(measures));
    if (intent.order !== undefined) next.order = intent.order;
    if (intent.limit !== undefined) next.limit = intent.limit;
    return next;
  };

  // The same measures without what they cannot reach.
  offer(fitted(known));
  if (known.length > 1) for (const name of known) offer(fitted([name]));
  // Another measure that reaches everything that was asked for.
  const needed = unique([...intent.dimensions, ...intent.filters.map((f) => f.dimension)]).filter((d) => dimensionOf(model, d) !== undefined);
  if (needed.length > 0) {
    for (const name of offerOrder(run.ctx.project)) {
      if (out.length >= 3) break;
      if (known.includes(name) || !needed.every((d) => reach(model, name).includes(d))) continue;
      const next = resultIntent([name], [...intent.dimensions], intent.filters, withoutGrain([name]));
      if (intent.order !== undefined) next.order = intent.order;
      if (intent.limit !== undefined) next.limit = intent.limit;
      offer(next);
    }
  }
  return out.slice(0, 3);
}

function declineForProblems(run: Run, question: string, intent: Intent, problems: QueryProblem[], sources: KnowledgeHit[]): AgentAnswer {
  const close = nearest(run, intent);
  const said = problems.map((p) => p.message).join(' ');
  const offer = close.length > 0 ? ` The nearest I can answer: ${joinWords(close.map(quoted), 'or')}.` : '';
  return { kind: 'decline', text: `${said}${offer}${leftOut(intent)}`, sources, followUps: offersFor(run, question, close) };
}

async function answerResult(run: Run, question: string, intent: Intent, sources: KnowledgeHit[]): Promise<AgentAnswer> {
  const { ctx, model } = run;
  const q = queryFor(intent, model);

  let started = run.clock();
  const problems = checkQuery(model, q);
  record(run, 'build_query', { query: q }, started, {
    summary: problems.length === 0 ? 'The model can answer this query.' : problems.map((p) => p.message).join(' '),
  });
  if (problems.length > 0) return declineForProblems(run, question, intent, problems, sources);

  started = run.clock();
  const result = await runQuery(ctx.engine, model, q, ctx.today);
  const count = result.rows.length;
  record(run, 'run_query', { statements: result.sql.length }, started, { summary: `${count} ${count === 1 ? 'row' : 'rows'} came back.`, sql: result.sql, rows: count });

  return {
    kind: 'result',
    text: `${resultText(run, intent, result)}${leftOut(intent)}`,
    query: q,
    result,
    tile: tileFor(run, intent, q),
    sources,
    followUps: followUpsFor(run, intent),
  };
}

// ------------------------------------------------------------------------------------------------ drivers

/** The two periods of a why question. The planner gives both; this fills in whatever is missing. */
function periodsOf(intent: Intent, today: string): { current: PeriodRange; previous: PeriodRange } {
  let current: PeriodRange;
  if (intent.time?.from !== undefined && intent.time.to !== undefined) {
    current = { from: intent.time.from, to: intent.time.to };
  } else {
    const from = addPeriods(startOf(today, 'month'), 'month', -1);
    current = { from, to: endOf(from, 'month') };
  }
  if (intent.against) return { current, previous: { from: intent.against.from, to: intent.against.to } };
  // The stretch of the same length that ends the day before.
  const to = addDays(current.from, -1);
  return { current, previous: { from: addDays(to, -diffDays(current.from, current.to)), to } };
}

/** What kind of figure a measure is, for saying why its parts are not added up. */
function kindWords(def: MeasureDef): string {
  if (def.type === 'ratio') return 'a ratio';
  if (def.type === 'derived') return 'worked out from other measures';
  if (def.type === 'xirr') return 'a rate of return';
  if (def.time === 'last') return 'a balance';
  if (def.type === 'count_distinct') return 'a count of distinct values';
  if (def.type === 'avg') return 'an average';
  if (def.type === 'min') return 'a minimum';
  if (def.type === 'max') return 'a maximum';
  return 'a total';
}

interface Split {
  dimension: string;
  rows: DriverRow[];
}

/** How the change in a why question is read: by explainChange when the measure's parts add up, by concentration when they do not. */
interface Reasoning {
  adds: boolean;
  /** Set when the parts add up. */
  explanation?: Explanation;
  /** The splits, the one to show first. */
  ranked: Split[];
}

function reasonAbout(run: Run, def: MeasureDef, total: DriverTotal, splits: Split[]): Reasoning {
  const { model } = run;
  if (!partsAddUp(model, def.name)) return { adds: false, ranked: rankByConcentration(splits) };
  const sizes: Record<string, number | undefined> = {};
  const tables: Record<string, string | undefined> = {};
  for (const split of splits) {
    sizes[split.dimension] = run.ctx.profile.dimensions[split.dimension]?.distinct;
    tables[split.dimension] = dimensionOf(model, split.dimension)?.table;
  }
  const explanation = explainChange(totalChange(model, def.name, total), splits, { sizes, tables });
  // The table and the chart show the dimension the answer leads with; failing that, the most specific one.
  const first = explanation.lead?.dimension ?? explanation.finest;
  return { adds: true, explanation, ranked: [...splits.filter((s) => s.dimension === first), ...splits.filter((s) => s.dimension !== first)] };
}

function driversText(run: Run, intent: Intent, def: MeasureDef, periods: { current: PeriodRange; previous: PeriodRange }, total: DriverTotal, reasoning: Reasoning): string {
  const { model, currency } = run;
  const { ranked } = reasoning;
  const label = lowerFirst(def.label);
  const filt = filterWords(run, intent.filters);
  const adds = reasoning.adds;
  const shown = (value: number | null): string => formatValue(value, def.format, currency);
  const then = spanLabel(periods.previous);
  const now = spanLabel(periods.current);
  const delta = totalChange(model, def.name, total);
  const size = (change: number): string => shown(Math.abs(change));
  const moved = (change: number): string => `${change < 0 ? 'down' : 'up'} ${size(change)}`;

  if (total.current === null && total.previous === null) return `There is no ${label}${filt} in ${then} or ${now} to compare.`;

  let text: string;
  const before = adds ? (total.previous ?? 0) : total.previous;
  const after = adds ? (total.current ?? 0) : total.current;
  if (delta === null) {
    text = `${def.label}${filt} was ${shown(before)} in ${then} and ${shown(after)} in ${now}, so there is no change to work out.`;
  } else if (delta === 0) {
    text = `${def.label}${filt} did not change: it was ${shown(after)} in both ${then} and ${now}.`;
  } else if (saysChange(def.label)) {
    // A figure that is itself a change is said as what it was in each period, not as a change that fell.
    text = `${def.label}${filt} ${isPlural(def.label) ? 'were' : 'was'} ${shown(after)} in ${now}, against ${shown(before)} in ${then}: ${size(delta)} ${delta > 0 ? 'higher' : 'lower'}.`;
  } else if (def.format === 'percent') {
    text = `${def.label}${filt} ${delta > 0 ? 'rose' : 'fell'} from ${shown(before)} in ${then} to ${shown(after)} in ${now}.`;
  } else {
    const telling = before !== null && after !== null && before > 0 && !percentMisleads(after, before);
    const share = telling ? ` (${formatValue(Math.abs(delta) / (before as number), 'percent', currency)})` : '';
    text = `${def.label}${filt} ${delta > 0 ? 'rose' : 'fell'} ${size(delta)}${share}, from ${shown(before)} in ${then} to ${shown(after)} in ${now}.`;
  }

  const moving = (row: DriverRow | undefined): row is DriverRow & { change: number } => row !== undefined && row.change !== null && row.change !== 0;
  const splits = ranked.filter((split) => split.rows.some(moving));
  if (ranked.length === 0) return `${text} There is no dimension with few enough values to split it by.`;
  const names = joinWords(ranked.map((split) => dimensionLabel(model, split.dimension)));
  if (splits.length === 0) return `${text} Split by ${names}, no value moved.`;

  const explanation = reasoning.explanation;
  if (adds && explanation !== undefined && delta !== null && delta !== 0) {
    const { lead, context, counter, finest } = explanation;
    const rise = delta > 0;
    const missing = (mover: Mover): boolean => mover.row.value === NO_DIMENSION_VALUE;
    const valueOf = (mover: Mover): string => (missing(mover) ? `rows with no ${dimensionLabel(model, mover.dimension)}` : mover.row.value);
    // The most specific dimension holds the things themselves (customers, companies), which go by name alone.
    // A value of any other dimension is introduced by it: "By sector, ...".
    const by = (mover: Mover): string => (mover.dimension === finest ? '' : `By ${dimensionLabel(model, mover.dimension)}, `);
    const opened = (mover: Mover, rest: string): string => {
      const lead0 = by(mover);
      return lead0 === '' ? `${upperFirst(valueOf(mover))} ${rest}` : `${lead0}${valueOf(mover)} ${rest}`;
    };

    if (lead === undefined) {
      text += counter === undefined
        ? ` Nothing stands out: split by ${names}, the change is spread.`
        : ` No one value explains the ${rise ? 'rise' : 'fall'}: split by ${names}, it is spread.`;
    } else if (explanation.explains) {
      const all = size(lead.change) === size(delta);
      if (lead.share > 1 && !all) text += ` ${opened(lead, `${rise ? 'rose' : 'fell'} ${size(lead.change)}, more than the whole ${rise ? 'rise' : 'fall'}.`)}`;
      else text += ` ${opened(lead, `${missing(lead) ? 'account' : 'accounts'} for ${all ? 'all' : size(lead.change)} of it.`)}`;
      if (context.length > 0) {
        const parts = context.map((mover, i) => `${i === 0 ? 'By' : 'by'} ${dimensionLabel(model, mover.dimension)}${i === 0 ? ' it is' : ','} ${valueOf(mover)}, ${moved(mover.change)}`);
        text += ` ${parts.join('; ')}.`;
      }
    } else {
      const part = by(lead) === '' ? `The largest part is ${valueOf(lead)}` : `${by(lead)}the largest part is ${valueOf(lead)}`;
      text += ` No one value explains most of it. ${part}, ${moved(lead.change)}.`;
    }
    if (counter !== undefined) text += ` Against that, ${by(counter).toLowerCase()}${valueOf(counter)} ${counter.change < 0 ? 'fell' : 'rose'} ${size(counter.change)}.`;
    return text;
  }

  const top = splits[0];
  if (concentration(top.rows) < STANDS_OUT) return `${text} Nothing stands out: split by ${names}, the change is spread fairly evenly.`;
  const [one, two] = top.rows as (DriverRow & { change: number })[];

  // The parts are not added up: each value's own before and after.
  const own = (row: DriverRow): string => `from ${shown(row.previous)} to ${shown(row.current)}`;
  text += def.type !== 'ratio' && def.type !== 'derived' && def.type !== 'xirr' && def.time === 'last'
    ? ` ${def.label} is a balance, so its parts are not added up here.`
    : ` ${def.label} is ${kindWords(def)}, so its parts do not add up to the total.`;
  text += ` On its own, ${valueWords(run, top.dimension, one.value)} moved most, ${own(one)}`;
  if (moving(two)) text += `, then ${two.value}, ${own(two)}`;
  return `${text}.`;
}

async function answerDrivers(run: Run, question: string, intent: Intent, sources: KnowledgeHit[]): Promise<AgentAnswer> {
  const { ctx, model, currency } = run;
  const def = measureOf(model, intent.measures[0]);
  const base: MetricQuery = { measures: intent.measures.slice(0, 1) };
  if (intent.dimensions.length > 0) base.dimensions = [...intent.dimensions];
  if (intent.filters.length > 0) base.filters = intent.filters;
  let started = run.clock();
  const problems = checkQuery(model, base);
  if (def === undefined || problems.length > 0) {
    record(run, 'build_query', { query: base }, started, { summary: problems.map((p) => p.message).join(' ') });
    return declineForProblems(run, question, intent, problems, sources);
  }

  const periods = periodsOf(intent, ctx.today);
  const request = { measure: def.name, current: periods.current, previous: periods.previous, filters: intent.filters };
  const shown = (value: number | null): string => formatValue(value, def.format, currency);
  const then = spanLabel(periods.previous);
  const now = spanLabel(periods.current);

  started = run.clock();
  const compared = await comparePeriods(ctx.engine, model, request, ctx.today);
  record(run, 'compare_periods', { measure: def.name, current: periods.current, previous: periods.previous }, started, {
    summary: `${def.label}: ${shown(compared.total.previous)} in ${then}, ${shown(compared.total.current)} in ${now}.`,
    sql: compared.sql,
    rows: compared.sql.length,
  });

  // Split by what was asked for, or by every category dimension the measure reaches that has a sensible number
  // of values. A flag is a housekeeping label, not a way a person would explain a change, so it is left out.
  const pinned = intent.filters.filter((f) => f.op === 'in' && f.values.length === 1).map((f) => f.dimension);
  const reached = reach(model, def.name);
  const sensible = model.dimensions
    .filter((d) => {
      const known = ctx.profile.dimensions[d.name];
      return d.kind === 'category' && known !== undefined && known.distinct >= 2 && known.distinct <= DRIVER_VALUES_MAX && reached.includes(d.name) && !pinned.includes(d.name);
    })
    .map((d) => d.name);
  const wanted = intent.dimensions.length > 0 ? unique(intent.dimensions) : sensible;

  started = run.clock();
  const splits: Split[] = [];
  const sql: string[] = [];
  for (const dimension of wanted) {
    const split = await driversBy(ctx.engine, model, request, dimension, ctx.today);
    splits.push({ dimension, rows: split.rows });
    sql.push(...split.sql);
  }
  const reasoning = reasonAbout(run, def, compared.total, splits);
  const { ranked, explanation } = reasoning;
  const top = ranked[0];
  const lead = top?.rows[0];
  const change = totalChange(model, def.name, compared.total);
  const nothingMoved = !splits.some((split) => split.rows.some((row) => row.change !== null && row.change !== 0));
  let found: string;
  if (top === undefined) found = 'No dimension to split by.';
  else if (nothingMoved) found = `Split by ${joinWords(wanted.map((d) => dimensionLabel(model, d)))}: nothing moved.`;
  else if (explanation !== undefined && change !== null && change !== 0) {
    const at = explanation.lead;
    const named = at === undefined ? '' : `${at.row.value} (${dimensionLabel(model, at.dimension)})`;
    const whole = `${shown(Math.abs(change))} ${change < 0 ? 'fall' : 'rise'}`;
    if (at === undefined) found = `Split by ${joinWords(wanted.map((d) => dimensionLabel(model, d)))}: no one value accounts for a quarter of the ${whole}.`;
    else if (explanation.explains) found = `${upperFirst(named)} accounts for ${shown(Math.abs(at.change))} of the ${whole}.`;
    else found = `No one value accounts for half of the ${whole}. The largest part is ${named}, ${at.change < 0 ? 'down' : 'up'} ${shown(Math.abs(at.change))}.`;
    if (explanation.counter !== undefined) found += ` Against it, ${explanation.counter.row.value} ${explanation.counter.change < 0 ? 'fell' : 'rose'} ${shown(Math.abs(explanation.counter.change))}.`;
  } else if (lead === undefined || lead.change === null || lead.change === 0) found = `Split by ${joinWords(wanted.map((d) => dimensionLabel(model, d)))}: nothing moved.`;
  else found = `The change is most concentrated by ${dimensionLabel(model, top.dimension)}: ${lead.value} is ${lead.change < 0 ? 'down' : 'up'} ${shown(Math.abs(lead.change))}.`;
  record(run, 'find_drivers', { measure: def.name, dimensions: wanted }, started, {
    summary: found,
    sql,
    rows: splits.reduce((sum, split) => sum + split.rows.length, 0),
  });

  // The table behind the chart: the top dimension's values in both periods and the change in each.
  const taken = top?.dimension;
  const free = (name: string): string => (name === taken ? `${name}_` : name);
  const columns: ResultColumn[] = [
    { name: free('previous'), label: then, role: 'measure', format: def.format },
    { name: free('current'), label: now, role: 'measure', format: def.format },
    { name: free('change'), label: 'Change', role: 'measure', format: def.format },
  ];
  const query: MetricQuery = { measures: [def.name], time: { from: periods.current.from, to: periods.current.to } };
  if (intent.filters.length > 0) query.filters = intent.filters;
  let rows: Row[];
  let tile: Tile;
  const title = saysChange(def.label) ? `${def.label}, ${now} against ${then}` : `Change in ${lowerFirst(def.label)}, ${now} against ${then}`;
  if (top === undefined) {
    rows = [{ [free('previous')]: compared.total.previous, [free('current')]: compared.total.current, [free('change')]: change }];
    tile = { id: 'answer', kind: 'kpi', title, query, compare: 'previous_period', width: 3, why: 'One measure in two periods with nothing to split it by: a single figure.' };
  } else {
    const dimension = dimensionOf(model, top.dimension) as DimensionDef;
    const name = lowerFirst(dimension.label);
    columns.unshift({ name: top.dimension, label: dimension.label, role: 'dimension' });
    query.dimensions = [top.dimension];
    rows = top.rows.map((row) => ({ [top.dimension]: row.value, [free('previous')]: row.previous, [free('current')]: row.current, [free('change')]: row.change }));
    const bars = top.rows.length <= BAR_LIMIT;
    // Why this dimension is the one drawn.
    let picked: string;
    if (wanted.length === 1) picked = `The change is split by ${name}, the one dimension looked at`;
    else if (explanation === undefined) picked = `Of the dimensions looked at, the change is most concentrated by ${name}`;
    else if (explanation.lead === undefined) picked = `No value of any dimension looked at stands out, so the most specific one is shown, ${name}`;
    else if (explanation.explains) picked = `Of the dimensions looked at, ${name} is the most specific where one value accounts for at least half of the change`;
    else picked = `No value of any dimension looked at accounts for half of the change, and ${name} has the one with the largest share`;
    tile = {
      id: 'answer',
      kind: bars ? 'bar' : 'table',
      title: `${title}, by ${name}`,
      query,
      width: 6,
      why: bars ? `${picked}: a bar for each value's change.` : `${picked}. It has more than the ${BAR_LIMIT} values a bar chart can hold: a table.`,
    };
  }
  const result: MetricResult = { query, sql: [...compared.sql, ...sql], columns, rows };

  let text = driversText(run, intent, def, periods, compared.total, reasoning);
  if (intent.measures.length > 1) text += ` Only ${lowerFirst(def.label)} was looked at.`;
  return { kind: 'drivers', text: `${text}${leftOut(intent)}`, query, result, tile, sources, followUps: followUpsFor(run, intent, top?.dimension) };
}

// ------------------------------------------------------------------------------------------------ definition

/** A column or expression from the model as words: "f.order_id" is "order id". Anything else is shown as written. */
function columnWords(expr: string): string {
  const column = /^f\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(expr.trim());
  return column ? column[1].replace(/_/g, ' ') : expr.replace(/\bf\./g, '').trim();
}

/** A measure's condition in words, for the simple shapes; otherwise the condition as written. */
function conditionWords(where: string): string {
  const plain = `the condition ${where.replace(/\bf\./g, '').trim()}`;
  if (/[()]/.test(where.replace(/\bin\s*\([^()]*\)/gi, ''))) return plain;
  const pieces = where.trim().split(/\s+(and|or)\s+/i);
  const out: string[] = [];
  const text = (literal: string): string => literal.trim().replace(/^'(.*)'$/, '$1').replace(/''/g, "'");
  for (let i = 0; i < pieces.length; i++) {
    if (i % 2 === 1) {
      out.push(pieces[i].toLowerCase());
      continue;
    }
    const piece = pieces[i].trim();
    const compare = /^f\.([A-Za-z_][A-Za-z0-9_]*)\s*(=|<>|!=|>=|<=|>|<)\s*('(?:[^']|'')*'|-?\d+(?:\.\d+)?|true|false)$/i.exec(piece);
    const list = /^f\.([A-Za-z_][A-Za-z0-9_]*)\s+(not\s+in|in)\s*\(([^()]*)\)$/i.exec(piece);
    const empty = /^f\.([A-Za-z_][A-Za-z0-9_]*)\s+is\s+(not\s+)?null$/i.exec(piece);
    if (compare) {
      const said: Record<string, string> = { '=': 'is', '<>': 'is not', '!=': 'is not', '>': 'is above', '>=': 'is at least', '<': 'is below', '<=': 'is at most' };
      out.push(`${compare[1].replace(/_/g, ' ')} ${said[compare[2]]} ${text(compare[3])}`);
    } else if (list) {
      const values = list[3].split(',').map(text);
      out.push(`${list[1].replace(/_/g, ' ')} ${/not/i.test(list[2]) ? 'is not' : 'is'} ${joinWords(values, 'or')}`);
    } else if (empty) {
      out.push(`${empty[1].replace(/_/g, ' ')} ${empty[2] ? 'is filled in' : 'is empty'}`);
    } else {
      return plain;
    }
  }
  return out.join(' ');
}

/** How a measure is defined in the model, as a clause that follows "it is". */
function measureWords(model: SemanticModel, def: MeasureDef): string {
  const labelOf = (name: string): string => lowerFirst(measureOf(model, name)?.label ?? name.replace(/_/g, ' '));
  if (def.type === 'ratio') return `a ratio: ${labelOf(def.numerator)} divided by ${labelOf(def.denominator)}.`;
  if (def.type === 'derived') {
    const sum = def.expr
      .replace(/\s*\+\s*/g, ' plus ')
      .replace(/\s*-\s*/g, ' less ')
      .replace(/\s*\*\s*/g, ' times ')
      .replace(/\s*\/\s*/g, ' divided by ')
      .replace(/\{([^}]*)\}/g, (_, name: string) => labelOf(name.trim()));
    return `worked out from other measures: ${sum.trim()}.`;
  }
  const fact = model.facts.find((f) => f.name === def.fact);
  const table = fact === undefined ? def.fact : `${fact.table} (${fact.grain})`;
  if (def.type === 'xirr') {
    const kept = def.where !== undefined ? `, counting only rows where ${conditionWords(def.where)}` : '';
    return `a yearly rate of return, solved from the dated ${columnWords(def.amount)} values in ${table}${kept}. It has no value per month or quarter.`;
  }
  const what: Record<typeof def.type, string> = {
    sum: `the sum of ${columnWords(def.expr)} in`,
    count: def.expr.trim() === '*' ? 'a count of the rows in' : `a count of ${columnWords(def.expr)} in`,
    count_distinct: `a count of distinct ${columnWords(def.expr)} values in`,
    avg: `the average ${columnWords(def.expr)} in`,
    min: `the smallest ${columnWords(def.expr)} in`,
    max: `the largest ${columnWords(def.expr)} in`,
  };
  const kept = def.where !== undefined ? `, counting only rows where ${conditionWords(def.where)}` : '';
  let text = `${what[def.type]} ${table}${kept}.`;
  if (def.time === 'last') text += ' It is a balance: over a period it takes the figure on the last day and never adds days together.';
  if (def.time === 'cumulative') text += ' It is a running total, from the first row up to the end of the period.';
  return text;
}

const sentence = (text: string): string => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

function answerDefinition(run: Run, question: string, intent: Intent, sources: KnowledgeHit[]): AgentAnswer {
  const { model } = run;
  const { knowledge } = run.ctx.project;
  const subject = intent.subject ?? intent.measures[0] ?? '';
  const started = run.clock();
  const def = measureOf(model, subject) ?? measureOf(model, intent.measures[0]);
  const term: GlossaryTerm | undefined =
    def !== undefined
      ? (knowledge.glossary.find((t) => t.id === def.glossary) ?? knowledge.glossary.find((t) => t.measure === def.name))
      : knowledge.glossary.find((t) => t.id === subject);

  const found: string[] = [];
  if (def !== undefined) found.push(`${def.label} is a ${def.type.replace('_', ' ')} measure`);
  if (term !== undefined) found.push(`the glossary has ${quoted(term.term)}`);
  record(run, 'describe_measure', def !== undefined ? { measure: def.name } : { term: subject }, started, {
    summary: found.length > 0 ? `${joinWords(found)}.` : `Nothing is defined under ${quoted(subject)}.`,
  });

  if (def === undefined && term === undefined) {
    return { kind: 'decline', text: `I have no definition for ${quoted(subject)}.`, sources, followUps: offersFor(run, question) };
  }

  const parts: string[] = [];
  if (term !== undefined) {
    parts.push(`${term.term}: ${sentence(term.definition)}`);
    const owner = knowledge.people.find((p) => p.id === term.owner);
    const doc = knowledge.docs.find((d) => d.id === term.source);
    const who = owner !== undefined ? `${owner.name} (${lowerFirst(owner.role)})` : undefined;
    if (who !== undefined && doc !== undefined) parts.push(`${who} owns the definition, and it was settled in ${quoted(doc.title)}.`);
    else if (who !== undefined) parts.push(`${who} owns the definition.`);
    else if (doc !== undefined) parts.push(`It was settled in ${quoted(doc.title)}.`);
  } else if (def !== undefined) {
    parts.push(`There is no glossary entry for ${lowerFirst(def.label)}. The model describes it this way: ${sentence(def.description)}`);
  }
  if (def !== undefined) parts.push(`In the model it is ${measureWords(model, def)}`);
  else parts.push('No measure in the model is built on it.');

  // The glossary entry is what the answer rests on, so it leads the sources even when the search ranked it lower.
  let cited = sources;
  if (term !== undefined) {
    const ref = `term:${term.id}`;
    const own = sources.find((hit) => hit.ref === ref) ?? run.ctx.search.search(term.term, SOURCE_LIMIT + 2).find((hit) => hit.ref === ref);
    if (own !== undefined) cited = [own, ...sources.filter((hit) => hit.ref !== ref)].slice(0, SOURCE_LIMIT);
  }

  const followUps = def !== undefined ? followUpsFor(run, { ...intent, measures: [def.name] }) : [];
  return { kind: 'definition', text: `${parts.join(' ')}${leftOut(intent)}`, sources: cited, followUps };
}

// ------------------------------------------------------------------------------------------------ lineage

/**
 * The path behind a measure in words: the measures it is worked out from, the models it reads, the models
 * behind those, and the raw tables with the system each is loaded from. Read off the lineage graph by
 * walking back from the measure along its edges.
 */
export function lineageText(def: MeasureDef, lineage: Lineage): string {
  const byId = new Map(lineage.nodes.map((node) => [node.id, node]));
  const feeds = (id: string): LineageNode[] =>
    lineage.edges
      .filter((edge) => edge.to === id)
      .map((edge) => byId.get(edge.from))
      .filter((node): node is LineageNode => node !== undefined);
  const start = byId.get(`measure:${def.name}`) ?? lineage.nodes.find((node) => node.kind === 'measure');
  if (start === undefined) return `${def.label} has nothing behind it in the project's files.`;

  // Nearest first.
  const kinds: LineageNode['kind'][] = ['measure', 'model', 'raw', 'source'];
  const reached: { node: LineageNode; via: LineageNode }[] = [];
  const seen = new Set<string>([start.id]);
  const queue: LineageNode[] = [start];
  for (let at = 0; at < queue.length; at++) {
    for (const node of feeds(queue[at].id)) {
      if (seen.has(node.id) || !kinds.includes(node.kind)) continue;
      seen.add(node.id);
      reached.push({ node, via: queue[at] });
      queue.push(node);
    }
  }
  const of = (kind: LineageNode['kind']) => reached.filter((r) => r.node.kind === kind);
  const parts = of('measure').map((r) => lowerFirst(r.node.label));
  const facts = of('model').filter((r) => r.via.kind === 'measure').map((r) => r.node.label);
  const behind = of('model').filter((r) => r.via.kind !== 'measure').map((r) => r.node.label);
  const raws = of('raw').map((r) => {
    const system = feeds(r.node.id).find((node) => node.kind === 'source');
    return system === undefined ? r.node.label : `${r.node.label} (from the ${system.label})`;
  });
  if (facts.length === 0) return `${def.label} has no model behind it in the project's files.`;

  let text =
    parts.length > 0
      ? `${def.label} is worked out from ${joinWords(parts)}, read from ${joinWords(facts)}.`
      : `${def.label} is read from ${joinWords(facts)}.`;
  if (behind.length > 0) text += ` ${facts.length === 1 ? 'That table is' : 'Those tables are'} built from ${joinWords(behind)}.`;
  if (raws.length > 0) text += ` The rows arrive in ${joinWords(raws)}.`;
  return text;
}

function answerLineage(run: Run, question: string, intent: Intent, sources: KnowledgeHit[]): AgentAnswer {
  const def = measureOf(run.model, intent.subject) ?? measureOf(run.model, intent.measures[0]);
  if (def === undefined) {
    return { kind: 'decline', text: `I can only trace a measure, and ${quoted(intent.subject ?? '')} is not one.`, sources, followUps: offersFor(run, question) };
  }
  const started = run.clock();
  const lineage = lineageOf(run.ctx.project, def.name);
  const count = (kind: LineageNode['kind'], one: string, many: string): string => {
    const n = lineage.nodes.filter((node) => node.kind === kind).length;
    return `${n} ${n === 1 ? one : many}`;
  };
  record(run, 'trace_lineage', { measure: def.name }, started, {
    summary: `${count('model', 'model', 'models')}, ${count('raw', 'raw table', 'raw tables')} and ${count('source', 'source system', 'source systems')} behind ${lowerFirst(def.label)}.`,
  });
  return {
    kind: 'lineage',
    text: `${lineageText(def, lineage)}${leftOut(intent)}`,
    sources,
    followUps: followUpsFor(run, { ...intent, measures: [def.name] }),
  };
}

// ------------------------------------------------------------------------------------------------ clarify and decline

function answerClarify(run: Run, question: string, intent: Intent, sources: KnowledgeHit[]): AgentAnswer {
  const choices = intent.candidates ?? [];
  if (choices.length === 0) {
    return { kind: 'clarify', text: 'I need to know which measure you mean. These are some I can answer.', choices: offersFor(run, question), sources, followUps: [] };
  }
  const text = choices.length === 1 ? `Did you mean ${quoted(choices[0])}?` : 'That could mean more than one thing. Which of these did you mean?';
  return { kind: 'clarify', text: `${text}${leftOut(intent)}`, choices, sources, followUps: [] };
}

function answerDecline(run: Run, question: string, intent: Intent, sources: KnowledgeHit[]): AgentAnswer {
  const offers = offersFor(run, question);
  const missed = unique(intent.unmatched);
  const what = missed.length > 0 ? `I could not match ${joinWords(missed.map(quoted))}.` : 'I could not find a measure in that question.';
  const how = 'I only read words that are in the model, the glossary or the data.';
  const instead = offers.length > 0 ? ` I can answer questions like ${joinWords(offers.map(quoted), 'or')}.` : '';
  return { kind: 'decline', text: `${what} ${how}${instead}`, sources, followUps: offers };
}

const plainWords = (text: string): string => tokenize(text).join(' ');

/** A question from the interviews that was written down as one the data cannot answer yet. */
function openQuestion(run: Run, question: string): BusinessQuestion | undefined {
  const asked = plainWords(question);
  if (asked === '') return undefined;
  return run.ctx.project.knowledge.questions.find((q) => q.status === 'open' && plainWords(q.question) === asked);
}

function answerOpen(run: Run, question: string, open: BusinessQuestion, sources: KnowledgeHit[]): AgentAnswer {
  const { model, pctx } = run;
  const close: string[] = [];
  const dimensions = (open.dimensions ?? []).filter((d) => dimensionOf(model, d) !== undefined);
  for (const name of open.measures) {
    if (measureOf(model, name) === undefined) continue;
    const next = resultIntent([name], dimensions.filter((d) => reach(model, name).includes(d)), []);
    const only = next.dimensions.length === 1 ? run.ctx.profile.dimensions[next.dimensions[0]] : undefined;
    if (only !== undefined && only.distinct > BAR_LIMIT) {
      next.order = endFirst(model, name);
      next.limit = TOP_ROWS;
    }
    if (checkQuery(model, queryFor(next)).length === 0) close.push(describeIntent(next, pctx));
  }
  const offers = offersFor(run, question, unique(close));
  const note = open.note !== undefined ? ` ${sentence(open.note)}` : '';
  return { kind: 'decline', text: `The data cannot answer that yet.${note}`, sources, followUps: offers };
}

// ------------------------------------------------------------------------------------------------ ask

/**
 * Answers one question. The planner reads it, and the reading is carried out step by step:
 * search_knowledge, search_model, match_values when the question named values in the data, then the steps
 * for its kind. The intent is returned with the turn so the next question can build on it.
 */
export async function ask(ctx: AgentContext, question: string): Promise<AgentTurn & { intent: Intent }> {
  const model = ctx.project.semantic;
  const pctx: PlannerContext = { model, knowledge: ctx.project.knowledge, profile: ctx.profile, today: ctx.today };
  if (ctx.previous !== undefined) pctx.previous = ctx.previous;
  const run: Run = { ctx, question, model, pctx, currency: ctx.project.info.currency, steps: [], clock: ctx.timer ?? (() => 0) };

  let started = run.clock();
  const sources = ctx.search.search(question, SOURCE_LIMIT);
  record(run, 'search_knowledge', { text: question, limit: SOURCE_LIMIT }, started, {
    summary: sources.length === 0 ? 'Nothing in the notes matched.' : `Found ${joinWords(sources.map((hit) => quoted(hit.title)))}.`,
  });

  started = run.clock();
  let intent: Intent;
  let mended = '';
  if (ctx.planner === keywordPlanner) {
    const reading = readQuestion(question, pctx);
    intent = reading.intent;
    if (reading.corrected.length > 0) mended = ` Read ${joinWords(reading.corrected.map((c) => `${quoted(c.from)} as ${quoted(c.to)}`))}.`;
  } else {
    intent = ctx.planner.plan(question, pctx);
  }
  const missed = intent.kind !== 'decline' && intent.unmatched.length > 0 ? ` Not matched: ${unique(intent.unmatched).join(', ')}.` : '';
  record(run, 'search_model', { question }, started, { summary: `${describeIntent(intent, pctx)}.${mended}${missed}` });

  if (intent.filters.length > 0 && intent.kind !== 'clarify' && intent.kind !== 'decline') {
    started = run.clock();
    const found: string[] = [];
    for (const filter of intent.filters) {
      const known = ctx.profile.dimensions[filter.dimension];
      const label = dimensionLabel(model, filter.dimension);
      for (const value of filter.values) {
        if (known?.values.includes(value)) found.push(`${value} is a ${label}`);
        else if (known !== undefined && known.distinct > known.values.length) found.push(`${value} is not among the ${label} values listed`);
        else found.push(`${value} is not a ${label} in the data`);
      }
    }
    record(run, 'match_values', { values: intent.filters.flatMap((f) => f.values) }, started, { summary: `${found.join('; ')}.` });
  }

  const open = openQuestion(run, question);
  let answer: AgentAnswer;
  if (open !== undefined) answer = answerOpen(run, question, open, sources);
  else if (intent.kind === 'result') answer = await answerResult(run, question, intent, sources);
  else if (intent.kind === 'drivers') answer = await answerDrivers(run, question, intent, sources);
  else if (intent.kind === 'definition') answer = answerDefinition(run, question, intent, sources);
  else if (intent.kind === 'lineage') answer = answerLineage(run, question, intent, sources);
  else if (intent.kind === 'clarify') answer = answerClarify(run, question, intent, sources);
  else answer = answerDecline(run, question, intent, sources);

  return { question, steps: run.steps, answer, intent };
}

// ------------------------------------------------------------------------------------------------ evals

/** A query with its lists put in order, so two that ask for the same thing compare equal. */
function queryShape(q: MetricQuery, withRange: boolean): string {
  const filters = (q.filters ?? [])
    .map((f) => JSON.stringify([f.dimension, f.op, [...f.values].sort()]))
    .sort();
  return JSON.stringify({
    measures: [...q.measures].sort(),
    dimensions: [...(q.dimensions ?? [])].sort(),
    grain: q.time?.grain ?? null,
    from: withRange ? (q.time?.from ?? null) : null,
    to: withRange ? (q.time?.to ?? null) : null,
    filters,
    orderBy: (q.orderBy ?? []).map((o) => [o.field, o.dir]),
    limit: q.limit ?? null,
  });
}

/** How far apart two numbers may be and still count as the same: DOUBLE arithmetic differs in its last digits. */
const TOLERANCE = 1e-6;

function sameValue(a: Value, b: Value): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= TOLERANCE * Math.max(1, Math.abs(a), Math.abs(b));
  return a === b;
}

/** Why an answer is not what the case expects, or '' when it is. */
async function judge(ctx: AgentContext, test: EvalCase, answer: AgentAnswer): Promise<string> {
  if (answer.kind !== test.expect) return `Expected a ${test.expect} answer and got ${answer.kind}: ${answer.text}`;
  if (test.expect !== 'result') return '';
  if (test.query !== undefined) {
    if (answer.query === undefined) return 'The answer has no query.';
    const withRange = test.query.time?.from !== undefined || test.query.time?.to !== undefined;
    if (queryShape(test.query, withRange) !== queryShape(answer.query, withRange)) {
      return `The query differs. Expected ${JSON.stringify(test.query)} and got ${JSON.stringify(answer.query)}.`;
    }
  }
  if (test.trustedSql !== undefined) {
    if (answer.result === undefined) return 'The answer has no result.';
    const trusted = await ctx.engine.query(test.trustedSql);
    const got = answer.result;
    if (trusted.columns.length !== got.columns.length) return `The trusted SQL returns ${trusted.columns.length} columns and the answer has ${got.columns.length}.`;
    if (trusted.rows.length !== got.rows.length) return `The trusted SQL returns ${trusted.rows.length} rows and the answer has ${got.rows.length}.`;
    for (let i = 0; i < trusted.rows.length; i++) {
      for (let j = 0; j < trusted.columns.length; j++) {
        const expected = trusted.rows[i][trusted.columns[j].name] ?? null;
        const actual = got.rows[i][got.columns[j].name] ?? null;
        if (!sameValue(expected, actual)) {
          return `Row ${i + 1}, column ${j + 1} (${got.columns[j].name}): the trusted SQL has ${JSON.stringify(expected)} and the answer has ${JSON.stringify(actual)}.`;
        }
      }
    }
  }
  return '';
}

/**
 * Runs each case as a fresh question. The answer's kind must be the one expected. For a result the query
 * must be the expected one (the order within its lists aside, and its time range only when the case gives
 * one), and when the case has trusted SQL the rows must equal that SQL's rows, column by column in order.
 */
export async function runEvals(ctx: AgentContext, cases: EvalCase[]): Promise<{ id: string; question: string; passed: boolean; reason: string }[]> {
  const fresh: AgentContext = { ...ctx };
  delete fresh.previous;
  const out: { id: string; question: string; passed: boolean; reason: string }[] = [];
  for (const test of cases) {
    let reason: string;
    try {
      const turn = await ask(fresh, test.question);
      reason = await judge(fresh, test, turn.answer);
    } catch (error) {
      reason = `It failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    out.push({ id: test.id, question: test.question, passed: reason === '', reason: reason === '' ? 'As expected.' : reason });
  }
  return out;
}

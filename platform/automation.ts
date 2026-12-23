// The part of the daily run that tells people things: alerts when a rule in automation/alerts.json is
// broken, and the short note each person gets on a Monday or the first of the month.
//
// Every sentence is a template, and every figure in one comes from a query or from the load and test
// results of the run. An alert is written to ops.alerts with what it was raised for, and a rule does not
// fire twice for the same thing.

import { explainChange, findDrivers, NO_DIMENSION_VALUE, partsAddUp } from './drivers.ts';
import type { Mover as TopMover } from './drivers.ts';
import { formatPeriod, formatValue } from './format.ts';
import { baseMeasures, checkQuery, reachable, runQuery } from './semantic.ts';
import { addDays, addPeriods, diffDays, isDay, quoteValue, startOf, weekday } from './text.ts';
import { isPlural, percentMisleads, saysChange, singular, upperFirst, withoutPeriod } from './words.ts';
import type {
  Alert,
  AlertRule,
  Digest,
  DigestRule,
  Engine,
  Format,
  Grain,
  LoadRecord,
  MeasureDef,
  MetricQuery,
  Project,
  Row,
  SemanticModel,
  SourceContract,
  TestResult,
} from './types.ts';

export interface AutomationContext {
  engine: Engine;
  project: Project;
  /** The platform's current day. */
  today: string;
}

interface Span {
  from: string;
  to: string;
}

type Drivers = Awaited<ReturnType<typeof findDrivers>>;

// ------------------------------------------------------------------------------------------------ periods and words

/**
 * The latest whole period before a day, and the one before that. A period that the day falls in is not
 * whole yet, so on a Monday the latest whole week is the one that ended the day before.
 */
export function wholePeriods(day: string, grain: Grain): { current: Span; previous: Span } {
  const start = startOf(day, grain);
  const from = addPeriods(start, grain, -1);
  const before = addPeriods(from, grain, -1);
  return { current: { from, to: addDays(start, -1) }, previous: { from: before, to: addDays(from, -1) } };
}

const WORDS: Record<Grain, { last: string; before: string }> = {
  day: { last: 'yesterday', before: 'the day before' },
  week: { last: 'last week', before: 'the week before' },
  month: { last: 'last month', before: 'the month before' },
  quarter: { last: 'last quarter', before: 'the quarter before' },
  year: { last: 'last year', before: 'the year before' },
};

const CADENCE: Record<SourceContract['cadence'], string> = {
  daily: 'is due daily',
  weekly: 'is due weekly',
  monthly: 'is due monthly',
  quarterly: 'is due quarterly',
  'on change': 'is sent when something changes',
};

function lowerFirst(label: string): string {
  // "Stock on hand" becomes "stock on hand". A first word with a capital further in (IRR, TVPI) is left alone.
  const first = label.split(/\s/)[0];
  if (/[A-Z0-9]/.test(first.slice(1))) return label;
  return label.charAt(0).toLowerCase() + label.slice(1);
}

function listed(words: string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

function count(n: number, one: string, many: string): string {
  return `${formatValue(n, 'integer', '')} ${n === 1 ? one : many}`;
}

/** "3 Apr 2026" */
function longDay(day: string): string {
  return formatPeriod(day, 'day');
}

/** "3 Apr" */
function shortDay(day: string): string {
  return longDay(day).replace(/ \d{4}$/, '');
}

/** A share as "14%" or "6.2%". Nothing when it rounds to zero. */
function shareText(share: number): string | undefined {
  const percent = Math.abs(share) * 100;
  if (percent < 0.05) return undefined;
  return `${percent >= 10 ? formatValue(Math.round(percent), 'integer', '') : formatValue(Math.round(percent * 10) / 10, 'number', '')}%`;
}

/** The size of a move, without its sign: "$4.1K", "212", "2.1 points". */
function sizeText(delta: number, format: Format, currency: string): string {
  if (format !== 'percent') return formatValue(Math.abs(delta), format, currency);
  const points = Math.round(Math.abs(delta) * 1000) / 10;
  return `${formatValue(points, 'number', '')} ${points === 1 ? 'point' : 'points'}`;
}

/**
 * Whether a change is better said in its two figures than as a percentage: when the percentage misleads
 * (see percentMisleads), and for a handful of whole things, where "2 against 1" says more than "up 100%".
 */
function inFigures(current: number, previous: number, format: Format): boolean {
  if (format === 'percent') return false;
  if (percentMisleads(current, previous)) return true;
  return format === 'integer' && Math.max(Math.abs(current), Math.abs(previous)) < SMALL_COUNT;
}

/** Below this, a count is compared in its own figures and not as a percentage. */
const SMALL_COUNT = 10;

/**
 * How a figure stands against the one before: "up 6% on the week before". A share of a share reads badly,
 * so a percentage is compared in points. Where a percentage would mislead, the earlier figure is given
 * instead: "against $4.0M the week before". Nothing when there is no earlier figure to compare with.
 */
function moved(current: number, previous: number | null, format: Format, before: string, currency: string): string | undefined {
  if (previous === null) return undefined;
  const delta = current - previous;
  if (format === 'percent') {
    if (Math.round(Math.abs(delta) * 1000) === 0) return `level with ${before}`;
    return `${delta > 0 ? 'up' : 'down'} ${sizeText(delta, format, '')} on ${before}`;
  }
  // Against nothing there is no move to speak of.
  if (previous === 0) return delta === 0 ? `level with ${before}` : undefined;
  if (inFigures(current, previous, format)) return `against ${formatValue(previous, format, currency)} ${before}`;
  const share = shareText(delta / Math.abs(previous));
  if (share === undefined) return `level with ${before}`;
  return `${delta > 0 ? 'up' : 'down'} ${share} on ${before}`;
}

/**
 * A figure with its label and verb, as a clause: "Revenue was $17.1K", "Commitments were $320.0M". A count of
 * things is said as things: "There were 2 companies under 6 months of cash", "There was 1 open deal".
 * `rest` follows the figure: " last week".
 */
function figureClause(label: string, format: Format, n: number, currency: string, rest: string): string {
  const shown = formatValue(n, format, currency);
  if (format === 'integer' && isPlural(label) && Number.isInteger(n) && n >= 0) {
    if (n === 1) return `There was 1 ${lowerFirst(singular(label))}${rest}`;
    return `There were ${n === 0 ? 'no' : shown} ${lowerFirst(label)}${rest}`;
  }
  return `${label} ${isPlural(label) ? 'were' : 'was'} ${shown}${rest}`;
}

/** True for a balance or a running total: a figure as of a day, not a sum over a span. */
function asOf(model: SemanticModel, measure: MeasureDef): boolean {
  if (measure.type === 'xirr') return false;
  const bases = baseMeasures(model, measure.name);
  return bases.length > 0 && bases.every((base) => (base.time ?? 'additive') !== 'additive');
}

function numberIn(row: Row | undefined, name: string): number | null {
  const value = row === undefined ? null : row[name];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function valueOf(ctx: AutomationContext, measure: string, time: MetricQuery['time'], day: string): Promise<number | null> {
  const result = await runQuery(ctx.engine, ctx.project.semantic, { measures: [measure], time }, day);
  return numberIn(result.rows[0], measure);
}

function dayValue(day: string): string {
  return `cast(${quoteValue(day)} as date)`;
}

// ------------------------------------------------------------------------------------------------ movers

interface Mover {
  dimension: string;
  value: string;
  current: number | null;
  previous: number | null;
  delta: number;
}

/** Each dimension's values that moved, biggest first. A value with no change to speak of (or none that can be worked out) is left off. */
function moversOf(drivers: Drivers): { dimension: string; rows: Mover[] }[] {
  return drivers.by.map((group) => ({
    dimension: group.dimension,
    rows: group.rows
      .map((row) => ({ dimension: group.dimension, value: row.value, current: row.current, previous: row.previous, delta: row.change ?? 0 }))
      .filter((row) => row.delta !== 0)
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0)),
  }));
}

function dimensionLabel(model: SemanticModel, name: string): string {
  return lowerFirst(model.dimensions.find((d) => d.name === name)?.label ?? name);
}

/**
 * The dimensions of a rule's "by" that its measure can be split by, in the order given. One the measure
 * cannot reach is left out: it has nothing to say about the measure, and must not sink the rule.
 */
function splitsFor(model: SemanticModel, measure: string, by: string[] | undefined): string[] {
  if (by === undefined || by.length === 0) return [];
  let reached: string[];
  try {
    reached = reachable(model, measure);
  } catch {
    return [];
  }
  return by.filter((dimension, i) => reached.includes(dimension) && by.indexOf(dimension) === i);
}

// ------------------------------------------------------------------------------------------------ alerts

interface Raised {
  alert: Alert;
  /** What it was raised for. With the rule's id this is what stops it firing twice. */
  key: string;
}

async function changeAlert(ctx: AutomationContext, rule: Extract<AlertRule, { kind: 'change' }>, day: string): Promise<Raised | undefined> {
  const model = ctx.project.semantic;
  const currency = ctx.project.info.currency;
  const measure = model.measures.find((m) => m.name === rule.measure);
  if (measure === undefined) return undefined;
  const { current: span, previous: spanBefore } = wholePeriods(day, rule.grain);
  const words = WORDS[rule.grain];

  let current: number | null;
  let previous: number | null;
  let movers: { dimension: string; rows: Mover[] }[] = [];
  let drivers: Drivers | undefined;
  const by = splitsFor(model, rule.measure, rule.by);
  if (by.length > 0) {
    drivers = await findDrivers(ctx.engine, model, { measure: rule.measure, current: span, previous: spanBefore, dimensions: by }, day);
    current = drivers.total.current;
    previous = drivers.total.previous;
    movers = moversOf(drivers);
  } else {
    current = await valueOf(ctx, rule.measure, span, day);
    previous = await valueOf(ctx, rule.measure, spanBefore, day);
  }
  // With nothing before there is no change to measure.
  if (current === null || previous === null || previous === 0) return undefined;
  const change = (current - previous) / Math.abs(previous);
  const fired = rule.threshold < 0 ? change < rule.threshold : change > rule.threshold;
  if (!fired) return undefined;

  const fell = change < 0;
  const value = (n: number): string => formatValue(n, measure.format, currency);
  const size = (n: number): string => sizeText(n, measure.format, currency);
  // The sentence names its own period, so a label that ends "in the period" does not say it twice.
  const label = withoutPeriod(measure.label);
  const when = asOf(model, measure) ? `at the end of ${words.last}` : words.last;
  const stood = figureClause(label, measure.format, current, currency, ` ${when}`);
  let first: string;
  if (inFigures(current, previous, measure.format)) {
    // A percentage would mislead here (the figure crossed zero, or grew many times over): the two figures say it.
    first = `${stood}, against ${value(previous)} ${words.before}.`;
  } else if (saysChange(label)) {
    // "The change in X fell" reads as a change in a change.
    first = `${stood}, against ${value(previous)} ${words.before}: ${shareText(change) ?? '0%'} ${fell ? 'lower' : 'higher'}.`;
  } else {
    first = `${label} ${fell ? 'fell' : 'rose'} ${shareText(change) ?? '0%'} ${words.last}: ${value(current)} against ${value(previous)} ${words.before}.`;
  }
  const sentences = [first, `The alert is set for a ${rule.threshold < 0 ? 'fall' : 'rise'} of more than ${shareText(rule.threshold) ?? '0%'}.`];
  const detail: Row[] = [];
  const keep = (row: { dimension: string; value: string; current: number | null; previous: number | null; delta: number }): void => {
    detail.push({ dimension: row.dimension, value: row.value, current: row.current, previous: row.previous, change: row.delta });
  };

  if (drivers !== undefined && partsAddUp(model, rule.measure)) {
    // The parts add up, so one value can be said to account for a share of the move. The same reasoning as
    // the question box: the finest split where one value is at least half of it, then the coarser ones that agree.
    const total = current - previous;
    const whole = `${size(total)} ${fell ? 'fall' : 'rise'}`;
    const { lead, explains, context, counter, finest } = explainChange(total, drivers.by);
    const named = (mover: TopMover): string => (mover.row.value === NO_DIMENSION_VALUE ? `rows with no ${dimensionLabel(model, mover.dimension)}` : mover.row.value);
    const by = (mover: TopMover): string => (mover.dimension === finest ? '' : `By ${dimensionLabel(model, mover.dimension)}, `);
    const opened = (mover: TopMover, rest: string): string => (by(mover) === '' ? `${upperFirst(named(mover))} ${rest}` : `${by(mover)}${named(mover)} ${rest}`);
    const accounts = (mover: TopMover): string => (mover.row.value === NO_DIMENSION_VALUE ? 'account' : 'accounts');
    const say = (mover: TopMover): void => keep({ dimension: mover.dimension, value: mover.row.value, current: mover.row.current, previous: mover.row.previous, delta: mover.change });
    if (lead === undefined) {
      sentences.push(`Split by ${listed(drivers.by.map((group) => dimensionLabel(model, group.dimension)))}, no one value stands out.`);
    } else if (explains) {
      const all = size(lead.change) === size(total);
      if (lead.share > 1 && !all) sentences.push(opened(lead, `${fell ? 'fell' : 'rose'} ${size(lead.change)}, more than the whole ${whole}.`));
      else sentences.push(opened(lead, `${accounts(lead)} for ${all ? 'all' : size(lead.change)} of the ${whole}.`));
      say(lead);
      for (const mover of context) {
        sentences.push(`By ${dimensionLabel(model, mover.dimension)} it is ${named(mover)}, ${fell ? 'down' : 'up'} ${size(mover.change)}.`);
        say(mover);
      }
    } else {
      const part = by(lead) === '' ? `The largest part is ${named(lead)}` : `${by(lead)}the largest part is ${named(lead)}`;
      sentences.push(`No one value explains most of the ${whole}. ${part}, ${fell ? 'down' : 'up'} ${size(lead.change)}.`);
      say(lead);
    }
    if (counter !== undefined) {
      sentences.push(`Against that, ${by(counter).toLowerCase()}${named(counter)} ${counter.change < 0 ? 'fell' : 'rose'} ${size(counter.change)}.`);
      say(counter);
    }
  } else {
    // The parts do not add up (a ratio, a balance, a distinct count): each dimension's own biggest movers.
    for (const group of movers) {
      // The values that moved the same way as the total, since those are what explain it.
      const same = group.rows.filter((row) => (row.delta < 0) === fell).slice(0, 2);
      if (same.length === 0) continue;
      const named = same.map((row) => `${row.value} (${fell ? 'down' : 'up'} ${size(row.delta)})`);
      const what = fell ? (same.length === 1 ? 'fall was' : 'falls were') : same.length === 1 ? 'rise was' : 'rises were';
      sentences.push(`By ${dimensionLabel(model, group.dimension)}, the biggest ${what} ${listed(named)}.`);
      for (const row of same) keep(row);
    }
  }

  // A move in the direction that is good news is worth knowing about, not worrying about.
  const good = (measure.good === 'up' && !fell) || (measure.good === 'down' && fell);
  const trend: MetricQuery = { measures: [rule.measure], time: { grain: rule.grain, from: spanBefore.from, to: span.to } };
  const alert: Alert = {
    rule: rule.id,
    day,
    severity: good ? 'info' : 'warning',
    title: rule.title,
    text: sentences.join(' '),
    notify: rule.notify,
    query: checkQuery(model, trend).length === 0 ? trend : { measures: [rule.measure], time: span },
  };
  if (detail.length > 0) alert.detail = detail;
  return { alert, key: `${rule.grain}:${span.from}` };
}

async function thresholdAlert(
  ctx: AutomationContext,
  rule: Extract<AlertRule, { kind: 'threshold' }>,
  day: string,
  firedBefore: boolean,
): Promise<Raised | undefined> {
  const model = ctx.project.semantic;
  const currency = ctx.project.info.currency;
  const measure = model.measures.find((m) => m.name === rule.measure);
  if (measure === undefined) return undefined;
  const beyond = (n: number | null): boolean => n !== null && (rule.op === '<' ? n < rule.value : n > rule.value);
  const side = rule.op === '<' ? 'under' : 'over';
  const line = formatValue(rule.value, measure.format, currency);
  const good = (measure.good === 'up' && rule.op === '>') || (measure.good === 'down' && rule.op === '<');
  const make = (text: string, query: MetricQuery): Alert => ({
    rule: rule.id,
    day,
    severity: good ? 'info' : 'warning',
    title: rule.title,
    text,
    notify: rule.notify,
    query,
  });

  if (rule.grain !== undefined) {
    const span = wholePeriods(day, rule.grain).current;
    const value = await valueOf(ctx, rule.measure, span, day);
    if (!beyond(value)) return undefined;
    const when = asOf(model, measure) ? `at the end of ${WORDS[rule.grain].last}` : WORDS[rule.grain].last;
    const text = `${figureClause(withoutPeriod(measure.label), measure.format, value as number, currency, ` ${when}`)}, ${side} the alert line of ${line}.`;
    return { alert: make(text, { measures: [rule.measure], time: span }), key: `${rule.grain}:${span.from}` };
  }

  // With no grain the figure is the one that stands today. It fires on the day the line is crossed, and
  // stays quiet while the figure stays on the wrong side of it.
  const value = await valueOf(ctx, rule.measure, { to: day }, day);
  if (!beyond(value)) return undefined;
  if (firedBefore && beyond(await valueOf(ctx, rule.measure, { to: addDays(day, -1) }, day))) return undefined;
  const text = `${measure.label} ${isPlural(measure.label) ? 'are' : 'is'} ${formatValue(value, measure.format, currency)}, ${side} the alert line of ${line}.`;
  return { alert: make(text, { measures: [rule.measure], time: { to: day } }), key: `from:${day}` };
}

async function freshnessAlerts(ctx: AutomationContext, rule: Extract<AlertRule, { kind: 'freshness' }>, day: string): Promise<Raised[]> {
  const watched = ctx.project.contracts.filter((c) => c.staleAfterDays !== undefined);
  if (watched.length === 0) return [];
  const loaded = await ctx.engine.query(
    [
      'select source, table_name, max(day) as last_loaded',
      'from ops.load_log',
      // A file skipped as a repeat still arrived. One that was quarantined is no use to anybody.
      "where status in ('loaded', 'skipped')",
      `  and day <= ${dayValue(day)}`,
      'group by source, table_name',
      'order by source, table_name',
    ].join('\n'),
  );
  const raised: Raised[] = [];
  for (const contract of watched) {
    const row = loaded.rows.find((r) => r.source === contract.source && r.table_name === contract.table);
    const last = row === undefined || row.last_loaded === null ? undefined : String(row.last_loaded);
    const allowed = contract.staleAfterDays as number;
    const name = `${contract.source}.${contract.table}`;
    const due = `It ${CADENCE[contract.cadence]} and counts as late after ${count(allowed, 'day', 'days')}.`;
    let text: string;
    let detail: Row;
    if (last === undefined) {
      text = `No usable ${name} file (${contract.system}) has ever come in. ${due}`;
      detail = { source: contract.source, table: contract.table, last_loaded: null, days: null };
    } else {
      const age = diffDays(last, day);
      if (age <= allowed) continue;
      text = `No usable ${name} file (${contract.system}) has come in since ${longDay(last)}, ${count(age, 'day', 'days')} ago. ${due}`;
      detail = { source: contract.source, table: contract.table, last_loaded: last, days: age };
    }
    raised.push({
      alert: { rule: rule.id, day, severity: 'warning', title: `${rule.title}: ${name}`, text, notify: rule.notify, detail: [detail] },
      // One alert for each stretch without a file. A file that loads starts the count again.
      key: `${name} since ${last ?? 'the start'}`,
    });
  }
  return raised;
}

async function testAlerts(ctx: AutomationContext, rule: Extract<AlertRule, { kind: 'tests' }>, day: string, tests: TestResult[]): Promise<Raised[]> {
  const failing = tests.filter((t) => !t.passed);
  if (failing.length === 0) return [];
  // The day each failing test last began to fail, so one that stays broken is reported once.
  const began = await ctx.engine.query(
    [
      'with last_pass as (',
      '  select model, name, max(run) filter (where passed) as run',
      '  from ops.test_results',
      '  group by model, name',
      ')',
      'select t.model, t.name, min(t.run) as first_run, min(t.day) as first_day',
      'from ops.test_results as t',
      'join last_pass as p on p.model = t.model and p.name = t.name',
      'where not t.passed',
      '  and t.run > coalesce(p.run, 0)',
      'group by t.model, t.name',
      'order by t.model, t.name',
    ].join('\n'),
  );
  return failing.map((test) => {
    const row = began.rows.find((r) => r.model === test.model && r.name === test.name);
    const since = row === undefined ? day : row.first_day === null ? `run ${row.first_run}` : String(row.first_day);
    const error = test.failures === 0 ? String(test.sample[0]?.error ?? '').split('\n')[0].trim() : '';
    const text =
      test.failures > 0
        ? `The check ${test.name} on ${test.model} failed: ${count(test.failures, 'row breaks', 'rows break')} it.`
        : `The check ${test.name} on ${test.model} could not run${error === '' ? '.' : `: ${error.replace(/\.$/, '')}.`}`;
    const alert: Alert = { rule: rule.id, day, severity: 'problem', title: `${rule.title}: ${test.name} on ${test.model}`, text, notify: rule.notify };
    if (test.sample.length > 0) alert.detail = test.sample;
    return { alert, key: `${test.model} ${test.name} since ${since}` };
  });
}

/** Why a file was kept out, in sentences. The loader's own words are short notes; these are for a person. */
function quarantineText(record: LoadRecord): string {
  const name = `${record.source}.${record.table}`;
  const reason = record.reason;
  let m = /^required column missing: (.+?)(?: \(the file has (?:a column|columns) the contract does not know: (.+)\))?$/.exec(reason);
  if (m) {
    const missing = m[1].split(', ');
    const lacks = missing.length === 1 ? `It has no ${missing[0]} column, which the ${name} contract requires.` : `It has no ${listed(missing)} columns, which the ${name} contract requires.`;
    if (m[2] === undefined) return lacks;
    const unknown = m[2].split(', ');
    return `${lacks} It does have ${unknown.length === 1 ? 'a column' : 'columns'} the contract does not know (${unknown.join(', ')}), so a column may have been renamed.`;
  }
  m = /^(\d+) of (\d+) rows rejected, which is more than a fifth\. First, row (\d+): (.+)$/.exec(reason);
  if (m) {
    return `${count(Number(m[1]), 'row', 'rows')} of ${formatValue(Number(m[2]), 'integer', '')} broke the contract, which is more than the fifth that is let through. The first was row ${m[3]}: ${m[4]}.`;
  }
  m = /^column appears twice in the header: (.+)$/.exec(reason);
  if (m) return `Its header names ${m[1]} twice.`;
  m = /^(?:not a readable CSV|the file could not be read): (.+)$/.exec(reason);
  if (m) return `It could not be read as CSV: ${m[1].replace(/\.$/, '')}.`;
  if (reason === 'no contract for this table') return `There is no contract for ${name}, so there is nothing to check it against.`;
  if (reason === 'the file is empty') return 'It is empty.';
  if (reason === 'the file has no header row') return 'It has no header row.';
  return reason === '' ? 'The loader gave no reason.' : `${upperFirst(reason).replace(/\.$/, '')}.`;
}

async function loadAlerts(ctx: AutomationContext, rule: Extract<AlertRule, { kind: 'loads' }>, day: string, loads: LoadRecord[]): Promise<Raised[]> {
  const raised: Raised[] = [];
  for (const record of loads) {
    if (record.day !== day) continue;
    const name = `${record.source}.${record.table}`;
    const base = { rule: rule.id, day, title: `${rule.title}: ${name}`, notify: rule.notify };
    const key = `${day} ${record.file}`;
    if (record.status === 'quarantined') {
      const text = `${record.file} was not loaded. ${quarantineText(record)} Nothing from it reached the warehouse.`;
      raised.push({ alert: { ...base, severity: 'problem', text }, key });
      continue;
    }
    if (record.status === 'skipped') {
      // A whole-table file that matches the last one is what a quiet week looks like, not a mistake.
      const contract = ctx.project.contracts.find((c) => c.source === record.source && c.table === record.table);
      if (contract?.mode === 'snapshot') continue;
      let text = `${record.file} was skipped: ${record.reason}.`;
      if (record.reason === 'same file already loaded') {
        const earlier = await ctx.engine.query(
          [
            'select file, day',
            'from ops.load_log',
            `where hash = ${quoteValue(record.hash)}`,
            `  and source = ${quoteValue(record.source)}`,
            `  and table_name = ${quoteValue(record.table)}`,
            "  and status = 'loaded'",
            'order by seq desc',
            'limit 1',
          ].join('\n'),
        );
        const first = earlier.rows[0];
        const same = first === undefined ? 'a file already loaded' : `${first.file}, loaded ${first.day === day ? 'the same day' : `on ${longDay(String(first.day))}`}`;
        text = `${record.file} has the same contents as ${same}, so it was skipped. Nothing was counted twice.`;
      }
      // Harmless, but someone sent the same thing twice and may want to know.
      raised.push({ alert: { ...base, severity: 'info', text }, key });
      continue;
    }
    if (record.reason === '') continue;

    // Loaded, with something to say about it.
    const sentences: string[] = [];
    let detail: Row[] | undefined;
    if (record.rowsRejected > 0) {
      const rejected = await ctx.engine.query(
        [
          'select file_row, reason, row_text',
          'from ops.rejected_rows',
          `where file = ${quoteValue(record.file)}`,
          `  and hash = ${quoteValue(record.hash)}`,
          'order by file_row',
          'limit 5',
        ].join('\n'),
      );
      const first = rejected.rows[0];
      sentences.push(
        `${record.file} loaded ${formatValue(record.rowsLoaded, 'integer', '')} of ${count(record.rowsRead, 'row', 'rows')}. ${upperFirst(count(record.rowsRejected, 'row', 'rows'))} broke the contract and ${record.rowsRejected === 1 ? 'was' : 'were'} kept out.`,
      );
      if (first !== undefined) sentences.push(`${record.rowsRejected === 1 ? 'It was' : 'The first was'} row ${first.file_row}: ${first.reason}.`);
      if (rejected.rows.length > 0) detail = rejected.rows;
    } else {
      sentences.push(`${record.file} loaded, but not as the ${name} contract describes it.`);
    }
    for (const note of record.reason.split('; ')) {
      let m = /^new column ignored: (.+)$/.exec(note);
      if (m) sentences.push(`A column the contract does not know was ignored: ${m[1]}.`);
      m = /^optional column missing, loaded as null: (.+)$/.exec(note);
      if (m) sentences.push(`The optional column ${m[1]} was missing and loaded as empty.`);
    }
    const alert: Alert = { ...base, severity: 'warning', text: sentences.join(' ') };
    if (detail !== undefined) alert.detail = detail;
    raised.push({ alert, key });
  }
  return raised;
}

/**
 * Runs every alert rule for one day and returns the alerts that fire, in the order of the rules.
 *
 *  - change: the measure in the latest whole period against the one before. A negative threshold fires on a
 *    fall of more than that share, a positive one on a rise. With "by", it says what is behind the move: for
 *    a measure whose parts add up, the value that accounts for most of it (explainChange in drivers.ts, the
 *    same reasoning as the question box); for any other, each dimension's values that moved most. Where a
 *    percentage would mislead (the figure crossed zero, or grew more than fourfold) the two figures are given.
 *  - threshold: the measure against a fixed value, in the latest whole period when the rule has a grain,
 *    otherwise as it stands on the day.
 *  - freshness: a source whose contract sets staleAfterDays and whose last usable file (loaded, or skipped
 *    as a repeat) is older than that.
 *  - tests: each failing model test, with how many rows break it.
 *  - loads: each of the day's files that was quarantined, skipped as a repeat, or loaded with rows kept out
 *    or columns not as the contract has them. An unchanged snapshot file is not a repeat worth raising.
 *
 * Each alert is written to ops.alerts with what it was raised for: the period, the source and the day its
 * last file loaded, the test and the day it began to fail, or the file. The same rule does not fire for the
 * same thing again, so calling this twice for a day returns nothing the second time.
 *
 * A change or threshold rule whose measure cannot be queried is passed over without an alert.
 */
export async function evaluateAlerts(ctx: AutomationContext, day: string, facts: { loads: LoadRecord[]; tests: TestResult[] }): Promise<Alert[]> {
  if (!isDay(day)) throw new Error(`Alerts are worked out for a day written YYYY-MM-DD, not ${JSON.stringify(day)}.`);
  if (ctx.project.alerts.length === 0) return [];

  const already = await ctx.engine.query('select rule, period from ops.alerts order by rule, period');
  const fired = new Set(already.rows.map((row) => JSON.stringify([row.rule, row.period])));
  const rulesFired = new Set(already.rows.map((row) => String(row.rule)));

  const alerts: Alert[] = [];
  const rows: string[] = [];
  for (const rule of ctx.project.alerts) {
    let raised: Raised[];
    switch (rule.kind) {
      case 'change':
      case 'threshold': {
        let one: Raised | undefined;
        try {
          one = rule.kind === 'change' ? await changeAlert(ctx, rule, day) : await thresholdAlert(ctx, rule, day, rulesFired.has(rule.id));
        } catch {
          // The measure cannot be queried, most likely because its model did not build. The failed build
          // and its tests are reported in their own right, so the rule is passed over.
        }
        raised = one === undefined ? [] : [one];
        break;
      }
      case 'freshness':
        raised = await freshnessAlerts(ctx, rule, day);
        break;
      case 'tests':
        raised = await testAlerts(ctx, rule, day, facts.tests);
        break;
      case 'loads':
        raised = await loadAlerts(ctx, rule, day, facts.loads);
        break;
    }
    for (const { alert, key } of raised) {
      const id = JSON.stringify([alert.rule, key]);
      if (fired.has(id)) continue;
      fired.add(id);
      alerts.push(alert);
      rows.push(
        [dayValue(day), quoteValue(alert.rule), quoteValue(alert.severity), quoteValue(alert.title), quoteValue(alert.text), quoteValue(alert.notify), quoteValue(key)].join(', '),
      );
    }
  }

  if (rows.length > 0) {
    await ctx.engine.exec(`insert into ops.alerts (day, rule, severity, title, text, notify, period)\nvalues\n  (${rows.join('),\n  (')})`);
  }
  return alerts;
}

// ------------------------------------------------------------------------------------------------ digests

/** Whether a digest rule's note is due: weekly ones on a Monday, monthly ones on the first of the month. */
export function digestDue(rule: DigestRule, day: string): boolean {
  return rule.every === 'week' ? weekday(day) === 0 : day.endsWith('-01');
}

function measureLine(model: SemanticModel, measure: MeasureDef, current: number | null, previous: number | null, grain: Grain, currency: string): string {
  const words = WORDS[grain];
  // The line names its own period, so a label that ends "in the period" does not say it twice.
  const label = withoutPeriod(measure.label);
  if (current === null) return `${label} ${isPlural(label) ? 'have' : 'has'} no figure for ${words.last}.`;
  const when = asOf(model, measure) ? `at the end of ${words.last}` : words.last;
  const how = moved(current, previous, measure.format, words.before, currency);
  const stood = figureClause(label, measure.format, current, currency, ` ${when}`);
  if (how === undefined) return `${stood}, with nothing from ${words.before} to set it against.`;
  return `${stood}, ${how}.`;
}

/** The short form, for measures past the first few: "Orders 412 (up 3%)". */
function measureShort(measure: MeasureDef, current: number | null, previous: number | null, currency: string): string {
  const label = lowerFirst(withoutPeriod(measure.label));
  if (current === null) return `no figure for ${label}`;
  const value = formatValue(current, measure.format, currency);
  const how = moved(current, previous, measure.format, 'before', currency);
  // "up 3%", "level", or the earlier figure where a percentage would mislead: "$4.0M before".
  const short = how?.replace(/ (on|with) before$/, '').replace(/^against /, '');
  return short === undefined ? `${label} ${value}` : `${label} ${value} (${short})`;
}

async function writeDigest(ctx: AutomationContext, rule: DigestRule, day: string): Promise<Digest> {
  const model = ctx.project.semantic;
  const currency = ctx.project.info.currency;
  const grain: Grain = rule.every;
  const { current: span, previous: spanBefore } = wholePeriods(day, grain);
  const measures = rule.measures.map((name) => model.measures.find((m) => m.name === name)).filter((m): m is MeasureDef => m !== undefined);
  const names = measures.map((m) => m.name);
  const lines: string[] = [];
  const queries: MetricQuery[] = [];

  // Each measure in the latest whole period, against the one before.
  const now: MetricQuery = { measures: names, time: span };
  const before: MetricQuery = { measures: names, time: spanBefore };
  queries.push(now, before);
  const currentRow = (await runQuery(ctx.engine, model, now, day)).rows[0];
  const previousRow = (await runQuery(ctx.engine, model, before, day)).rows[0];
  const full = measures.length > 3 ? measures.slice(0, 2) : measures;
  for (const measure of full) {
    lines.push(measureLine(model, measure, numberIn(currentRow, measure.name), numberIn(previousRow, measure.name), grain, currency));
  }
  const rest = measures.slice(full.length);
  if (rest.length > 0) {
    lines.push(`Also ${listed(rest.map((m) => measureShort(m, numberIn(currentRow, m.name), numberIn(previousRow, m.name), currency)))}.`);
  }

  // What moved the first measure most, along each dimension the rule names.
  const lead = measures[0];
  // With no figure for the period there is no move to name: every value would read as having fallen to nothing.
  const by = lead === undefined || numberIn(currentRow, lead.name) === null ? [] : splitsFor(model, lead.name, rule.by);
  if (lead !== undefined && by.length > 0) {
    const drivers = await findDrivers(ctx.engine, model, { measure: lead.name, current: span, previous: spanBefore, dimensions: by }, day);
    const said: string[] = [];
    for (const group of moversOf(drivers)) {
      queries.push({ measures: [lead.name], dimensions: [group.dimension], time: span });
      const top = group.rows[0];
      if (top === undefined) continue;
      const move = `${top.value}, ${top.delta > 0 ? 'up' : 'down'} ${sizeText(top.delta, lead.format, currency)}`;
      said.push(said.length === 0 ? `By ${dimensionLabel(model, group.dimension)}, the biggest move in ${lowerFirst(lead.label)} was ${move}.` : `By ${dimensionLabel(model, group.dimension)} it was ${move}.`);
    }
    if (said.length > 0) lines.push(said.join(' '));
  }

  // A note with little to say gets the year so far, so it is never one bare line.
  if (lines.length < 2 && lead !== undefined && !asOf(model, lead)) {
    const year: MetricQuery = { measures: [lead.name], time: { from: startOf(span.to, 'year'), to: span.to } };
    queries.push(year);
    const value = numberIn((await runQuery(ctx.engine, model, year, day)).rows[0], lead.name);
    if (value !== null) lines.push(`${lead.label} for ${span.to.slice(0, 4)} so far is ${formatValue(value, lead.format, currency)}.`);
  }

  // Alerts raised for this person since the last note went out.
  const since = grain === 'week' ? addDays(day, -7) : addPeriods(day, 'month', -1);
  const raised = await ctx.engine.query(
    [
      'select day, title',
      'from ops.alerts',
      `where notify = ${quoteValue(rule.to)}`,
      `  and day > ${dayValue(since)}`,
      `  and day <= ${dayValue(day)}`,
      'order by day desc, rule desc, period desc',
    ].join('\n'),
  );
  if (raised.rows.length === 0) {
    lines.push('No alerts for you since the last note.');
  } else {
    const shown = raised.rows
      .slice(0, 3)
      .reverse()
      .map((row) => `${row.title} (${shortDay(String(row.day))})`);
    const total = count(raised.rows.length, 'alert', 'alerts');
    lines.push(`${total} for you since the last note${raised.rows.length > shown.length ? ', the latest' : ''}: ${listed(shown)}.`);
  }

  return { rule: rule.id, day, to: rule.to, title: `${rule.title}: ${formatPeriod(span.from, grain)}`, lines, queries };
}

/**
 * The notes due on a day: weekly rules on Mondays, monthly rules on the first of the month. Each says how
 * its measures did in the latest whole period against the one before, what moved the first measure most
 * along the rule's dimensions, and which alerts were raised for the person since their last note.
 * It writes nothing to the warehouse, so asking twice gives the same notes twice.
 */
export async function writeDigests(ctx: AutomationContext, day: string): Promise<Digest[]> {
  if (!isDay(day)) throw new Error(`Digests are written for a day written YYYY-MM-DD, not ${JSON.stringify(day)}.`);
  const digests: Digest[] = [];
  for (const rule of ctx.project.digests) {
    if (digestDue(rule, day)) digests.push(await writeDigest(ctx, rule, day));
  }
  return digests;
}

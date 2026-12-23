// The semantic layer: a MetricQuery goes in, SQL comes out, and nothing else asks the warehouse anything.
//
// How a query is answered:
//  - Every aggregate measure the query needs, including the ones underneath ratio and derived measures, is
//    worked out in a CTE for its fact table. A fact gets one CTE for its ordinary sums, one for its balances
//    ('last') and one for its running totals ('cumulative'), because each reads a different set of rows.
//  - A balance with no time grain is read on the latest snapshot day on or before the range's end. Where the
//    range starts makes no difference to it: "today" and "last week" are the balance as it then stood.
//  - A measure's own condition is a FILTER on its aggregate, not a WHERE on the CTE. So a group has a row
//    whenever its fact has any row for it in the range, and the measure is NULL (or 0 for a count) when none
//    of those rows meet the condition.
//  - Measures from different CTEs are lined up on the dimensions and the period, keeping groups that exist
//    on either side. A measure is NULL for a group its fact has no row for.
//  - Ratio and derived measures are arithmetic in the final select. Every division is guarded, so dividing
//    by zero or by NULL gives NULL.
//  - With a time grain and no dimensions there is a row for every period in the range, empty or not. With
//    dimensions, a group has a row only for the periods where it has data; a running total has a row for
//    every period from the group's first row on.
//  - A rate of return (xirr) cannot be solved in SQL. Its dated cash flows are fetched with a second
//    statement and the rate is solved here.

import { diffDays, isDay, quoteValue, startOf } from './text.ts';
import type {
  AggregateMeasure,
  DimensionDef,
  Engine,
  FactDef,
  Grain,
  MeasureDef,
  MetricQuery,
  MetricResult,
  QueryFilter,
  QueryProblem,
  ResultColumn,
  Row,
  SemanticModel,
  Value,
  XirrMeasure,
} from './types.ts';

/** Thrown when a query cannot be answered. It carries every problem checkQuery found. */
export class QueryError extends Error {
  problems: QueryProblem[];

  constructor(problems: QueryProblem[]) {
    super(problems.map((p) => p.message).join(' '));
    this.name = 'QueryError';
    this.problems = problems;
  }
}

// ------------------------------------------------------------------------------------------------ names

const GRAINS: Grain[] = ['day', 'week', 'month', 'quarter', 'year'];

const STEP: Record<Grain, string> = {
  day: '1 day',
  week: '7 days',
  month: '1 month',
  quarter: '3 months',
  year: '1 year',
};

const GRAIN_LABEL: Record<Grain, string> = { day: 'Day', week: 'Week', month: 'Month', quarter: 'Quarter', year: 'Year' };

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Every word DuckDB 1.5 will not take as a bare column or table name in all positions (its reserved,
// type_function and column_name keywords). A name on this list is written in double quotes.
const KEYWORDS = new Set(
  (
    'all analyse analyze and any array as asc asymmetric both case cast check collate column constraint create default ' +
    'deferrable desc describe distinct do else end except false fetch for foreign from group having in initially ' +
    'intersect into lambda lateral leading limit not null offset on only or order pivot pivot_longer pivot_wider ' +
    'placing primary qualify references returning select show some summarize symmetric table then to trailing true ' +
    'union unique unpivot using variadic when where window with ' +
    'anti asof at authorization binary by collation columns concurrently cross freeze full generated glob ilike inner ' +
    'is isnull join left like map natural notnull outer overlaps positional right semi similar struct tablesample ' +
    'try_cast unpack verbose ' +
    'between bigint bit boolean char character coalesce dec decimal exists extract float grouping grouping_id inout ' +
    'int integer interval national nchar none nullif numeric out overlay position precision real row setof smallint ' +
    'substring time timestamp treat trim values varchar xmlattributes xmlconcat xmlelement xmlexists xmlforest ' +
    'xmlnamespaces xmlparse xmlpi xmlroot xmlserialize xmltable'
  ).split(' '),
);

/**
 * A name from the model, checked and ready for SQL. It is written bare so the SQL stays readable, and in
 * double quotes only when DuckDB would read the bare word as a keyword.
 */
export function sqlName(name: string, what: string): string {
  if (typeof name !== 'string' || !PLAIN_NAME.test(name)) {
    throw new Error(`${what} ${JSON.stringify(name)} cannot go into SQL: a name is letters, digits and underscores, not starting with a digit.`);
  }
  return KEYWORDS.has(name.toLowerCase()) ? `"${name}"` : name;
}

function sqlTable(table: string, what: string): string {
  const pieces = typeof table === 'string' ? table.split('.') : [];
  if (pieces.length < 1 || pieces.length > 2) {
    throw new Error(`${what} ${JSON.stringify(table)} cannot go into SQL: a table is written schema.table.`);
  }
  return pieces.map((p) => sqlName(p, what)).join('.');
}

/** SQL written in the model (a measure's expression, a join condition). One expression, nothing more. */
function sqlFragment(text: string, what: string): string {
  if (typeof text !== 'string' || text.trim() === '') throw new Error(`${what} is empty.`);
  if (/;|--|\/\*/.test(text)) throw new Error(`${what} must be one expression, with no semicolon and no comment: ${text}`);
  return text.trim();
}

function dateLiteral(day: string): string {
  return `date '${day}'`;
}

// ------------------------------------------------------------------------------------------------ the model

interface Lookup {
  measures: Map<string, MeasureDef>;
  dimensions: Map<string, DimensionDef>;
  facts: Map<string, FactDef>;
  /** Every measure and dimension name, so a made-up column name can avoid them. */
  taken: Set<string>;
}

function lookup(model: SemanticModel): Lookup {
  const taken = new Set<string>(['period', 'period_end', 'last_day']);
  for (const m of model.measures) taken.add(m.name.toLowerCase());
  for (const d of model.dimensions) taken.add(d.name.toLowerCase());
  return {
    measures: new Map(model.measures.map((m) => [m.name, m])),
    dimensions: new Map(model.dimensions.map((d) => [d.name, d])),
    facts: new Map(model.facts.map((f) => [f.name, f])),
    taken,
  };
}

function freeName(look: Lookup, wanted: string): string {
  let name = wanted;
  while (look.taken.has(name.toLowerCase())) name += '_';
  return name;
}

function factOf(look: Lookup, measure: AggregateMeasure | XirrMeasure): FactDef {
  const fact = look.facts.get(measure.fact);
  if (!fact) throw new Error(`The measure "${measure.name}" names the fact "${measure.fact}", which is not in the model.`);
  return fact;
}

// A measure as arithmetic over aggregate measures.
type Expr =
  | { kind: 'number'; text: string }
  | { kind: 'measure'; name: string }
  | { kind: 'negate'; arg: Expr }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/'; left: Expr; right: Expr };

/** Reads a derived measure's expression: numbers, {measure} names, + - * / and brackets. */
function parseDerived(text: string, owner: string): Expr {
  const fail = (at: number): never => {
    throw new Error(
      `The measure "${owner}" has an expression I cannot read at "${text.slice(at, at + 12)}". It may hold numbers, {measure} names, + - * / and brackets.`,
    );
  };
  let i = 0;
  const skip = () => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const primary = (): Expr => {
    skip();
    const c = text[i];
    if (c === '(') {
      i++;
      const inner = sum();
      skip();
      if (text[i] !== ')') fail(i);
      i++;
      return inner;
    }
    if (c === '-') {
      i++;
      return { kind: 'negate', arg: primary() };
    }
    if (c === '{') {
      const close = text.indexOf('}', i);
      if (close < 0) fail(i);
      const name = text.slice(i + 1, close).trim();
      if (!PLAIN_NAME.test(name)) fail(i);
      i = close + 1;
      return { kind: 'measure', name };
    }
    const number = /^\d+(\.\d+)?/.exec(text.slice(i));
    if (!number) return fail(i);
    i += number[0].length;
    return { kind: 'number', text: number[0] };
  };
  const product = (): Expr => {
    let left = primary();
    for (;;) {
      skip();
      const op = text[i];
      if (op !== '*' && op !== '/') return left;
      i++;
      left = { kind: 'binary', op, left, right: primary() };
    }
  };
  const sum = (): Expr => {
    let left = product();
    for (;;) {
      skip();
      const op = text[i];
      if (op !== '+' && op !== '-') return left;
      i++;
      left = { kind: 'binary', op, left, right: product() };
    }
  };
  if (typeof text !== 'string') fail(0);
  const tree = sum();
  skip();
  if (i < text.length) fail(i);
  return tree;
}

/** A ratio or derived measure opened out until only aggregate measures are left. */
function expand(look: Lookup, measure: MeasureDef, trail: string[] = []): Expr {
  if (trail.includes(measure.name)) {
    throw new Error(`The measure "${measure.name}" is defined in terms of itself (${[...trail, measure.name].join(' > ')}).`);
  }
  const under = (name: string): Expr => {
    const child = look.measures.get(name);
    if (!child) throw new Error(`The measure "${measure.name}" is built from "${name}", which is not in the model.`);
    if (child.type === 'xirr') {
      throw new Error(`The measure "${measure.name}" is built from "${name}", a rate of return, which cannot be used inside another measure.`);
    }
    return expand(look, child, [...trail, measure.name]);
  };
  const open = (e: Expr): Expr => {
    if (e.kind === 'measure') return under(e.name);
    if (e.kind === 'negate') return { kind: 'negate', arg: open(e.arg) };
    if (e.kind === 'binary') return { kind: 'binary', op: e.op, left: open(e.left), right: open(e.right) };
    return e;
  };
  switch (measure.type) {
    case 'ratio':
      return { kind: 'binary', op: '/', left: under(measure.numerator), right: under(measure.denominator) };
    case 'derived':
      return open(parseDerived(measure.expr, measure.name));
    case 'xirr':
      throw new Error(`The measure "${measure.name}" is a rate of return and has no SQL expression.`);
    default:
      factOf(look, measure);
      return { kind: 'measure', name: measure.name };
  }
}

function namesIn(e: Expr, into: string[] = []): string[] {
  if (e.kind === 'measure') {
    if (!into.includes(e.name)) into.push(e.name);
  } else if (e.kind === 'negate') {
    namesIn(e.arg, into);
  } else if (e.kind === 'binary') {
    namesIn(e.left, into);
    namesIn(e.right, into);
  }
  return into;
}

function terminalOf(look: Lookup, measure: XirrMeasure): MeasureDef | undefined {
  if (measure.terminal === undefined) return undefined;
  const terminal = look.measures.get(measure.terminal);
  if (!terminal) throw new Error(`The measure "${measure.name}" names "${measure.terminal}" as what is still held, which is not in the model.`);
  if (terminal.type === 'xirr') throw new Error(`The measure "${measure.name}" names "${measure.terminal}" as what is still held, but that is a rate of return too.`);
  return terminal;
}

function basesOf(look: Lookup, measure: MeasureDef): AggregateMeasure[] {
  if (measure.type === 'xirr') {
    factOf(look, measure);
    const terminal = terminalOf(look, measure);
    return terminal ? basesOf(look, terminal) : [];
  }
  return namesIn(expand(look, measure)).map((name) => look.measures.get(name) as AggregateMeasure);
}

/** Where a measure's rows come from: each aggregate (or rate of return) under it, with its fact. */
function sourcesOf(look: Lookup, measure: MeasureDef): { base: AggregateMeasure | XirrMeasure; fact: FactDef }[] {
  const sources: { base: AggregateMeasure | XirrMeasure; fact: FactDef }[] = [];
  if (measure.type === 'xirr') sources.push({ base: measure, fact: factOf(look, measure) });
  for (const base of basesOf(look, measure)) sources.push({ base, fact: factOf(look, base) });
  return sources;
}

function reaches(fact: FactDef, dimension: DimensionDef): boolean {
  return dimension.table === fact.name || fact.joins.some((j) => j.table === dimension.table);
}

function measureNamed(look: Lookup, name: string): MeasureDef {
  const measure = look.measures.get(name);
  if (!measure) throw new Error(`There is no measure called "${name}".`);
  return measure;
}

/** The aggregate measures a measure is worked out from, to any depth. For a rate of return: those under what is still held. */
export function baseMeasures(model: SemanticModel, measure: string): AggregateMeasure[] {
  const look = lookup(model);
  return basesOf(look, measureNamed(look, measure));
}

/** The fact tables a measure reads, in the order it first uses them. */
export function measureFacts(model: SemanticModel, measure: string): FactDef[] {
  const look = lookup(model);
  const facts: FactDef[] = [];
  for (const source of sourcesOf(look, measureNamed(look, measure))) {
    if (!facts.includes(source.fact)) facts.push(source.fact);
  }
  return facts;
}

/** The dimensions a measure can be split or filtered by, in the model's order. */
export function reachable(model: SemanticModel, measure: string): string[] {
  const look = lookup(model);
  const sources = sourcesOf(look, measureNamed(look, measure));
  return model.dimensions.filter((d) => sources.every((s) => reaches(s.fact, d))).map((d) => d.name);
}

// ------------------------------------------------------------------------------------------------ checking

function unique<T>(items: T[]): T[] {
  return items.filter((item, i) => items.indexOf(item) === i);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function whyUnreachable(look: Lookup, measure: MeasureDef, dimension: DimensionDef, verb: string): string | undefined {
  for (const source of sourcesOf(look, measure)) {
    if (reaches(source.fact, dimension)) continue;
    const own = look.facts.get(dimension.table);
    if (own) {
      return `${measure.label} cannot be ${verb} ${dimension.label}: ${dimension.label} is a column of the ${own.name} table, and ${source.base.label} comes from the ${source.fact.name} table.`;
    }
    const via = source.base.name === measure.name ? '' : `it is built from ${source.base.label}, and `;
    return `${measure.label} cannot be ${verb} ${dimension.label}: ${via}the ${source.fact.name} table has no link to ${dimension.table}.`;
  }
  return undefined;
}

/** Everything wrong with a query, in words a person can act on. An empty list means it can be run. */
export function checkQuery(model: SemanticModel, q: MetricQuery): QueryProblem[] {
  const look = lookup(model);
  const problems: QueryProblem[] = [];
  const add = (code: QueryProblem['code'], message: string) => {
    if (!problems.some((p) => p.message === message)) problems.push({ code, message });
  };

  const measureNames = Array.isArray(q.measures) ? unique(q.measures) : [];
  const measures: MeasureDef[] = [];
  if (measureNames.length === 0) add('unknown_measure', 'A query needs at least one measure.');
  for (const name of measureNames) {
    const measure = look.measures.get(name);
    if (!measure) {
      add('unknown_measure', `There is no measure called "${name}".`);
      continue;
    }
    try {
      sourcesOf(look, measure);
      measures.push(measure);
    } catch (error) {
      add('unknown_measure', messageOf(error));
    }
  }

  const dimensionNames = Array.isArray(q.dimensions) ? unique(q.dimensions) : [];
  for (const name of dimensionNames) {
    const dimension = look.dimensions.get(name);
    if (!dimension) {
      add('unknown_dimension', `There is no dimension called "${name}".`);
      continue;
    }
    for (const measure of measures) {
      const why = whyUnreachable(look, measure, dimension, 'split by');
      if (why) add('unreachable_dimension', why);
    }
  }

  const time = q.time ?? {};
  if (time.grain !== undefined) {
    if (!GRAINS.includes(time.grain)) {
      add('unsupported_grain', `"${String(time.grain)}" is not a time grain. Use day, week, month, quarter or year.`);
    } else {
      for (const measure of measures) {
        if (measure.type !== 'xirr') continue;
        add(
          'unsupported_grain',
          `${measure.label} is a rate of return worked out from dated cash flows, so it has no value per ${time.grain}. Ask for it without a time grain.`,
        );
      }
    }
  }
  for (const end of ['from', 'to'] as const) {
    const day = time[end];
    if (day !== undefined && !isDay(day)) add('unsupported_grain', `The time range's "${end}" must be a day written YYYY-MM-DD, not ${JSON.stringify(day)}.`);
  }
  if (isDay(time.from) && isDay(time.to) && (time.from as string) > (time.to as string)) {
    add('unsupported_grain', `The time range starts on ${time.from}, after it ends on ${time.to}.`);
  }

  for (const filter of q.filters ?? []) {
    const dimension = look.dimensions.get(filter.dimension);
    if (!dimension) {
      add('unknown_dimension', `There is no dimension called "${filter.dimension}" to filter by.`);
      continue;
    }
    if (filter.op !== 'in' && filter.op !== 'not in') {
      add('bad_filter', `The filter on ${dimension.label} uses "${String(filter.op)}". Only "in" and "not in" are understood.`);
    }
    if (!Array.isArray(filter.values) || filter.values.length === 0) {
      add('bad_filter', `The filter on ${dimension.label} lists no values.`);
    } else if (filter.values.some((v) => typeof v !== 'string')) {
      add('bad_filter', `The filter on ${dimension.label} must list its values as text.`);
    }
    for (const measure of measures) {
      const why = whyUnreachable(look, measure, dimension, 'filtered by');
      if (why) add('unreachable_dimension', why);
    }
  }

  const fields = [...dimensionNames, ...(time.grain !== undefined ? ['period'] : []), ...measureNames];
  for (const order of q.orderBy ?? []) {
    if (!fields.includes(order.field)) {
      add('bad_order', `Cannot order by "${order.field}": it is not one of the columns asked for (${fields.join(', ')}).`);
    }
    if (order.dir !== 'asc' && order.dir !== 'desc') {
      add('bad_order', `The order on "${order.field}" must be "asc" or "desc", not "${String(order.dir)}".`);
    }
  }
  if (q.limit !== undefined && !(Number.isInteger(q.limit) && q.limit > 0)) {
    add('bad_order', `The limit must be a whole number above zero, not ${String(q.limit)}.`);
  }

  return problems;
}

// ------------------------------------------------------------------------------------------------ the plan

/**
 * Which end comes first when rows are listed by a measure and nobody asked for an order: the largest,
 * unless the measure says the smallest is what a reader looks for (months of cash left, days to deliver).
 * A row with no value goes last either way.
 */
export function listOrder(measure: MeasureDef | undefined): 'asc' | 'desc' {
  return measure?.sort === 'asc' ? 'asc' : 'desc';
}

interface Plan {
  look: Lookup;
  query: MetricQuery;
  measures: MeasureDef[];
  dimensions: DimensionDef[];
  grain?: Grain;
  from?: string;
  to: string;
  filters: { dimension: DimensionDef; op: QueryFilter['op']; values: string[] }[];
  order: { field: string; dir: 'asc' | 'desc' }[];
  limit?: number;
  /** Hidden column holding each sortBy dimension's sort value, by dimension name. */
  sortColumns: Map<string, string>;
}

function makePlan(model: SemanticModel, q: MetricQuery, today: string): Plan {
  const problems = checkQuery(model, q);
  if (problems.length > 0) throw new QueryError(problems);
  if (!isDay(today)) throw new Error(`Today must be a day written YYYY-MM-DD, not ${JSON.stringify(today)}.`);

  const look = lookup(model);
  const measures = unique(q.measures).map((name) => look.measures.get(name) as MeasureDef);
  const dimensions = unique(q.dimensions ?? []).map((name) => look.dimensions.get(name) as DimensionDef);
  const grain = q.time?.grain;

  // The order always ends in the period and every dimension, so no two rows can swap places.
  const order: Plan['order'] = [];
  const put = (field: string, dir: 'asc' | 'desc') => {
    if (!order.some((o) => o.field === field)) order.push({ field, dir });
  };
  if (q.orderBy && q.orderBy.length > 0) {
    for (const o of q.orderBy) put(o.field, o.dir);
  } else if (!grain) {
    put(measures[0].name, listOrder(measures[0]));
  }
  if (grain) put('period', 'asc');
  for (const d of dimensions) put(d.name, 'asc');

  const sortColumns = new Map<string, string>();
  for (const d of dimensions) {
    if (d.sortBy !== undefined) sortColumns.set(d.name, freeName(look, `${d.name}_sort`));
  }

  return {
    look,
    query: q,
    measures,
    dimensions,
    grain,
    from: q.time?.from,
    to: q.time?.to ?? today,
    filters: (q.filters ?? []).map((f) => ({ dimension: look.dimensions.get(f.dimension) as DimensionDef, op: f.op, values: unique(f.values) })),
    order,
    limit: q.limit,
    sortColumns,
  };
}

// ------------------------------------------------------------------------------------------------ SQL layout

interface Select {
  /** Comment lines above the statement. */
  head?: string[];
  columns: string[];
  /** Complete lines: "from x f", "left join y on ...". */
  from: string[];
  where?: string[];
  groupBy?: string[];
  orderBy?: string[];
  limit?: number;
}

const LINE = 110;

function clause(keyword: string, items: string[]): string[] {
  const oneLine = `${keyword} ${items.join(', ')}`;
  if (oneLine.length <= LINE) return [oneLine];
  return [keyword, ...items.map((item, i) => `  ${item}${i < items.length - 1 ? ',' : ''}`)];
}

function layout(s: Select): string[] {
  const out: string[] = [...(s.head ?? []), 'select'];
  s.columns.forEach((column, i) => out.push(`  ${column}${i < s.columns.length - 1 ? ',' : ''}`));
  out.push(...s.from);
  (s.where ?? []).forEach((condition, i) => out.push(i === 0 ? `where ${condition}` : `  and ${condition}`));
  if (s.groupBy && s.groupBy.length > 0) out.push(...clause('group by', s.groupBy));
  if (s.orderBy && s.orderBy.length > 0) out.push(...clause('order by', s.orderBy));
  if (s.limit !== undefined) out.push(`limit ${s.limit}`);
  return out;
}

interface Cte {
  name: string;
  lines: string[];
}

function statement(ctes: Cte[], final: Select): string {
  const out: string[] = [...(final.head ?? [])];
  ctes.forEach((cte, i) => {
    out.push(`${i === 0 ? 'with ' : ''}${cte.name} as (`);
    for (const line of cte.lines) out.push(`  ${line}`);
    out.push(i < ctes.length - 1 ? '),' : ')');
  });
  out.push(...layout({ ...final, head: undefined }));
  return out.join('\n');
}

// ------------------------------------------------------------------------------------------------ one fact

/** A fact table as it is written in SQL: its name, its time column, and the alias of each table it joins. */
interface FactSql {
  fact: FactDef;
  table: string;
  time: string;
  aliases: Map<string, string>;
}

function factSql(fact: FactDef): FactSql {
  const what = `The fact "${fact.name}":`;
  // A joined table goes by its own name, unless two joins would then share a name or it would hide an alias used here.
  const bare = fact.joins.map((j) => String(j.table).split('.').pop() as string);
  const inUse = ['f', 'p', 'latest', 'series'];
  const aliases = new Map<string, string>();
  fact.joins.forEach((join, i) => {
    sqlTable(join.table, `${what} joined table`);
    const name = bare[i];
    const clash = inUse.includes(name.toLowerCase()) || bare.filter((b) => b.toLowerCase() === name.toLowerCase()).length > 1;
    if (!aliases.has(join.table)) aliases.set(join.table, clash ? `d${i + 1}` : name);
  });
  return {
    fact,
    table: sqlTable(fact.table, `${what} table`),
    time: `f.${sqlName(fact.time, `${what} time column`)}`,
    aliases,
  };
}

function dimensionSql(fs: FactSql, dimension: DimensionDef, column: string = dimension.column): string {
  const name = sqlName(column, `The dimension "${dimension.name}": column`);
  if (dimension.table === fs.fact.name) return `f.${name}`;
  return `${sqlName(fs.aliases.get(dimension.table) as string, 'Alias')}.${name}`;
}

/** The joins a query needs from this fact: the tables its dimensions and filters sit on. */
function joinLines(fs: FactSql, plan: Plan): string[] {
  const wanted = new Set<string>([...plan.dimensions, ...plan.filters.map((f) => f.dimension)].map((d) => d.table));
  const lines: string[] = [];
  const done = new Set<string>();
  for (const join of fs.fact.joins) {
    if (!wanted.has(join.table) || done.has(join.table)) continue;
    done.add(join.table);
    const alias = fs.aliases.get(join.table) as string;
    const table = sqlTable(join.table, `The fact "${fs.fact.name}": joined table`);
    const on = sqlFragment(join.on, `The fact "${fs.fact.name}": the join to ${join.table}`).replace(/\bd\./g, `${sqlName(alias, 'Alias')}.`);
    const named = alias === join.table.split('.').pop() ? table : `${table} ${alias}`;
    lines.push(`left join ${named} on ${on}`);
  }
  return lines;
}

function filterConditions(fs: FactSql, plan: Plan): string[] {
  return plan.filters.map((filter) => {
    const column = dimensionSql(fs, filter.dimension);
    // Values are text. A flag or a number is compared as the text DuckDB would print for it.
    const left = filter.dimension.kind === 'category' ? column : `cast(${column} as varchar)`;
    const list = filter.values.map((v) => quoteValue(v)).join(', ');
    // "not in" keeps rows with no value: leaving North out should not also drop the rows with no region.
    return filter.op === 'in' ? `${left} in (${list})` : `(${left} not in (${list}) or ${left} is null)`;
  });
}

function aggregateSql(measure: AggregateMeasure): string {
  const what = `The measure "${measure.name}":`;
  const expr = sqlFragment(measure.expr, `${what} expression`);
  const filter = measure.where !== undefined ? ` filter (where ${sqlFragment(measure.where, `${what} condition`)})` : '';
  switch (measure.type) {
    case 'sum':
      return `sum(${expr})${filter}`;
    case 'count':
      return `count(${expr})${filter}`;
    case 'count_distinct':
      return `count(distinct ${expr})${filter}`;
    case 'avg':
      return `avg(${expr})${filter}`;
    case 'min':
      return `min(${expr})${filter}`;
    case 'max':
      return `max(${expr})${filter}`;
    default:
      throw new Error(`${what} "${String((measure as { type: unknown }).type)}" is not a kind of measure.`);
  }
}

function periodSql(fs: FactSql, grain: Grain): string {
  return `cast(date_trunc('${grain}', ${fs.time}) as date)`;
}

/** The select list and group by entries for a query's dimensions, read from one fact. */
function dimensionColumns(fs: FactSql, plan: Plan): { select: string[]; group: string[] } {
  const select: string[] = [];
  const group: string[] = [];
  for (const d of plan.dimensions) {
    const column = dimensionSql(fs, d);
    select.push(`${column} as ${sqlName(d.name, 'Dimension')}`);
    group.push(column);
    const sort = plan.sortColumns.get(d.name);
    if (sort !== undefined) select.push(`min(${dimensionSql(fs, d, d.sortBy)}) as ${sort}`);
  }
  return { select, group };
}

// ------------------------------------------------------------------------------------------------ the main statement

type Mode = 'additive' | 'last' | 'cumulative';

interface Block {
  fs: FactSql;
  mode: Mode;
  name: string;
  measures: AggregateMeasure[];
}

function blockCtes(plan: Plan, block: Block): Cte[] {
  const { fs, mode } = block;
  const grain = plan.grain;
  const dims = dimensionColumns(fs, plan);
  const measures = block.measures.map((m) => `${aggregateSql(m)} as ${sqlName(m.name, 'Measure')}`);
  const joins = joinLines(fs, plan);
  const filters = filterConditions(fs, plan);
  const range = [...(plan.from ? [`${fs.time} >= ${dateLiteral(plan.from)}`] : []), `${fs.time} <= ${dateLiteral(plan.to)}`];

  if (mode === 'last') {
    // A balance. Only the rows of the latest snapshot day are added up: the latest in each period, or with no
    // grain the latest on or before the range's end, wherever the range starts. A balance asked for over a
    // week that holds no snapshot is still the balance as it stood at the end of that week, not nothing.
    // That day is the table's, not each group's.
    const lastDay = `${fs.fact.name}_last_day`;
    const period = grain ? periodSql(fs, grain) : undefined;
    return [
      {
        name: lastDay,
        lines: layout({
          columns: [...(period ? [`${period} as period`] : []), `max(${fs.time}) as last_day`],
          from: [`from ${fs.table} f`],
          where: grain ? range : range.slice(-1),
          groupBy: period ? [period] : [],
        }),
      },
      {
        name: block.name,
        lines: layout({
          columns: [...dims.select, ...(grain ? ['latest.period'] : []), ...measures],
          from: [`from ${fs.table} f`, `join ${lastDay} latest on ${fs.time} = latest.last_day`, ...joins],
          where: filters,
          groupBy: [...dims.group, ...(grain ? ['latest.period'] : [])],
        }),
      },
    ];
  }

  if (mode === 'cumulative' && grain) {
    // A running total. Each period takes every row up to its last day, however far back the row is.
    return [
      {
        name: block.name,
        lines: layout({
          columns: [...dims.select, 'p.period', ...measures],
          from: ['from periods p', `join ${fs.table} f on ${fs.time} <= p.period_end`, ...joins],
          where: filters,
          groupBy: [...dims.group, 'p.period'],
        }),
      },
    ];
  }

  const period = grain ? periodSql(fs, grain) : undefined;
  return [
    {
      name: block.name,
      lines: layout({
        columns: [...dims.select, ...(period ? [`${period} as period`] : []), ...measures],
        from: [`from ${fs.table} f`, ...joins],
        // With no grain a running total is everything up to the end of the range, so it has no lower bound.
        where: [...(mode === 'cumulative' ? [`${fs.time} <= ${dateLiteral(plan.to)}`] : range), ...filters],
        groupBy: [...dims.group, ...(period ? [period] : [])],
      }),
    },
  ];
}

/** One row per period, from the start of the range (or of the data) to the period the range ends in. */
function periodsCte(plan: Plan, facts: FactSql[], withEnd: boolean): Cte {
  const grain = plan.grain as Grain;
  const step = `interval '${STEP[grain]}'`;
  const last = dateLiteral(startOf(plan.to, grain));
  const columns = ['cast(series.start as date) as period'];
  if (withEnd) {
    // The last period may still be running, so it ends on the last day of the range.
    columns.push(
      grain === 'day'
        ? 'cast(series.start as date) as period_end'
        : `cast(least(series.start + ${step} - interval '1 day', ${dateLiteral(plan.to)}) as date) as period_end`,
    );
  }
  let from: string[];
  if (plan.from) {
    from = [`from generate_series(${dateLiteral(startOf(plan.from, grain))}, ${last}, ${step}) as series(start)`];
  } else if (facts.length === 1) {
    from = [
      'from generate_series(',
      `  (select date_trunc('${grain}', min(${facts[0].time})) from ${facts[0].table} f),`,
      `  ${last},`,
      `  ${step}`,
      ') as series(start)',
    ];
  } else {
    const firsts: string[] = [];
    facts.forEach((fs, i) => {
      if (i > 0) firsts.push('    union all');
      firsts.push(`    select min(${fs.time}) as first_day from ${fs.table} f`);
    });
    from = [
      'from generate_series(',
      '  (',
      `    select date_trunc('${grain}', min(first_day))`,
      '    from (',
      ...firsts.map((line) => `  ${line}`),
      '    ) as firsts',
      '  ),',
      `  ${last},`,
      `  ${step}`,
      ') as series(start)',
    ];
  }
  return { name: 'periods', lines: layout({ columns, from }) };
}

const PRECEDENCE = { '+': 1, '-': 1, '*': 2, '/': 2 } as const;

/** Arithmetic over measure columns as SQL. Every divisor is wrapped so nothing is ever divided by zero. */
function exprSql(e: Expr): { sql: string; level: number } {
  switch (e.kind) {
    case 'number':
      return { sql: e.text, level: 4 };
    case 'measure':
      return { sql: sqlName(e.name, 'Measure'), level: 4 };
    case 'negate': {
      const arg = exprSql(e.arg);
      return { sql: `-${arg.level < 3 ? `(${arg.sql})` : arg.sql}`, level: 3 };
    }
    default: {
      const level = PRECEDENCE[e.op];
      const left = exprSql(e.left);
      const right = exprSql(e.right);
      const l = left.level < level ? `(${left.sql})` : left.sql;
      if (e.op === '/') return { sql: `${l} / nullif(${right.sql}, 0)`, level };
      const tight = e.op === '-' || e.op === '*' ? right.level <= level : right.level < level;
      // a * (b * c) needs no brackets, but they are kept for a - (b - c) and a * (b / c).
      const r = tight && !(e.op === '*' && e.right.kind === 'binary' && e.right.op === '*') ? `(${right.sql})` : right.sql;
      return { sql: `${l} ${e.op} ${r}`, level };
    }
  }
}

interface MainOptions {
  /** Leave the limit off, for when rows are still to be added and sorted in code. */
  limit: boolean;
  /** Also return each sortBy dimension's hidden sort column. */
  sortColumns: boolean;
  head?: string[];
}

/** The statement for every measure of the query that SQL can work out. Undefined when there is none. */
function mainSql(plan: Plan, options: MainOptions): string | undefined {
  const look = plan.look;
  const wanted = plan.measures.filter((m) => m.type !== 'xirr');
  if (wanted.length === 0) return undefined;
  const grain = plan.grain;

  // One block per fact and time mode, in the order the measures first need them.
  const blocks: Block[] = [];
  const facts = new Map<string, FactSql>();
  for (const measure of wanted) {
    for (const base of basesOf(look, measure)) {
      const fact = factOf(look, base);
      sqlName(fact.name, 'Fact');
      if (!facts.has(fact.name)) facts.set(fact.name, factSql(fact));
      const mode: Mode = base.time ?? 'additive';
      if (mode !== 'additive' && mode !== 'last' && mode !== 'cumulative') {
        throw new Error(`The measure "${base.name}": "${String(mode)}" is not a way to treat time. Use additive, last or cumulative.`);
      }
      const suffix = mode === 'additive' ? 'totals' : mode === 'last' ? 'balance' : 'to_date';
      const name = `${fact.name}_${suffix}`;
      let block = blocks.find((b) => b.name === name);
      if (!block) {
        block = { fs: facts.get(fact.name) as FactSql, mode, name, measures: [] };
        blocks.push(block);
      }
      if (!block.measures.includes(base)) block.measures.push(base);
    }
  }

  const ctes: Cte[] = [];
  const running = blocks.some((b) => b.mode === 'cumulative');
  // With a grain and no dimensions the periods drive the result, so empty periods still get a row.
  const everyPeriod = grain !== undefined && plan.dimensions.length === 0;
  if (grain && (running || everyPeriod)) ctes.push(periodsCte(plan, [...facts.values()], running));
  for (const block of blocks) ctes.push(...blockCtes(plan, block));

  const dimensionNames = plan.dimensions.map((d) => sqlName(d.name, 'Dimension'));
  const sortNames = plan.dimensions.flatMap((d) => (plan.sortColumns.has(d.name) ? [plan.sortColumns.get(d.name) as string] : []));
  const head: string[] = [...(options.head ?? [])];
  const from: string[] = [];
  let prefix = '';
  let periodRef = 'period';

  if (everyPeriod) {
    prefix = 'p.';
    periodRef = 'p.period';
    from.push('from periods p');
    blocks.forEach((block, i) => {
      const alias = blocks.length === 1 ? 't' : `t${i + 1}`;
      from.push(`left join ${block.name} ${alias} on ${alias}.period = p.period`);
    });
  } else if (blocks.length === 1) {
    from.push(`from ${blocks[0].name}`);
  } else if (plan.dimensions.length === 0) {
    // No dimensions and no grain: each block is a single row.
    from.push(`from ${blocks[0].name}`);
    for (const block of blocks.slice(1)) from.push(`cross join ${block.name}`);
  } else {
    // Several facts split the same way: every group any of them has, then each fact's figures beside it.
    prefix = 'g.';
    periodRef = 'g.period';
    const keys = [...dimensionNames, ...(grain ? ['period'] : [])];
    const lines: string[] = [];
    if (sortNames.length === 0) {
      blocks.forEach((block, i) => {
        if (i > 0) lines.push('union');
        lines.push(`select ${keys.join(', ')} from ${block.name}`);
      });
    } else {
      const inner: string[] = [];
      blocks.forEach((block, i) => {
        if (i > 0) inner.push('union all');
        inner.push(`select ${[...keys, ...sortNames].join(', ')} from ${block.name}`);
      });
      lines.push(
        ...layout({
          columns: [...keys, ...sortNames.map((s) => `min(${s}) as ${s}`)],
          from: ['from (', ...inner.map((line) => `  ${line}`), ') as found'],
          groupBy: keys,
        }),
      );
    }
    ctes.push({ name: 'groups', lines });
    from.push('from groups g');
    blocks.forEach((block, i) => {
      const alias = `t${i + 1}`;
      const on = [...dimensionNames.map((d) => `${alias}.${d} is not distinct from g.${d}`), ...(grain ? [`${alias}.period = g.period`] : [])];
      const oneLine = `left join ${block.name} ${alias} on ${on.join(' and ')}`;
      if (oneLine.length <= LINE) from.push(oneLine);
      else from.push(`left join ${block.name} ${alias}`, ...on.map((c, j) => `  ${j === 0 ? 'on' : 'and'} ${c}`));
    });
  }
  if (grain && !everyPeriod) {
    head.push(
      blocks.every((b) => b.mode === 'cumulative')
        ? '-- A group has a row for every period from its first row on.'
        : running
          ? '-- A group has a row for the periods where it has data, and for every period after its first row in a running total.'
          : '-- A group has a row only for the periods where it has data.',
    );
  }

  const columns: string[] = [];
  for (const d of plan.dimensions) {
    columns.push(`${prefix}${sqlName(d.name, 'Dimension')}`);
    if (options.sortColumns && plan.sortColumns.has(d.name)) columns.push(`${prefix}${plan.sortColumns.get(d.name) as string}`);
  }
  if (grain) columns.push(periodRef);
  for (const measure of wanted) {
    const name = sqlName(measure.name, 'Measure');
    const e = expand(look, measure);
    columns.push(e.kind === 'measure' ? name : `${exprSql(e).sql} as ${name}`);
  }

  const orderBy: string[] = [];
  if (plan.dimensions.length > 0 || grain) {
    for (const o of plan.order) {
      const dir = o.dir === 'desc' ? ' desc' : '';
      if (o.field === 'period') {
        orderBy.push(`${periodRef}${dir}`);
        continue;
      }
      const dimension = plan.dimensions.find((d) => d.name === o.field);
      if (dimension) {
        const sort = plan.sortColumns.get(dimension.name);
        if (sort !== undefined) orderBy.push(`${prefix}${sort}${dir}`);
        orderBy.push(`${prefix}${sqlName(dimension.name, 'Dimension')}${dir}`);
        continue;
      }
      // A rate of return is not in this statement; the rows are put in order once it has been worked out.
      if ((look.measures.get(o.field) as MeasureDef).type === 'xirr') continue;
      orderBy.push(`${sqlName(o.field, 'Measure')}${dir}`);
    }
  }

  return statement(ctes, { head, columns, from, orderBy, limit: options.limit ? plan.limit : undefined });
}

// ------------------------------------------------------------------------------------------------ rates of return

interface RateSql {
  measure: XirrMeasure;
  flows: string;
  dayColumn: string;
  amountColumn: string;
  terminal?: { measure: MeasureDef; sql: string };
}

function rateSql(plan: Plan, measure: XirrMeasure): RateSql {
  const look = plan.look;
  const what = `The measure "${measure.name}":`;
  const fs = factSql(factOf(look, measure));
  const dims = dimensionColumns(fs, plan);
  const day = `f.${sqlName(measure.date, `${what} date column`)}`;
  const dayColumn = freeName(look, 'flow_day');
  const amountColumn = freeName(look, 'flow_amount');
  const flows = layout({
    head: [
      `-- The dated cash flows behind ${measure.label}. SQL has no solver, so the rate is worked out from these rows in code.`,
    ],
    columns: [...dims.select, `${day} as ${dayColumn}`, `sum(${sqlFragment(measure.amount, `${what} amount`)}) as ${amountColumn}`],
    from: [`from ${fs.table} f`, ...joinLines(fs, plan)],
    where: [
      ...(plan.from ? [`${day} >= ${dateLiteral(plan.from)}`] : []),
      `${day} <= ${dateLiteral(plan.to)}`,
      ...(measure.where !== undefined ? [`(${sqlFragment(measure.where, `${what} condition`)})`] : []),
      ...filterConditions(fs, plan),
    ],
    groupBy: [...dims.group, day],
    orderBy: [...dims.group, day],
  }).join('\n');

  const terminal = terminalOf(look, measure);
  if (!terminal) return { measure, flows, dayColumn, amountColumn };
  const sql = mainSql(
    { ...plan, measures: [terminal], grain: undefined, order: plan.dimensions.map((d) => ({ field: d.name, dir: 'asc' as const })), limit: undefined },
    {
      limit: false,
      sortColumns: false,
      head: [`-- ${terminal.label} on ${plan.to}: what is still held, counted as a last payment in for ${measure.label}.`],
    },
  ) as string;
  return { measure, flows, dayColumn, amountColumn, terminal: { measure: terminal, sql } };
}

/**
 * The yearly rate that makes dated cash flows net to nothing: money out negative, money back positive, days
 * counted actual/365 from the first flow. Newton's method from 10%, then bisection if that does not settle.
 * Null when there is no answer: fewer than two flows, all on one day, or nothing of the opposite sign.
 * Flows that change sign more than once can have more than one rate; this returns the one it reaches first.
 */
export function xirr(flows: { day: string; amount: number }[]): number | null {
  const live = flows.filter((f) => f.amount !== 0).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  if (live.length < 2) return null;
  if (!live.some((f) => f.amount < 0) || !live.some((f) => f.amount > 0)) return null;
  const first = live[0].day;
  const points = live.map((f) => ({ years: diffDays(first, f.day) / 365, amount: f.amount }));
  if (points[points.length - 1].years === 0) return null;

  const value = (rate: number): number => {
    let total = 0;
    for (const p of points) total += p.amount / Math.pow(1 + rate, p.years);
    return total;
  };
  const slope = (rate: number): number => {
    let total = 0;
    for (const p of points) total -= (p.years * p.amount) / Math.pow(1 + rate, p.years + 1);
    return total;
  };
  const size = points.reduce((sum, p) => sum + Math.abs(p.amount), 0);
  const settle = (rate: number): number => Math.round(rate * 1e10) / 1e10;

  let rate = 0.1;
  for (let i = 0; i < 60; i++) {
    const v = value(rate);
    const s = slope(rate);
    if (!Number.isFinite(v) || !Number.isFinite(s) || s === 0) break;
    const next = rate - v / s;
    if (!Number.isFinite(next) || next <= -1) break;
    const moved = Math.abs(next - rate);
    rate = next;
    if (moved <= 1e-13 * Math.max(1, Math.abs(rate))) {
      if (Math.abs(value(rate)) <= 1e-7 * size) return settle(rate);
      break;
    }
  }

  // Newton left the range or went round in circles: look for a change of sign and close in on it.
  const marks = [-0.999999, -0.99, -0.9, -0.5, 0, 0.1, 0.5, 1, 2, 5, 10, 100, 1000, 1e6];
  for (let i = 0; i + 1 < marks.length; i++) {
    let low = marks[i];
    let high = marks[i + 1];
    let atLow = value(low);
    const atHigh = value(high);
    if (!Number.isFinite(atLow) || !Number.isFinite(atHigh)) continue;
    if (atLow === 0) return settle(low);
    if (atHigh === 0) return settle(high);
    if (atLow > 0 === atHigh > 0) continue;
    for (let step = 0; step < 200 && high - low > 1e-13; step++) {
      const mid = (low + high) / 2;
      const atMid = value(mid);
      if (atMid === 0) return settle(mid);
      if (atMid > 0 === atLow > 0) {
        low = mid;
        atLow = atMid;
      } else {
        high = mid;
      }
    }
    return settle((low + high) / 2);
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ compile and run

interface Compiled {
  main?: string;
  rates: RateSql[];
}

function compilePlan(plan: Plan): Compiled {
  const rates = plan.measures.filter((m): m is XirrMeasure => m.type === 'xirr').map((m) => rateSql(plan, m));
  // With a rate of return in the query the rows are joined, ordered and cut to the limit in code.
  const head =
    rates.length === 0
      ? undefined
      : [
          `-- The measures SQL can work out. The rows are put in order${plan.limit !== undefined ? ` and cut to ${plan.limit}` : ''} in code, once the rate of return is known.`,
        ];
  const main = mainSql(plan, { limit: rates.length === 0, sortColumns: rates.length > 0, head });
  return { main, rates };
}

/**
 * The SQL a query compiles to. Normally one statement. A rate of return adds a statement for its dated
 * cash flows, and one more for what is still held when the measure names that.
 */
export function compileQuery(model: SemanticModel, q: MetricQuery, today: string): string[] {
  const compiled = compilePlan(makePlan(model, q, today));
  const sql: string[] = [];
  if (compiled.main !== undefined) sql.push(compiled.main);
  for (const rate of compiled.rates) {
    sql.push(rate.flows);
    if (rate.terminal) sql.push(rate.terminal.sql);
  }
  return sql;
}

/** How DuckDB orders two values going up: numbers by size, text by code point. Nulls are handled by the caller. */
function compareValues(a: Value, b: Value): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function resultColumns(plan: Plan): ResultColumn[] {
  const columns: ResultColumn[] = plan.dimensions.map((d) => ({ name: d.name, label: d.label, role: 'dimension' }));
  if (plan.grain) columns.push({ name: 'period', label: GRAIN_LABEL[plan.grain], role: 'time' });
  for (const m of plan.measures) columns.push({ name: m.name, label: m.label, role: 'measure', format: m.format });
  return columns;
}

/** Checks a query, runs it, and returns the rows with columns in the order dimensions, period, measures. */
export async function runQuery(engine: Engine, model: SemanticModel, q: MetricQuery, today: string): Promise<MetricResult> {
  const plan = makePlan(model, q, today);
  const compiled = compilePlan(plan);
  const columns = resultColumns(plan);
  const sql: string[] = [];
  const shape = (row: Row): Row => {
    const out: Row = {};
    for (const column of columns) out[column.name] = row[column.name] ?? null;
    return out;
  };

  if (compiled.rates.length === 0) {
    const main = compiled.main as string;
    sql.push(main);
    const result = await engine.query(main);
    return { query: q, sql, columns, rows: result.rows.map(shape) };
  }

  // Rates of return: gather every group from the main statement and from the cash flows, then solve.
  interface Group {
    row: Row;
    sort: Row;
  }
  const groups = new Map<string, Group>();
  const keyOf = (row: Row): string => JSON.stringify(plan.dimensions.map((d) => row[d.name] ?? null));
  const groupFor = (row: Row): Group => {
    const key = keyOf(row);
    let group = groups.get(key);
    if (!group) {
      group = { row: {}, sort: {} };
      for (const d of plan.dimensions) group.row[d.name] = row[d.name] ?? null;
      groups.set(key, group);
    }
    for (const [dimension, column] of plan.sortColumns) {
      if (group.sort[dimension] === undefined || group.sort[dimension] === null) group.sort[dimension] = row[column] ?? null;
    }
    return group;
  };
  // With no dimensions there is always exactly one row.
  if (plan.dimensions.length === 0) groupFor({});

  if (compiled.main !== undefined) {
    sql.push(compiled.main);
    const result = await engine.query(compiled.main);
    for (const row of result.rows) {
      const group = groupFor(row);
      for (const m of plan.measures) if (m.type !== 'xirr') group.row[m.name] = row[m.name] ?? null;
    }
  }

  const solved: { name: string; flows: Map<string, { day: string; amount: number }[]> }[] = [];
  for (const rate of compiled.rates) {
    sql.push(rate.flows);
    const flows = new Map<string, { day: string; amount: number }[]>();
    for (const row of (await engine.query(rate.flows)).rows) {
      groupFor(row);
      const amount = row[rate.amountColumn];
      if (typeof amount !== 'number') continue;
      const key = keyOf(row);
      if (!flows.has(key)) flows.set(key, []);
      (flows.get(key) as { day: string; amount: number }[]).push({ day: String(row[rate.dayColumn]), amount });
    }
    if (rate.terminal) {
      sql.push(rate.terminal.sql);
      for (const row of (await engine.query(rate.terminal.sql)).rows) {
        const held = row[rate.terminal.measure.name];
        const key = keyOf(row);
        // What is still held only counts for a group that has cash flows to set it against.
        if (typeof held !== 'number' || !flows.has(key)) continue;
        (flows.get(key) as { day: string; amount: number }[]).push({ day: plan.to, amount: held });
      }
    }
    solved.push({ name: rate.measure.name, flows });
  }
  for (const [key, group] of groups) {
    for (const s of solved) group.row[s.name] = xirr(s.flows.get(key) ?? []);
  }

  const ordered = [...groups.values()].sort((a, b) => {
    for (const o of plan.order) {
      const fields: [Value, Value][] = [];
      if (plan.sortColumns.has(o.field)) fields.push([a.sort[o.field] ?? null, b.sort[o.field] ?? null]);
      fields.push([a.row[o.field] ?? null, b.row[o.field] ?? null]);
      for (const [x, y] of fields) {
        // Nulls go last whichever way the column is ordered, as they do in DuckDB.
        if (x === null && y === null) continue;
        if (x === null) return 1;
        if (y === null) return -1;
        const c = compareValues(x, y);
        if (c !== 0) return o.dir === 'desc' ? -c : c;
      }
    }
    return 0;
  });
  const kept = plan.limit !== undefined ? ordered.slice(0, plan.limit) : ordered;
  return { query: q, sql, columns, rows: kept.map((g) => shape(g.row)) };
}

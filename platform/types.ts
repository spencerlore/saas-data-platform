// The shapes every part of platform/ agrees on. Nothing in this file does any work.
//
// platform/ is the runtime a project is built on: it loads source files, builds the SQL models, answers
// questions through the semantic layer, lays out dashboards, runs the question box and the daily automation.
// Everything about one business (its knowledge, sources, models, measures) lives outside platform/, as files.
//
// Rules for all code in platform/:
//  - No Node APIs and no DOM, except engine-node.ts. The same files run in a browser.
//  - No clock and no randomness. The day is passed in. Anything random takes a seed.
//  - SQL must run on DuckDB with no extensions loaded: no JSON, Parquet or time zone functions, no
//    current_date, now() or random(). Plain DATE and TIMESTAMP only.
//  - Any SQL whose rows are shown or compared ends in an ORDER BY that fixes the order completely.

// ------------------------------------------------------------------------------------------------ engine

export type Value = string | number | boolean | null;
export type Row = Record<string, Value>;

export interface Column {
  name: string;
  /** DuckDB's own name for the type: VARCHAR, BIGINT, DECIMAL(18,2), DATE, TIMESTAMP, BOOLEAN, DOUBLE. */
  type: string;
}

export interface Result {
  columns: Column[];
  rows: Row[];
}

/**
 * The one door to DuckDB. Two adapters implement it: platform/engine-node.ts (the DuckDB Node binding) and the
 * website's worker client (DuckDB compiled to WebAssembly). For the same SQL both must return the same values:
 *  - whole numbers of any width as a JS number (throw if one is outside the safe integer range)
 *  - DECIMAL and DOUBLE as a JS number
 *  - DATE as 'YYYY-MM-DD', TIMESTAMP as 'YYYY-MM-DD HH:MM:SS'
 *  - BOOLEAN as a boolean, VARCHAR as a string, NULL as null
 *  - lists, structs and maps are not supported in a result: unnest or cast them in the SQL
 */
export interface Engine {
  /** Run one or more statements and return nothing. */
  exec(sql: string): Promise<void>;
  /** Run one statement and return its rows. */
  query(sql: string): Promise<Result>;
  /** Make a text file readable from SQL at this relative path, e.g. read_csv('landing/crm/deals/2026-01-05.csv'). */
  putFile(path: string, text: string): Promise<void>;
  dropFile(path: string): Promise<void>;
  close(): Promise<void>;
}

// ------------------------------------------------------------------------------------------------ the project

/** Every text file of a project, keyed by its path from the repo root with forward slashes. */
export type Files = Record<string, string>;

export type Scale = 'small' | 'full';

/** project.json */
export interface ProjectInfo {
  /** The repo and page name, e.g. vc-fund-data-platform. */
  name: string;
  title: string;
  company: {
    /** A made-up name. */
    name: string;
    /** In a few words, e.g. "early-stage venture fund". */
    kind: string;
    blurb: string;
  };
  currency: string;
  calendar: {
    /** First day of history the sources hold. */
    start: string;
    /** The day the demo opens on. Everything up to it arrives in the first load. */
    today: string;
    /** The last day the clock can be advanced to. */
    end: string;
  };
  seed: number;
}

// ------------------------------------------------------------------------------------------------ 1. knowledge

/** knowledge/people.json: the made-up people the engineer talked to. */
export interface Person {
  id: string;
  name: string;
  role: string;
  /** What this person needs from the data, in a sentence. */
  cares: string;
}

/** A Markdown file under knowledge/: the brief, interview notes, the source inventory, decisions. */
export interface KnowledgeDoc {
  /** The path without knowledge/ and without .md, e.g. interviews/cfo. */
  id: string;
  kind: 'brief' | 'interview' | 'sources' | 'decisions' | 'note';
  title: string;
  /** Front matter: plain "key: value" lines between --- markers at the top of the file. */
  meta: Record<string, string>;
  body: string;
  sections: { heading: string; text: string }[];
}

/** knowledge/glossary.json: what the business means by a word, and who said so. */
export interface GlossaryTerm {
  id: string;
  term: string;
  definition: string;
  aliases?: string[];
  /** Person id. */
  owner?: string;
  /** KnowledgeDoc id where the meaning was settled. */
  source?: string;
  /** The measure that implements it, if one does. */
  measure?: string;
}

/** knowledge/questions.json: the questions people asked for. Dashboards are laid out from these. */
export interface BusinessQuestion {
  id: string;
  question: string;
  /** Person id. */
  askedBy: string;
  /** KnowledgeDoc id of the interview it came from. */
  source?: string;
  measures: string[];
  dimensions?: string[];
  /** Asked for over time, at this grain. */
  grain?: Grain;
  /** 1 is most important. */
  priority: 1 | 2 | 3;
  /** 'open' means the data collected cannot answer it yet; note says why. */
  status: 'answered' | 'open';
  note?: string;
}

export interface Knowledge {
  people: Person[];
  docs: KnowledgeDoc[];
  glossary: GlossaryTerm[];
  questions: BusinessQuestion[];
}

export interface KnowledgeHit {
  /** 'doc:<id>#<section index>' or 'term:<id>'. */
  ref: string;
  title: string;
  snippet: string;
  score: number;
}

// ------------------------------------------------------------------------------------------------ 2. ingestion

/** One file as a source system delivers it. */
export interface LandingFile {
  /** landing/<source>/<table>/<name>.csv */
  path: string;
  source: string;
  table: string;
  /** The day it arrives. */
  day: string;
  /** CSV with a header row, comma separated, double quotes where needed, \n line ends. */
  text: string;
}

/** The made-up business behind the files. sources/generate.ts exports createSource. */
export interface SourceWorld {
  /** One file per table holding all history up to calendar.today: the first export. */
  initial(): LandingFile[];
  /** What arrives on one later day (calendar.today < day <= calendar.end). */
  filesFor(day: string): LandingFile[];
}

export type CreateSource = (options: { seed: number; scale: Scale; info: ProjectInfo }) => SourceWorld;

export type ColumnType = 'VARCHAR' | 'BIGINT' | 'DOUBLE' | 'DECIMAL(18,2)' | 'DATE' | 'TIMESTAMP' | 'BOOLEAN';

export interface ContractColumn {
  name: string;
  type: ColumnType;
  required?: boolean;
  /** Personal data. Shown as such in the catalogue. */
  pii?: boolean;
  description?: string;
  accepted?: string[];
}

/** sources/contracts/<source>.<table>.json: what a source table must look like to be loaded. */
export interface SourceContract {
  source: string;
  table: string;
  /** The system it stands for, e.g. "CRM export" or "fund administrator's quarterly file". */
  system: string;
  description: string;
  /** Person id. */
  owner?: string;
  cadence: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'on change';
  /**
   * append: every row is new. upsert: a row replaces the earlier row with the same key.
   * snapshot: each file is the whole table as of its day.
   */
  mode: 'append' | 'upsert' | 'snapshot';
  key: string[];
  columns: ContractColumn[];
  /** Raise a freshness alert when no file has arrived for this many days. */
  staleAfterDays?: number;
}

export type LoadStatus = 'loaded' | 'skipped' | 'quarantined';

/** One row of ops.load_log. */
export interface LoadRecord {
  file: string;
  source: string;
  table: string;
  day: string;
  status: LoadStatus;
  /** Why it was skipped or quarantined, or a note such as "new column ignored: region". */
  reason: string;
  rowsRead: number;
  rowsLoaded: number;
  rowsRejected: number;
  /** Hash of the file's text. The same file arriving twice is skipped. */
  hash: string;
}

/** Things that go wrong with a delivery. Applied to a day's files before they are loaded. */
export type Fault =
  | { kind: 'duplicate'; source: string; table: string }
  | { kind: 'missing'; source: string; table: string }
  | { kind: 'rename_column'; source: string; table: string; column: string; to: string }
  | { kind: 'drop_column'; source: string; table: string; column: string }
  | { kind: 'bad_values'; source: string; table: string; column: string; share: number };

// ------------------------------------------------------------------------------------------------ 3. modelling

export type Layer = 'staging' | 'core' | 'mart';

/**
 * models/<layer>/<name>.sql. The file is one SELECT under a header of comment lines:
 *   -- model: core.fact_cashflow
 *   -- description: One row per capital call or distribution line.
 *   -- grain: fund, investor, flow date, flow type
 *   -- depends: staging.stg_capital_calls, core.dim_fund
 * It is built as CREATE OR REPLACE TABLE <model> AS <select>. Raw tables are raw.<source>__<table>.
 */
export interface ModelDef {
  /** schema.table, where the schema is the layer. */
  name: string;
  layer: Layer;
  path: string;
  description: string;
  grain?: string;
  /** Other models and raw tables this one reads. */
  depends: string[];
  sql: string;
}

/** models/tests.json */
export type ModelTest =
  | { model: string; test: 'unique'; columns: string[] }
  | { model: string; test: 'not_null'; columns: string[] }
  | { model: string; test: 'relationship'; column: string; to: string; toColumn: string }
  | { model: string; test: 'accepted_values'; column: string; values: string[] }
  /** A query in models/tests/<name>.sql that should return no rows. */
  | { model: string; test: 'sql'; name: string; path: string };

export interface TestResult {
  model: string;
  name: string;
  passed: boolean;
  failures: number;
  /** A few of the failing rows. */
  sample: Row[];
  sql: string;
}

// ------------------------------------------------------------------------------------------------ 4. semantic layer

export type Grain = 'day' | 'week' | 'month' | 'quarter' | 'year';
export type Format = 'currency' | 'number' | 'integer' | 'percent' | 'multiple' | 'days';

/** A fact table and the dimension tables it reaches. */
export interface FactDef {
  name: string;
  /** schema.table */
  table: string;
  label: string;
  grain: string;
  /** The DATE column measures on this fact are placed in time by. */
  time: string;
  joins: {
    /** schema.table of the dimension. */
    table: string;
    /** SQL condition between f (the fact) and d (the dimension), e.g. "f.fund_key = d.fund_key". */
    on: string;
  }[];
  description?: string;
}

export interface DimensionDef {
  name: string;
  label: string;
  /**
   * 'category' is a way a person would split or explain a figure: a region, a customer, a stage.
   * 'flag' is a housekeeping label on the rows (whether a figure came in on time, whether a row was
   * estimated). It can be asked for by name, but it is not offered as a split or a filter, its values are
   * not read out of a question, and it is never given as the reason a figure changed.
   * 'number' is a number to group by.
   */
  kind: 'category' | 'flag' | 'number';
  /** A dimension table (schema.table), or a fact's name when the column sits on the fact itself. */
  table: string;
  column: string;
  description?: string;
  synonyms?: string[];
  /** A column on the same table to order values by, when alphabetical is wrong (stages, months). */
  sortBy?: string;
}

interface MeasureBase {
  name: string;
  label: string;
  format: Format;
  description: string;
  synonyms?: string[];
  /** GlossaryTerm id. */
  glossary?: string;
  /** Which direction is good news. Used to colour a change. */
  good?: 'up' | 'down';
  /** Which end comes first when rows are listed by this measure and nobody asked for an order. Largest first unless set. */
  sort?: 'asc' | 'desc';
}

/**
 * An aggregate over one fact.
 *  - over time 'additive' (default): sums across any period.
 *  - 'last': a balance from a periodic snapshot fact. Within each time bucket only the rows of the latest
 *    snapshot date are aggregated; with no time grain, the latest date on or before the query's end.
 *  - 'cumulative': everything from the start of history up to the end of each bucket.
 */
export interface AggregateMeasure extends MeasureBase {
  type: 'sum' | 'count' | 'count_distinct' | 'avg' | 'min' | 'max';
  fact: string;
  /** SQL over the fact's columns, written with the alias f. For count, use "*". */
  expr: string;
  /** SQL condition with the alias f that rows must meet. */
  where?: string;
  time?: 'additive' | 'last' | 'cumulative';
}

export interface RatioMeasure extends MeasureBase {
  type: 'ratio';
  numerator: string;
  denominator: string;
}

/** Arithmetic over other measures, each written {name}, e.g. "({distributions} + {nav}) / {paid_in}". */
export interface DerivedMeasure extends MeasureBase {
  type: 'derived';
  expr: string;
}

/**
 * An annualised internal rate of return over dated cash flows. Worked out in code from the flows a query
 * returns, because SQL has no solver. Not available with a time grain.
 */
export interface XirrMeasure extends MeasureBase {
  type: 'xirr';
  fact: string;
  /** Signed amount with the alias f: money out negative, money back positive. */
  amount: string;
  /** DATE column on the fact. */
  date: string;
  where?: string;
  /** A measure whose value at the query's end date is added as a final inflow (what is still held). */
  terminal?: string;
}

export type MeasureDef = AggregateMeasure | RatioMeasure | DerivedMeasure | XirrMeasure;

/** semantic/model.json */
export interface SemanticModel {
  facts: FactDef[];
  dimensions: DimensionDef[];
  measures: MeasureDef[];
}

export interface QueryFilter {
  dimension: string;
  op: 'in' | 'not in';
  values: string[];
}

/** A question put to the semantic layer. Nothing reaches the warehouse except through one of these. */
export interface MetricQuery {
  measures: string[];
  dimensions?: string[];
  time?: {
    grain?: Grain;
    /** Inclusive, 'YYYY-MM-DD'. */
    from?: string;
    to?: string;
  };
  filters?: QueryFilter[];
  orderBy?: { field: string; dir: 'asc' | 'desc' }[];
  limit?: number;
}

export interface ResultColumn {
  /** Column name in the rows: a dimension name, 'period' for the time bucket, or a measure name. */
  name: string;
  label: string;
  role: 'dimension' | 'time' | 'measure';
  format?: Format;
}

export interface MetricResult {
  query: MetricQuery;
  /** Every statement that ran, in order. Usually one. */
  sql: string[];
  columns: ResultColumn[];
  rows: Row[];
}

/** A query the model cannot answer, with a reason a person can read. */
export interface QueryProblem {
  code: 'unknown_measure' | 'unknown_dimension' | 'unreachable_dimension' | 'unsupported_grain' | 'bad_filter' | 'bad_order';
  message: string;
}

// ------------------------------------------------------------------------------------------------ dashboards

export type ChartKind = 'kpi' | 'line' | 'area' | 'bar' | 'stacked' | 'table' | 'heatmap';

/** One chart or number on a dashboard. Laid out by rule from the model, the questions and the data. */
export interface Tile {
  id: string;
  kind: ChartKind;
  title: string;
  query: MetricQuery;
  /** For a kpi: also fetch the measure over time for a sparkline, and the period before for the change. */
  compare?: 'previous_period' | 'previous_year';
  /** Grid columns out of 12. */
  width: 3 | 4 | 6 | 8 | 12;
  /** The rule that put this tile here, in a sentence. Shown to the visitor. */
  why: string;
  /** BusinessQuestion id this tile answers. */
  question?: string;
}

export interface Dashboard {
  id: string;
  title: string;
  /** Person id this was laid out for, or undefined for the overview. */
  audience?: string;
  /** Dimensions offered as filters across the whole dashboard. */
  filters: string[];
  tiles: Tile[];
}

export interface TileData {
  tile: Tile;
  result: MetricResult;
  /** For a kpi: the value in the comparison period, and the series behind the sparkline. */
  previous?: number | null;
  series?: { period: string; value: number | null }[];
}

/** What the layout rules know about the data: counts taken from the warehouse, not guessed. */
export interface Profile {
  dimensions: Record<string, { distinct: number; values: string[] }>;
  time: Record<string, { min: string; max: string }>;
}

// ------------------------------------------------------------------------------------------------ 5. the question box

/** One thing the question box did. Every step is a real call; nothing is replayed. */
export interface AgentStep {
  tool:
    | 'search_knowledge'
    | 'search_model'
    | 'match_values'
    | 'build_query'
    | 'run_query'
    | 'compare_periods'
    | 'find_drivers'
    | 'describe_measure'
    | 'trace_lineage';
  /** What it was called with, small enough to show. */
  input: Record<string, unknown>;
  /** What came back, in a line. */
  summary: string;
  sql?: string[];
  rows?: number;
  ms: number;
}

export type AnswerKind =
  /** A number, a table or a chart from the semantic layer. */
  | 'result'
  /** What moved a measure between two periods, by dimension. */
  | 'drivers'
  /** What a term means and where the meaning came from. */
  | 'definition'
  /** How a measure is built, back to the source files. */
  | 'lineage'
  /** The question could mean two things; it asks which. */
  | 'clarify'
  /** Nothing in the model or the knowledge answers it; it says so and offers what it can answer. */
  | 'decline';

export interface AgentAnswer {
  kind: AnswerKind;
  /** Sentences built from templates. Every figure in them is taken from result rows. */
  text: string;
  query?: MetricQuery;
  result?: MetricResult;
  /** How to draw the result, when there is one. */
  tile?: Tile;
  /** For 'clarify': the readings to choose between, each a question that can be asked as is. */
  choices?: string[];
  /** Knowledge the answer rests on. */
  sources: KnowledgeHit[];
  /** Questions that follow on from this one. */
  followUps: string[];
}

export interface AgentTurn {
  question: string;
  steps: AgentStep[];
  answer: AgentAnswer;
}

/** What a question was understood to mean, before anything runs. A language model would produce this too. */
export interface Intent {
  kind: AnswerKind;
  measures: string[];
  dimensions: string[];
  filters: QueryFilter[];
  time?: MetricQuery['time'];
  /** For 'drivers': the earlier period to compare with. */
  against?: { from: string; to: string };
  limit?: number;
  order?: 'top' | 'bottom';
  /** For 'definition' and 'lineage': the measure or glossary term asked about. */
  subject?: string;
  /** For 'clarify': the candidate readings. */
  candidates?: string[];
  /** Words in the question that matched nothing. */
  unmatched: string[];
}

/**
 * Turns a question into an Intent. The one in this repo is a keyword matcher over the model's names and
 * synonyms, the glossary and the values in the data. A language model could sit behind the same interface.
 */
export interface Planner {
  plan(question: string, context: PlannerContext): Intent;
}

export interface PlannerContext {
  model: SemanticModel;
  knowledge: Knowledge;
  profile: Profile;
  /** The platform's current day. "Last quarter" is worked out from this. */
  today: string;
  /** The intent of the turn before, so "and by sector?" can build on it. */
  previous?: Intent;
}

/** agent/eval.json: questions with the query they should lead to, and SQL written by hand to check the answer. */
export interface EvalCase {
  id: string;
  question: string;
  expect: AnswerKind;
  /** The query the question should become, for 'result'. */
  query?: MetricQuery;
  /** Hand-written SQL whose result the answer must equal. */
  trustedSql?: string;
}

// ------------------------------------------------------------------------------------------------ 5. automation

/** automation/alerts.json */
export type AlertRule =
  | {
      id: string;
      kind: 'change';
      title: string;
      measure: string;
      /** Compare the latest whole period with the one before. */
      grain: Grain;
      /** Fire when the change is beyond this, e.g. -0.1 for a fall of more than 10%. */
      threshold: number;
      /**
       * Also say what is behind the move along these dimensions. For a measure whose parts add up, the value
       * that accounts for most of it, at the finest of these dimensions that has one. For any other measure,
       * each dimension's values that moved most. A dimension the measure cannot be split by is left out.
       */
      by?: string[];
      notify: string;
    }
  | { id: string; kind: 'threshold'; title: string; measure: string; op: '<' | '>'; value: number; grain?: Grain; notify: string }
  | { id: string; kind: 'freshness'; title: string; notify: string }
  | { id: string; kind: 'tests'; title: string; notify: string }
  | { id: string; kind: 'loads'; title: string; notify: string };

export interface Alert {
  rule: string;
  day: string;
  severity: 'info' | 'warning' | 'problem';
  title: string;
  /** Built from a template; every figure comes from a query. */
  text: string;
  /** Person id. */
  notify: string;
  /** What it rests on, so it can be opened. */
  query?: MetricQuery;
  detail?: Row[];
}

/** automation/digest.json: the note each person gets, and when. */
export interface DigestRule {
  id: string;
  /** Person id. */
  to: string;
  title: string;
  every: 'week' | 'month';
  measures: string[];
  /** Name the biggest mover of the first measure along these dimensions. One the measure cannot be split by is left out. */
  by?: string[];
}

export interface Digest {
  rule: string;
  day: string;
  to: string;
  title: string;
  /** Short paragraphs. Every figure comes from a query. */
  lines: string[];
  queries: MetricQuery[];
}

export interface RunStep {
  step: string;
  kind: 'load' | 'model' | 'test' | 'alert' | 'digest';
  status: 'ok' | 'warning' | 'failed' | 'skipped';
  rows?: number;
  ms: number;
  detail: string;
}

/** One run of the daily job: load what arrived, rebuild the models, test them, raise alerts, send digests. */
export interface RunReport {
  day: string;
  steps: RunStep[];
  loads: LoadRecord[];
  tests: TestResult[];
  alerts: Alert[];
  digests: Digest[];
}

// ------------------------------------------------------------------------------------------------ catalogue and lineage

export interface CatalogTable {
  /** schema.table */
  name: string;
  layer: 'raw' | Layer | 'ops';
  description: string;
  rows: number;
  columns: { name: string; type: string; description?: string; pii?: boolean }[];
}

/** A node in the path from a number back to where it came from. */
export interface LineageNode {
  id: string;
  kind: 'question' | 'person' | 'doc' | 'term' | 'measure' | 'model' | 'raw' | 'source';
  label: string;
  detail?: string;
}

export interface Lineage {
  nodes: LineageNode[];
  /** From what is read to what is built from it. */
  edges: { from: string; to: string }[];
}

// ------------------------------------------------------------------------------------------------ the whole thing

/** Everything read from a project's files. */
export interface Project {
  info: ProjectInfo;
  knowledge: Knowledge;
  contracts: SourceContract[];
  models: ModelDef[];
  tests: ModelTest[];
  /** SQL text of each 'sql' test, by path. */
  testSql: Record<string, string>;
  semantic: SemanticModel;
  alerts: AlertRule[];
  digests: DigestRule[];
  evals: EvalCase[];
}

export interface Progress {
  phase: 'sources' | 'ingest' | 'models' | 'tests' | 'semantic' | 'dashboards';
  /** A line a person can read, e.g. "Loaded crm.deals: 1,204 rows". */
  message: string;
  done: number;
  total: number;
}

/**
 * A running project: one warehouse, one clock. Made by createPlatform in platform/platform.ts.
 * This is all the website talks to.
 */
export interface Platform {
  readonly project: Project;
  /** The current day. */
  readonly today: string;
  /** Load the first export, build and test the models, profile the data. */
  start(onProgress?: (p: Progress) => void): Promise<RunReport>;
  /** Move the clock on one day and run the daily job. Faults are applied to that day's files. */
  advance(faults?: Fault[]): Promise<RunReport>;
  /** Every run so far, oldest first. */
  runs(): RunReport[];

  query(q: MetricQuery): Promise<MetricResult>;
  /** Check a query without running it. */
  check(q: MetricQuery): QueryProblem[];
  /** The SQL a query compiles to. */
  compile(q: MetricQuery): string[];
  /** Any read-only SELECT, for the table browser. */
  sql(select: string): Promise<Result>;

  profile(): Profile;
  dashboards(): Dashboard[];
  tile(tile: Tile, filters?: QueryFilter[]): Promise<TileData>;

  ask(question: string): Promise<AgentTurn>;
  /** Questions worth offering, built from the model and the questions people asked. */
  suggestions(): string[];

  catalog(): Promise<CatalogTable[]>;
  /** The path behind a measure: who asked, what it means, the models and the source files. */
  lineage(measure: string): Lineage;
  searchKnowledge(text: string, limit?: number): KnowledgeHit[];
}

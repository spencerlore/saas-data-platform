// The command line for a project: load it, run days, and look at what came out.
//
//   node src/cli.ts <command> [options]      from a project's root, or with --project <dir>
//
// Every command that needs data starts a fresh warehouse in memory, loads the first export and then runs
// --days more days. Output is plain text. The exit code is 1 when a model fails to build, a test fails, an
// eval fails or the project's files do not validate, and 2 when the command line itself is wrong.

import { closeSync, existsSync, openSync, readSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { runEvals } from '../platform/agent.ts';
import type { AgentContext } from '../platform/agent.ts';
import { openNodeEngine } from '../platform/engine-node.ts';
import { formatPeriod, formatValue } from '../platform/format.ts';
import { knowledgeIndex } from '../platform/knowledge.ts';
import { lineageOf } from '../platform/lineage.ts';
import { keywordPlanner } from '../platform/planner.ts';
import { createPlatform } from '../platform/platform.ts';
import { ProjectError, loadProject } from '../platform/project.ts';
import { checkQuery } from '../platform/semantic.ts';
import { isDay } from '../platform/text.ts';
import type {
  AgentTurn,
  CreateSource,
  Engine,
  Fault,
  Grain,
  Lineage,
  MetricQuery,
  MetricResult,
  Platform,
  Project,
  QueryFilter,
  RunReport,
  Scale,
  TileData,
} from '../platform/types.ts';
import { readProjectFiles } from './files.ts';

const USAGE = `Usage: node src/cli.ts <command> [options]

Run it from a project's root, or point at one with --project <dir>.

Commands
  run                     load the first export and run --days more days; prints each run's steps,
                          loads, tests, alerts and digests
  query                   ask the semantic layer for measures
                            --measures revenue,margin_pct   (required)
                            --by region,segment             split by dimensions
                            --grain day|week|month|quarter|year
                            --from YYYY-MM-DD  --to YYYY-MM-DD
                            --where region=North,South      keep these values (!= leaves them out)
                            --limit N
                            --sql                           also print the SQL it compiles to
  ask "<question>" ...    put a question to the question box; several are asked in turn, so a
                          follow-up builds on the one before
                            --trace                         every step it took, with its SQL
  dashboards              each dashboard's tiles as text, with why each tile is there
                            --for <person id>               only that person's dashboard
  catalog                 every table in the warehouse
  lineage <measure>       the path behind a measure, back to the source files and the people who asked
  knowledge "<text>"      search the glossary and the notes
  test                    run the model tests
  eval                    run the question box against agent/eval.json
  check                   read and validate the project's files, and nothing else

Options for any command
  --project <dir>         the project's root (default: the current directory)
  --scale small|full      how much data the source makes (default: small)
  --days N                days to run after the first load (default: 0)
  --fault <what>          something going wrong with a delivery; may be given more than once
                            duplicate:shop.orders
                            missing:shop.orders
                            rename_column:shop.orders:quantity:qty
                            drop_column:shop.orders:quantity
                            bad_values:shop.orders:quantity:0.1
                          It happens on the last day run. Add @3 for the third day, or @2-5 for a stretch.
  --db <file>             keep the warehouse in a DuckDB file, replacing the file if it is there
  --help                  this text
`;

/** The command line was wrong. */
class UsageError extends Error {}

const VALUE_FLAGS = ['project', 'db', 'scale', 'days', 'fault', 'measures', 'by', 'grain', 'from', 'to', 'where', 'limit', 'for'];
const SWITCHES = ['sql', 'trace', 'help'];
const COMMANDS = ['run', 'query', 'ask', 'dashboards', 'catalog', 'lineage', 'knowledge', 'test', 'eval', 'check'];
const GRAINS: Grain[] = ['day', 'week', 'month', 'quarter', 'year'];

interface Args {
  words: string[];
  values: Map<string, string[]>;
  switches: Set<string>;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { words: [], values: new Map(), switches: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h') {
      args.switches.add('help');
    } else if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
      if (SWITCHES.includes(name)) {
        if (equals !== -1) throw new UsageError(`--${name} takes no value.`);
        args.switches.add(name);
      } else if (VALUE_FLAGS.includes(name)) {
        const value = equals === -1 ? argv[++i] : arg.slice(equals + 1);
        // Another option where the value should be means the value was left off.
        if (value === undefined || (equals === -1 && value.startsWith('--'))) throw new UsageError(`--${name} needs a value.`);
        args.values.set(name, [...(args.values.get(name) ?? []), value]);
      } else {
        throw new UsageError(`There is no option --${name}.`);
      }
    } else {
      args.words.push(arg);
    }
  }
  return args;
}

function one(args: Args, name: string): string | undefined {
  const values = args.values.get(name);
  if (values === undefined) return undefined;
  if (values.length > 1) throw new UsageError(`--${name} was given more than once.`);
  return values[0];
}

function listOf(args: Args, name: string): string[] {
  return (args.values.get(name) ?? []).flatMap((value) => value.split(',')).map((v) => v.trim()).filter((v) => v !== '');
}

function wholeNumber(text: string, what: string): number {
  if (!/^\d+$/.test(text)) throw new UsageError(`${what} must be a whole number, not ${JSON.stringify(text)}.`);
  return Number(text);
}

function dayArg(args: Args, name: string): string | undefined {
  const value = one(args, name);
  if (value !== undefined && !isDay(value)) throw new UsageError(`--${name} must be a day written YYYY-MM-DD, not ${JSON.stringify(value)}.`);
  return value;
}

// ------------------------------------------------------------------------------------------------ faults

interface PlannedFault {
  fault: Fault;
  /** The days it happens on, counted from 1 for the first day after the first load. Undefined is the last day run. */
  days?: { from: number; to: number };
}

function parseFault(spec: string): PlannedFault {
  const example = 'Write it like duplicate:shop.orders or rename_column:shop.orders:quantity:qty.';
  let what = spec;
  let days: PlannedFault['days'];
  const at = spec.lastIndexOf('@');
  if (at !== -1) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(spec.slice(at + 1));
    if (m === null) throw new UsageError(`--fault ${spec}: after @ comes a day number or a stretch, like @3 or @2-5.`);
    days = { from: Number(m[1]), to: Number(m[2] ?? m[1]) };
    if (days.from < 1 || days.to < days.from) throw new UsageError(`--fault ${spec}: days are counted from 1, and a stretch runs forwards.`);
    what = spec.slice(0, at);
  }
  const [kind, target, ...rest] = what.split(':');
  const pieces = (target ?? '').split('.');
  if (pieces.length !== 2 || pieces[0] === '' || pieces[1] === '') throw new UsageError(`--fault ${spec}: the table is written source.table. ${example}`);
  const [source, table] = pieces;
  const needs = (count: number, shape: string): void => {
    if (rest.length !== count || rest.some((r) => r === '')) throw new UsageError(`--fault ${spec}: ${kind} is written ${shape}.`);
  };
  switch (kind) {
    case 'duplicate':
    case 'missing':
      needs(0, `${kind}:source.table`);
      return { fault: { kind, source, table }, days };
    case 'rename_column':
      needs(2, 'rename_column:source.table:column:new_name');
      return { fault: { kind, source, table, column: rest[0], to: rest[1] }, days };
    case 'drop_column':
      needs(1, 'drop_column:source.table:column');
      return { fault: { kind, source, table, column: rest[0] }, days };
    case 'bad_values': {
      if (rest.length === 1) rest.push('0.1');
      needs(2, 'bad_values:source.table:column:share');
      const share = Number(rest[1]);
      if (!(share >= 0 && share <= 1)) throw new UsageError(`--fault ${spec}: the share is a number from 0 to 1.`);
      return { fault: { kind, source, table, column: rest[0], share }, days };
    }
    default:
      throw new UsageError(`--fault ${spec}: there is no fault called ${JSON.stringify(kind)}. The faults are duplicate, missing, rename_column, drop_column and bad_values.`);
  }
}

// ------------------------------------------------------------------------------------------------ text output

function say(line = ''): void {
  process.stdout.write(`${line}\n`);
}

function clip(text: string, width: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > width ? `${flat.slice(0, width - 3)}...` : flat;
}

/** Rows as aligned columns under a header and a rule. Columns named in right are set flush right. */
function table(head: string[], rows: string[][], right: boolean[] = [], indent = ''): string[] {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]): string =>
    (indent + cells.map((c, i) => (right[i] ? (c ?? '').padStart(widths[i]) : (c ?? '').padEnd(widths[i]))).join('  ')).trimEnd();
  return [line(head), indent + widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)];
}

/** A query's rows as a text table, values written the way the measures' formats say. */
function resultTable(result: MetricResult, currency: string, indent = '', most = 20): string[] {
  if (result.rows.length === 0) return [`${indent}(no rows)`];
  const grain = result.query.time?.grain;
  const rows = result.rows.slice(0, most).map((row) =>
    result.columns.map((column) => {
      const value = row[column.name];
      if (column.role === 'time') return typeof value === 'string' && grain !== undefined && isDay(value) ? formatPeriod(value, grain) : formatValue(value, undefined, currency);
      return formatValue(value, column.role === 'measure' ? column.format : undefined, currency);
    }),
  );
  const lines = table(
    result.columns.map((c) => c.label),
    rows,
    result.columns.map((c) => c.role === 'measure'),
    indent,
  );
  if (result.rows.length > most) lines.push(`${indent}... and ${result.rows.length - most} more ${result.rows.length - most === 1 ? 'row' : 'rows'}`);
  return lines;
}

function personName(project: Project, id: string): string {
  return project.knowledge.people.find((p) => p.id === id)?.name ?? id;
}

function printRun(report: RunReport, project: Project, first: boolean): void {
  say(`${formatPeriod(report.day, 'day')}${first ? ' (the first load)' : ''}`);
  const steps = report.steps.map((s) => [s.kind, s.status, s.step, clip(s.detail, 110), `${Math.round(s.ms)} ms`]);
  for (const line of table(['kind', 'status', 'step', 'detail', 'time'], steps, [false, false, false, false, true], '  ')) say(line);

  const by = (status: string): number => report.loads.filter((l) => l.status === status).length;
  const rejected = report.loads.reduce((sum, l) => sum + l.rowsRejected, 0);
  say(
    report.loads.length === 0
      ? '  Loads: no files arrived'
      : `  Loads: ${report.loads.length} ${report.loads.length === 1 ? 'file' : 'files'}, ${by('loaded')} loaded, ${by('skipped')} skipped, ${by('quarantined')} quarantined, ${formatValue(rejected, 'integer', '')} rows rejected`,
  );
  const failed = report.tests.filter((t) => !t.passed);
  say(`  Tests: ${report.tests.length - failed.length} passed, ${failed.length} failed`);
  for (const test of failed) {
    const why = test.failures > 0 ? `${formatValue(test.failures, 'integer', '')} ${test.failures === 1 ? 'row' : 'rows'}` : clip(String(test.sample[0]?.error ?? 'could not run'), 100);
    say(`    failed  ${test.model}  ${test.name}  ${why}`);
  }
  say(`  Alerts: ${report.alerts.length === 0 ? 'none' : report.alerts.length}`);
  for (const alert of report.alerts) {
    say(`    [${alert.severity}] ${alert.title} (for ${personName(project, alert.notify)})`);
    say(`      ${alert.text}`);
  }
  if (report.digests.length > 0) say(`  Digests: ${report.digests.length}`);
  for (const digest of report.digests) {
    say(`    ${digest.title} (for ${personName(project, digest.to)})`);
    for (const line of digest.lines) say(`      ${line}`);
  }
  say();
}

function printTurn(turn: AgentTurn, project: Project, trace: boolean): void {
  const answer = turn.answer;
  say(`Q: ${turn.question}`);
  say(`A: ${answer.text}`);
  if (answer.result !== undefined) {
    say();
    for (const line of resultTable(answer.result, project.info.currency, '  ')) say(line);
  }
  if (answer.choices !== undefined && answer.choices.length > 0) {
    say();
    say('  Did you mean:');
    for (const choice of answer.choices) say(`    ${choice}`);
  }
  if (answer.sources.length > 0) {
    say();
    say('  Rests on:');
    for (const hit of answer.sources) say(`    ${hit.title} (${hit.ref})`);
  }
  if (answer.followUps.length > 0) {
    say();
    say('  Next:');
    for (const next of answer.followUps) say(`    ${next}`);
  }
  if (trace) {
    say();
    say(`  Steps (answer kind: ${answer.kind})`);
    turn.steps.forEach((step, i) => {
      const rows = step.rows === undefined ? '' : `, ${step.rows} ${step.rows === 1 ? 'row' : 'rows'}`;
      say(`    ${i + 1}. ${step.tool} ${clip(JSON.stringify(step.input), 160)}`);
      say(`       ${step.summary} (${Math.round(step.ms)} ms${rows})`);
      for (const sql of step.sql ?? []) {
        for (const line of sql.split('\n')) say(`         ${line}`);
        say();
      }
    });
  }
  say();
}

function printTile(data: TileData, project: Project): void {
  const tile = data.tile;
  const currency = project.info.currency;
  say(`  ${tile.title}  [${tile.kind}, ${tile.width} of 12 wide]`);
  say(`    Why: ${tile.why}`);
  if (tile.question !== undefined) {
    const question = project.knowledge.questions.find((q) => q.id === tile.question);
    if (question !== undefined) say(`    Answers: "${question.question}" (${personName(project, question.askedBy)})`);
  }
  if (tile.kind === 'kpi') {
    const column = data.result.columns.find((c) => c.role === 'measure');
    const value = column === undefined ? null : (data.result.rows[0]?.[column.name] ?? null);
    const now = formatValue(value, column?.format, currency);
    const earlier = data.previous === undefined ? '' : `, against ${formatValue(data.previous, column?.format, currency)} ${tile.compare === 'previous_year' ? 'a year before' : 'the period before'}`;
    say(`    ${column?.label ?? tile.title}: ${now}${earlier}`);
    const points = (data.series ?? []).map((p) => formatValue(p.value, column?.format, currency));
    if (points.length > 0) say(`    By month: ${points.join('  ')}`);
  } else {
    for (const line of resultTable(data.result, currency, '    ', 15)) say(line);
  }
  say();
}

/** The lineage as a tree under the measure: each node with what it is built from beneath it. */
function printLineage(lineage: Lineage, measure: string): void {
  const nodes = new Map(lineage.nodes.map((n) => [n.id, n]));
  const shown = new Set<string>();
  const walk = (id: string, depth: number): void => {
    const node = nodes.get(id);
    if (node === undefined) return;
    const again = shown.has(id);
    say(`${'  '.repeat(depth)}${node.kind}  ${node.kind === 'question' ? `"${node.label}"` : node.label}${again ? '  (shown above)' : ''}`);
    if (again) return;
    shown.add(id);
    if (node.detail !== undefined) say(`${'  '.repeat(depth)}  ${clip(node.detail, 150)}`);
    for (const edge of lineage.edges) if (edge.to === id) walk(edge.from, depth + 1);
  };
  walk(`measure:${measure}`, 0);
}

// ------------------------------------------------------------------------------------------------ running

interface Opened {
  project: Project;
  root: string;
}

function openProject(args: Args): Opened {
  const root = resolve(one(args, 'project') ?? '.');
  return { project: loadProject(readProjectFiles(root)), root };
}

async function sourceOf(root: string): Promise<CreateSource> {
  const path = join(root, 'sources', 'generate.ts');
  if (!existsSync(path)) throw new Error(`${path} is missing. A project makes its source files there, in a function called createSource.`);
  const module = (await import(pathToFileURL(path).href)) as { createSource?: unknown };
  if (typeof module.createSource !== 'function') throw new Error(`${path} does not export a function called createSource.`);
  return module.createSource as CreateSource;
}

/** Whether a file starts the way a DuckDB database does, so --db never replaces anything else. */
function isDuckDbFile(path: string): boolean {
  const handle = openSync(path, 'r');
  try {
    const head = Buffer.alloc(12);
    const read = readSync(handle, head, 0, 12, 0);
    return read === 0 || (read === 12 && head.subarray(8, 12).toString('latin1') === 'DUCK');
  } finally {
    closeSync(handle);
  }
}

async function openEngine(args: Args): Promise<Engine> {
  const db = one(args, 'db');
  if (db === undefined) return openNodeEngine();
  const path = resolve(db);
  if (existsSync(path)) {
    if (!isDuckDbFile(path)) throw new Error(`${path} is there already and is not a DuckDB file, so it was left alone.`);
    rmSync(path);
    rmSync(`${path}.wal`, { force: true });
  }
  return openNodeEngine({ path });
}

interface Running {
  platform: Platform;
  engine: Engine;
  reports: RunReport[];
}

/** Opens a warehouse, loads the first export, runs --days more days, hands over to the command, and closes. */
async function withPlatform(args: Args, opened: Opened, work: (running: Running) => Promise<number>, each?: (report: RunReport, first: boolean) => void): Promise<number> {
  const scale = one(args, 'scale') ?? 'small';
  if (scale !== 'small' && scale !== 'full') throw new UsageError(`--scale is small or full, not ${JSON.stringify(scale)}.`);
  const days = wholeNumber(one(args, 'days') ?? '0', '--days');
  const faults = (args.values.get('fault') ?? []).map(parseFault);
  if (faults.length > 0 && days === 0) throw new UsageError('A fault needs a day to happen on. Add --days 1 or more.');
  for (const planned of faults) {
    if (planned.days !== undefined && planned.days.to > days) throw new UsageError(`A fault is set for day ${planned.days.to}, but only ${days} ${days === 1 ? 'day is' : 'days are'} run.`);
  }
  const createSource = await sourceOf(opened.root);

  const engine = await openEngine(args);
  try {
    const platform = createPlatform(engine, opened.project, createSource, { scale: scale as Scale, timer: () => performance.now() });
    const reports: RunReport[] = [];
    const first = await platform.start();
    reports.push(first);
    each?.(first, true);
    for (let n = 1; n <= days; n++) {
      const today = faults.filter((p) => (p.days === undefined ? n === days : n >= p.days.from && n <= p.days.to)).map((p) => p.fault);
      const report = await platform.advance(today);
      reports.push(report);
      each?.(report, false);
    }
    const code = await work({ platform, engine, reports });
    return Math.max(code, healthCode(reports));
  } finally {
    await engine.close();
  }
}

/** 1 when any run had a model that failed to build or a test that failed, with a line to say so. */
function healthCode(reports: RunReport[]): number {
  const models = reports.flatMap((r) => r.steps.filter((s) => s.kind === 'model' && s.status === 'failed').map((s) => `${s.step} on ${r.day}`));
  const tests = reports.flatMap((r) => r.tests.filter((t) => !t.passed).map((t) => `${t.name} on ${t.model} (${r.day})`));
  if (models.length > 0) process.stderr.write(`Failed to build: ${clip(models.join(', '), 300)}\n`);
  if (tests.length > 0) process.stderr.write(`Failed checks: ${clip(tests.join(', '), 300)}\n`);
  return models.length > 0 || tests.length > 0 ? 1 : 0;
}

function queryOf(args: Args): MetricQuery {
  const measures = listOf(args, 'measures');
  if (measures.length === 0) throw new UsageError('query needs --measures, e.g. --measures revenue,margin_pct.');
  const q: MetricQuery = { measures };
  const by = listOf(args, 'by');
  if (by.length > 0) q.dimensions = by;
  const grain = one(args, 'grain');
  if (grain !== undefined && !GRAINS.includes(grain as Grain)) throw new UsageError(`--grain is one of ${GRAINS.join(', ')}, not ${JSON.stringify(grain)}.`);
  const from = dayArg(args, 'from');
  const to = dayArg(args, 'to');
  if (grain !== undefined || from !== undefined || to !== undefined) {
    q.time = {};
    if (grain !== undefined) q.time.grain = grain as Grain;
    if (from !== undefined) q.time.from = from;
    if (to !== undefined) q.time.to = to;
  }
  const filters: QueryFilter[] = [];
  for (const where of args.values.get('where') ?? []) {
    const m = /^([^!=]+)(!?=)(.+)$/.exec(where);
    if (m === null) throw new UsageError(`--where ${where}: write it like region=North,South (or region!=North to leave values out).`);
    filters.push({ dimension: m[1].trim(), op: m[2] === '=' ? 'in' : 'not in', values: m[3].split(',').map((v) => v.trim()) });
  }
  if (filters.length > 0) q.filters = filters;
  const limit = one(args, 'limit');
  if (limit !== undefined) q.limit = wholeNumber(limit, '--limit');
  return q;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const command = args.words[0];
  if (args.switches.has('help') || command === undefined) {
    say(USAGE);
    return args.switches.has('help') ? 0 : 2;
  }
  if (!COMMANDS.includes(command)) throw new UsageError(`There is no command called ${JSON.stringify(command)}.`);
  const extra = args.words.slice(1);
  const takesWords = command === 'ask' || command === 'lineage' || command === 'knowledge';
  if (!takesWords && extra.length > 0) throw new UsageError(`${command} takes no more words, and got ${JSON.stringify(extra[0])}.`);

  const opened = openProject(args);
  const project = opened.project;
  const currency = project.info.currency;

  switch (command) {
    case 'check': {
      const counts = [
        `${project.contracts.length} source tables`,
        `${project.models.length} models`,
        `${project.tests.length} tests`,
        `${project.semantic.measures.length} measures`,
        `${project.semantic.dimensions.length} dimensions`,
        `${project.knowledge.docs.length} notes`,
        `${project.knowledge.glossary.length} glossary terms`,
        `${project.knowledge.questions.length} questions`,
        `${project.alerts.length} alert rules`,
        `${project.digests.length} digests`,
        `${project.evals.length} eval cases`,
      ];
      say(`${project.info.title}: the project files are in order.`);
      say(counts.join(', '));
      return 0;
    }

    case 'lineage': {
      if (extra.length !== 1) throw new UsageError('lineage takes one measure, e.g. lineage revenue.');
      if (!project.semantic.measures.some((m) => m.name === extra[0])) {
        throw new Error(`There is no measure called "${extra[0]}". The measures are: ${project.semantic.measures.map((m) => m.name).join(', ')}.`);
      }
      printLineage(lineageOf(project, extra[0]), extra[0]);
      return 0;
    }

    case 'knowledge': {
      if (extra.length === 0) throw new UsageError('knowledge takes the text to search for, in quotes.');
      const hits = knowledgeIndex(project.knowledge).search(extra.join(' '), 8);
      if (hits.length === 0) say('Nothing in the glossary or the notes matches.');
      for (const hit of hits) {
        say(`${hit.title}  (${hit.ref}, score ${hit.score})`);
        say(`  ${hit.snippet}`);
      }
      return 0;
    }

    case 'run':
      return withPlatform(
        args,
        opened,
        async () => 0,
        (report, first) => {
          if (first) {
            say(`${project.info.title}: ${project.info.company.name}, ${project.info.company.kind}`);
            say();
          }
          printRun(report, project, first);
        },
      );

    case 'query': {
      const q = queryOf(args);
      const problems = checkQuery(project.semantic, q);
      if (problems.length > 0) throw new Error(problems.map((p) => p.message).join('\n'));
      return withPlatform(args, opened, async ({ platform }) => {
        const result = await platform.query(q);
        for (const line of resultTable(result, currency, '', 200)) say(line);
        if (args.switches.has('sql')) {
          for (const sql of result.sql) {
            say();
            say(sql);
          }
        }
        return 0;
      });
    }

    case 'ask': {
      if (extra.length === 0) throw new UsageError('ask takes a question in quotes.');
      return withPlatform(args, opened, async ({ platform }) => {
        for (const question of extra) printTurn(await platform.ask(question), project, args.switches.has('trace'));
        return 0;
      });
    }

    case 'dashboards': {
      const person = one(args, 'for');
      if (person !== undefined && !project.knowledge.people.some((p) => p.id === person)) {
        throw new Error(`There is nobody called "${person}". The people are: ${project.knowledge.people.map((p) => p.id).join(', ')}.`);
      }
      return withPlatform(args, opened, async ({ platform }) => {
        const boards = platform.dashboards().filter((d) => person === undefined || d.audience === person);
        if (boards.length === 0) say(`No dashboard was laid out for ${person}: none of their questions can be answered from the data.`);
        for (const board of boards) {
          say(`${board.title}${board.filters.length > 0 ? `  (filters: ${board.filters.join(', ')})` : ''}`);
          say();
          for (const tile of board.tiles) printTile(await platform.tile(tile), project);
        }
        return 0;
      });
    }

    case 'catalog':
      return withPlatform(args, opened, async ({ platform }) => {
        const tables = await platform.catalog();
        const rows = tables.map((t) => [t.name, t.layer, formatValue(t.rows, 'integer', ''), String(t.columns.length), clip(t.description, 90)]);
        for (const line of table(['table', 'layer', 'rows', 'columns', 'description'], rows, [false, false, true, true, false])) say(line);
        return 0;
      });

    case 'test':
      return withPlatform(args, opened, async ({ reports }) => {
        const last = reports[reports.length - 1];
        const rows = last.tests.map((t) => [t.passed ? 'ok' : 'failed', t.model, t.name, t.passed ? '' : t.failures > 0 ? formatValue(t.failures, 'integer', '') : clip(String(t.sample[0]?.error ?? ''), 80)]);
        for (const line of table(['result', 'model', 'test', 'failing rows'], rows)) say(line);
        const failed = last.tests.filter((t) => !t.passed).length;
        say();
        say(`${last.tests.length - failed} passed, ${failed} failed, as of ${formatPeriod(last.day, 'day')}.`);
        return failed > 0 ? 1 : 0;
      });

    case 'eval':
      return withPlatform(args, opened, async ({ platform, engine }) => {
        if (project.evals.length === 0) {
          say('There are no eval cases in agent/eval.json.');
          return 0;
        }
        const context: AgentContext = {
          engine,
          project,
          profile: platform.profile(),
          today: platform.today,
          planner: keywordPlanner,
          search: knowledgeIndex(project.knowledge),
          timer: () => performance.now(),
        };
        const results = await runEvals(context, project.evals);
        const rows = results.map((r) => [r.passed ? 'ok' : 'failed', r.id, clip(r.question, 70), r.passed ? '' : clip(r.reason, 120)]);
        for (const line of table(['result', 'case', 'question', 'why'], rows)) say(line);
        const failed = results.filter((r) => !r.passed).length;
        say();
        say(`${results.length - failed} passed, ${failed} failed.`);
        return failed > 0 ? 1 : 0;
      });
  }
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\nRun with --help to see the commands and options.\n`);
    process.exitCode = 2;
  } else if (error instanceof ProjectError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } else {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

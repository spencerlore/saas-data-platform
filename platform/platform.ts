// A running project: one warehouse and one clock. Everything the website and the command line do goes
// through the Platform this file makes.
//
// start() loads the first export and builds everything. advance() moves the clock on a day and runs the
// daily job. Between runs nothing is worked out twice: the knowledge index is built once, and the data
// profile, the dashboards, the catalogue and the suggested questions are kept until the next run.

import { ask as askAgent, suggestions as suggestQuestions } from './agent.ts';
import type { AgentContext } from './agent.ts';
import { evaluateAlerts, writeDigests } from './automation.ts';
import { catalog, profileData } from './catalog.ts';
import { layoutDashboards, tileData } from './dashboards.ts';
import { applyFaults } from './faults.ts';
import { formatPeriod, formatValue } from './format.ts';
import { loadFiles, prepareWarehouse } from './ingest.ts';
import { knowledgeIndex } from './knowledge.ts';
import { lineageOf } from './lineage.ts';
import { buildModels, runTests } from './models.ts';
import { keywordPlanner } from './planner.ts';
import { checkQuery, compileQuery, runQuery } from './semantic.ts';
import { addDays, quoteValue } from './text.ts';
import type {
  Alert,
  CatalogTable,
  CreateSource,
  Dashboard,
  Digest,
  Engine,
  Fault,
  Intent,
  KnowledgeHit,
  LandingFile,
  LoadRecord,
  Platform,
  Profile,
  Progress,
  Project,
  RunReport,
  RunStep,
  Scale,
  SourceWorld,
  TestResult,
} from './types.ts';

export interface PlatformOptions {
  /** How much data the source makes. 'small' unless said otherwise. */
  scale?: Scale;
  /** A clock in milliseconds for timing steps, e.g. performance.now. Without one every step reports 0 ms. */
  timer?: () => number;
}

// ------------------------------------------------------------------------------------------------ read-only SQL

/** The most rows sql() hands back. */
export const SQL_ROW_CAP = 1000;

/** Words that change data, settings or what is attached. None may appear outside quotes. */
const REFUSED_WORDS = [
  'insert',
  'update',
  'delete',
  'merge',
  'into',
  'create',
  'drop',
  'alter',
  'attach',
  'detach',
  'copy',
  'export',
  'import',
  'install',
  'load',
  'pragma',
  'set',
  'call',
  'truncate',
  'vacuum',
  'checkpoint',
];

/**
 * The statement with its comments, text in single quotes and names in double quotes blanked out, at the
 * same length, so a position in one is a position in the other. The quote marks themselves are kept.
 *
 * Anything that could be read two ways is refused rather than guessed at: a comment inside a comment, text
 * with a letter straight before its opening quote (E'...' has its own escapes) and a dollar sign, which
 * opens dollar-quoted text.
 */
function codeOnly(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  const blank = (to: number, keepEnds: boolean): void => {
    out += keepEnds ? text[i] + ' '.repeat(to - i - 2) + text[to - 1] : ' '.repeat(to - i);
    i = to;
  };
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '-' && next === '-') {
      let end = i;
      while (end < n && text[end] !== '\n' && text[end] !== '\r') end++;
      blank(end, false);
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) throw new Error('A comment opens with /* and never closes.');
      if (text.slice(i + 2, end).includes('/*')) throw new Error('A comment inside a comment is not accepted here.');
      blank(end + 2, false);
    } else if (c === "'" || c === '"') {
      if (c === "'" && i > 0 && /[A-Za-z0-9_&]/.test(text[i - 1])) {
        throw new Error("Text with a letter straight before its opening quote, like E'...', is not accepted here.");
      }
      let end = i + 1;
      for (;;) {
        const close = text.indexOf(c, end);
        if (close === -1) throw new Error(c === "'" ? 'A quote opens some text and never closes.' : 'A double quote opens a name and never closes.');
        // A doubled quote is a quote inside the text, not its end.
        if (text[close + 1] === c) end = close + 2;
        else {
          end = close + 1;
          break;
        }
      }
      blank(end, true);
    } else if (c === '$') {
      throw new Error('A dollar sign outside quotes is not accepted here.');
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * Checks that some SQL is one SELECT (or WITH ... SELECT) and returns it wrapped so it gives back at most
 * SQL_ROW_CAP rows. Anything else throws, with a message that says what was wrong.
 *
 * The check does not lean on the database to refuse: comments and quoted text are taken out first, then the
 * statement must be the only one, must start with select or with, must have brackets that match, and must
 * not hold any word that changes data.
 */
export function readOnlySelect(select: string): string {
  if (typeof select !== 'string') throw new Error('The SQL must be text.');
  const code = codeOnly(select);

  // One statement. A semicolon may only end it.
  let body = select;
  let bare = code;
  const semicolon = code.indexOf(';');
  if (semicolon !== -1) {
    if (code.slice(semicolon + 1).trim() !== '') throw new Error('Only one statement at a time: there is more after the semicolon.');
    body = select.slice(0, semicolon);
    bare = code.slice(0, semicolon);
  }
  if (bare.trim() === '') throw new Error('There is no statement to run.');
  if (!/^\s*(select|with)(?![A-Za-z0-9_])/i.test(bare)) throw new Error('Only a statement that starts with SELECT or WITH can be run here.');

  let depth = 0;
  for (const c of bare) {
    if (c === '(') depth++;
    else if (c === ')' && --depth < 0) break;
  }
  if (depth !== 0) throw new Error('The brackets do not match up.');

  const word = new RegExp(`(?<![A-Za-z0-9_])(${REFUSED_WORDS.join('|')})(?![A-Za-z0-9_])`, 'i').exec(bare);
  if (word !== null) {
    throw new Error(
      `${word[1].toUpperCase()} is not allowed here: only reading is. If ${word[1].toLowerCase()} is the name of a column or table, put it in double quotes.`,
    );
  }

  // The statement goes in as it was written, on lines of its own so a closing comment cannot swallow the bracket.
  return `select *\nfrom (\n${body}\n) as capped\nlimit ${SQL_ROW_CAP}`;
}

// ------------------------------------------------------------------------------------------------ the platform

function withCommas(n: number): string {
  return formatValue(n, 'integer', '');
}

function firstLine(text: string): string {
  return text.split('\n')[0].trim();
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function loadStep(record: LoadRecord, ms: number): RunStep {
  const rows = `${withCommas(record.rowsLoaded)} ${record.rowsLoaded === 1 ? 'row' : 'rows'}`;
  if (record.status === 'quarantined') return { step: record.file, kind: 'load', status: 'failed', rows: 0, ms, detail: `Quarantined: ${record.reason}` };
  if (record.status === 'skipped') return { step: record.file, kind: 'load', status: 'skipped', rows: 0, ms, detail: record.reason };
  if (record.reason !== '') return { step: record.file, kind: 'load', status: 'warning', rows: record.rowsLoaded, ms, detail: `${rows}; ${record.reason}` };
  return { step: record.file, kind: 'load', status: 'ok', rows: record.rowsLoaded, ms, detail: rows };
}

function loadMessage(record: LoadRecord): string {
  const name = `${record.source}.${record.table}`;
  if (record.status === 'quarantined') return `Quarantined ${name}: ${record.reason}`;
  if (record.status === 'skipped') return `Skipped ${name}: ${record.reason}`;
  const rows = `${withCommas(record.rowsLoaded)} ${record.rowsLoaded === 1 ? 'row' : 'rows'}`;
  return record.reason === '' ? `Loaded ${name}: ${rows}` : `Loaded ${name}: ${rows} (${record.reason})`;
}

function modelMessage(step: RunStep): string {
  if (step.status === 'ok') return `Built ${step.step}: ${step.detail}`;
  if (step.status === 'skipped') return `Skipped ${step.step}: ${step.detail}`;
  return `Could not build ${step.step}: ${firstLine(step.detail)}`;
}

function testStep(tests: TestResult[], ms: number): RunStep {
  const failed = tests.filter((t) => !t.passed);
  if (tests.length === 0) return { step: 'tests', kind: 'test', status: 'skipped', rows: 0, ms, detail: 'No checks to run' };
  if (failed.length === 0) return { step: 'tests', kind: 'test', status: 'ok', rows: tests.length, ms, detail: `${withCommas(tests.length)} ${tests.length === 1 ? 'check' : 'checks'} passed` };
  const named = failed.slice(0, 3).map((t) => `${t.name} on ${t.model}`);
  const more = failed.length > named.length ? ` and ${failed.length - named.length} more` : '';
  return {
    step: 'tests',
    kind: 'test',
    status: 'failed',
    rows: tests.length,
    ms,
    detail: `${withCommas(failed.length)} of ${withCommas(tests.length)} checks failed: ${named.join('; ')}${more}`,
  };
}

function alertStep(alerts: Alert[], rules: number, ms: number): RunStep {
  if (rules === 0) return { step: 'alerts', kind: 'alert', status: 'skipped', rows: 0, ms, detail: 'No alert rules' };
  if (alerts.length === 0) return { step: 'alerts', kind: 'alert', status: 'ok', rows: 0, ms, detail: 'No alerts' };
  const titles = alerts.slice(0, 3).map((a) => a.title);
  const more = alerts.length > titles.length ? ` and ${alerts.length - titles.length} more` : '';
  return {
    step: 'alerts',
    kind: 'alert',
    status: alerts.some((a) => a.severity !== 'info') ? 'warning' : 'ok',
    rows: alerts.length,
    ms,
    detail: `${alerts.length} ${alerts.length === 1 ? 'alert' : 'alerts'}: ${titles.join('; ')}${more}`,
  };
}

function digestStep(digests: Digest[], project: Project, ms: number): RunStep {
  if (digests.length === 0) return { step: 'digests', kind: 'digest', status: 'skipped', rows: 0, ms, detail: 'None due today' };
  const names = digests.map((d) => project.knowledge.people.find((p) => p.id === d.to)?.name ?? d.to);
  return { step: 'digests', kind: 'digest', status: 'ok', rows: digests.length, ms, detail: `${digests.length} ${digests.length === 1 ? 'note' : 'notes'} written, for ${names.join(' and ')}` };
}

/**
 * Makes the platform for one project on one engine. Nothing touches the warehouse until start().
 * The source is made from the project's seed, so two platforms on the same project and scale go through
 * exactly the same days.
 */
export function createPlatform(engine: Engine, project: Project, createSource: CreateSource, options: PlatformOptions = {}): Platform {
  const timer = options.timer ?? (() => 0);
  const scale: Scale = options.scale ?? 'small';

  let today = project.info.calendar.today;
  let source: SourceWorld | undefined;
  let started = false;
  let busy = false;
  const reports: RunReport[] = [];

  // Kept from one run to the next.
  let profile: Profile = { dimensions: {}, time: {} };
  let boards: Dashboard[] = [];
  let offered: string[] | undefined;
  let tables: Promise<CatalogTable[]> | undefined;
  let index: ReturnType<typeof knowledgeIndex> | undefined;
  let previous: Intent | undefined;

  const search = (): ReturnType<typeof knowledgeIndex> => {
    if (index === undefined) index = knowledgeIndex(project.knowledge);
    return index;
  };

  const ready = (): void => {
    if (!started) throw new Error('Nothing is loaded yet. Call start() first.');
  };

  /** One run at a time: two at once would interleave their loads and rebuilds. */
  const alone = async <T>(work: () => Promise<T>): Promise<T> => {
    if (busy) throw new Error('A run is already going. Wait for it to finish.');
    busy = true;
    try {
      return await work();
    } finally {
      busy = false;
    }
  };

  const logRun = async (report: RunReport): Promise<void> => {
    if (report.steps.length === 0) return;
    const day = `cast(${quoteValue(report.day)} as date)`;
    const rows = report.steps.map((s, i) =>
      [day, String(i + 1), quoteValue(s.step), quoteValue(s.kind), quoteValue(s.status), s.rows === undefined ? 'null' : String(s.rows), quoteValue(s.ms), quoteValue(s.detail)].join(', '),
    );
    await engine.exec(`insert into ops.run_log (day, seq, step, kind, status, rows, ms, detail)\nvalues\n  (${rows.join('),\n  (')})`);
  };

  /** The daily job for one day: load, build, test, profile, alert, and the notes when they are wanted. */
  const run = async (day: string, files: LandingFile[], withDigests: boolean, done: number, onProgress?: (p: Progress) => void): Promise<RunReport> => {
    // The order the loader works in, so the files can go in one at a time and be reported one at a time.
    const ordered = [...files].sort((a, b) => compare(a.source, b.source) || compare(a.table, b.table) || compare(a.path, b.path));
    const total = done + ordered.length + project.models.length + 4;
    const tell = (phase: Progress['phase'], message: string): void => {
      done += 1;
      onProgress?.({ phase, message, done, total });
    };
    const steps: RunStep[] = [];

    const loads: LoadRecord[] = [];
    for (const file of ordered) {
      const began = timer();
      const [record] = await loadFiles(engine, project, [file], day);
      loads.push(record);
      steps.push(loadStep(record, timer() - began));
      tell('ingest', loadMessage(record));
    }

    steps.push(...(await buildModels(engine, project, (step) => tell('models', modelMessage(step)), timer)));

    let began = timer();
    const tests = await runTests(engine, project, day);
    const tested = testStep(tests, timer() - began);
    steps.push(tested);
    tell('tests', tested.detail);

    // A model that has never built leaves nothing to profile. What was known before stands.
    try {
      profile = await profileData(engine, project.semantic);
    } catch {
      // The failed build is already in the steps.
    }
    const dimensions = Object.keys(profile.dimensions).length;
    tell('semantic', `Profiled the data along ${dimensions} ${dimensions === 1 ? 'dimension' : 'dimensions'}`);

    began = timer();
    let alerts: Alert[] = [];
    try {
      alerts = await evaluateAlerts({ engine, project, today: day }, day, { loads, tests });
      steps.push(alertStep(alerts, project.alerts.length, timer() - began));
    } catch (error) {
      steps.push({ step: 'alerts', kind: 'alert', status: 'failed', ms: timer() - began, detail: firstLine(error instanceof Error ? error.message : String(error)) });
    }
    tell('semantic', steps[steps.length - 1].detail);

    let digests: Digest[] = [];
    if (withDigests) {
      began = timer();
      try {
        digests = await writeDigests({ engine, project, today: day }, day);
        steps.push(digestStep(digests, project, timer() - began));
      } catch (error) {
        steps.push({ step: 'digests', kind: 'digest', status: 'failed', ms: timer() - began, detail: firstLine(error instanceof Error ? error.message : String(error)) });
      }
    }

    boards = layoutDashboards(project, profile, day);
    offered = undefined;
    tables = undefined;
    const tiles = boards.reduce((sum, board) => sum + board.tiles.length, 0);
    tell('dashboards', `Laid out ${boards.length} ${boards.length === 1 ? 'dashboard' : 'dashboards'} with ${tiles} ${tiles === 1 ? 'tile' : 'tiles'}`);

    const report: RunReport = { day, steps, loads, tests, alerts, digests };
    await logRun(report);
    reports.push(report);
    return report;
  };

  return {
    project,

    get today(): string {
      return today;
    },

    start(onProgress) {
      return alone(async () => {
        if (started) throw new Error('Already started. Use advance() to run the next day.');
        // A rough count until the files are known.
        onProgress?.({
          phase: 'sources',
          message: `Writing the source files for ${project.info.company.name}`,
          done: 0,
          total: 1 + project.contracts.length + project.models.length + 4,
        });
        source = createSource({ seed: project.info.seed, scale, info: project.info });
        const files = source.initial();
        await prepareWarehouse(engine, project);
        const rows = files.length;
        onProgress?.({
          phase: 'sources',
          message: `${rows} source ${rows === 1 ? 'file' : 'files'} ready, with everything up to ${formatPeriod(today, 'day')}`,
          done: 1,
          total: 1 + files.length + project.models.length + 4,
        });
        const report = await run(today, files, false, 1, onProgress);
        started = true;
        return report;
      });
    },

    advance(faults?: Fault[]) {
      return alone(async () => {
        ready();
        const end = project.info.calendar.end;
        if (today >= end) throw new Error(`The calendar ends on ${formatPeriod(end, 'day')}. There are no more days to run.`);
        const next = addDays(today, 1);
        const files = applyFaults((source as SourceWorld).filesFor(next), faults ?? [], project);
        today = next;
        return run(next, files, true, 0);
      });
    },

    runs() {
      return [...reports];
    },

    async query(q) {
      ready();
      return runQuery(engine, project.semantic, q, today);
    },

    check(q) {
      return checkQuery(project.semantic, q);
    },

    compile(q) {
      return compileQuery(project.semantic, q, today);
    },

    async sql(select) {
      const guarded = readOnlySelect(select);
      ready();
      return engine.query(guarded);
    },

    profile() {
      ready();
      return profile;
    },

    dashboards() {
      ready();
      return boards;
    },

    async tile(tile, filters) {
      ready();
      return tileData(engine, project, tile, today, filters);
    },

    async ask(question) {
      ready();
      const context: AgentContext = { engine, project, profile, today, planner: keywordPlanner, search: search(), previous };
      if (options.timer !== undefined) context.timer = options.timer;
      const turn = await askAgent(context, question);
      // Kept so the next question can build on this one ("and by region?").
      previous = turn.intent;
      return turn;
    },

    suggestions() {
      ready();
      const list = offered ?? suggestQuestions(project, profile, today);
      offered = list;
      return list;
    },

    async catalog() {
      ready();
      if (tables === undefined) {
        const reading = catalog(engine, project);
        tables = reading;
        // A failed read is not kept, so the next call tries again.
        reading.catch(() => {
          if (tables === reading) tables = undefined;
        });
      }
      return tables;
    },

    lineage(measure) {
      return lineageOf(project, measure);
    },

    searchKnowledge(text, limit): KnowledgeHit[] {
      return search().search(text, limit);
    },
  };
}

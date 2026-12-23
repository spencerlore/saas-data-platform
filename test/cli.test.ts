// The command line, run the way a person runs it: as a child process against the test project.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { readProjectFiles } from '../src/files.ts';
import { fixtureFiles } from './platform/fixture.ts';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(REPO, 'src', 'cli.ts');
const FIXTURE = join(REPO, 'test', 'fixture');

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

function cli(args: string[], cwd: string = REPO): Promise<Outcome> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : -1;
      resolve({ code, stdout, stderr });
    });
  });
}

/** Runs against the test project and expects a clean exit. */
async function ok(args: string[]): Promise<string> {
  const outcome = await cli([...args, '--project', 'test/fixture']);
  assert.equal(outcome.code, 0, `${args.join(' ')}\n${outcome.stderr}`);
  assert.equal(outcome.stderr, '', args.join(' '));
  // Plain text: no colour codes, no tabs, no trailing spaces.
  assert.ok(!/\x1b|\t/.test(outcome.stdout), args.join(' '));
  assert.ok(!/ +$/m.test(outcome.stdout), `${args.join(' ')} leaves trailing spaces`);
  return outcome.stdout;
}

test('readProjectFiles reads the project folders with forward-slash paths, and nothing else', () => {
  const files = readProjectFiles(FIXTURE);
  assert.deepEqual(files, fixtureFiles());
  const paths = Object.keys(files);
  assert.ok(paths.includes('project.json'));
  assert.ok(paths.includes('knowledge/interviews/owner.md'));
  assert.ok(paths.includes('sources/contracts/shop.orders.json'));
  assert.ok(paths.includes('models/core/fact_order_line.sql'));
  assert.ok(paths.includes('automation/alerts.json'));
  assert.ok(paths.every((p) => !p.includes('\\') && /\.(json|md|sql)$/.test(p)));
  // Code is not a project file.
  assert.ok(!paths.some((p) => p.endsWith('.ts')));
  // Only the project's own folders are read, whatever else sits beside them.
  const root = mkdtempSync(join(tmpdir(), 'data-platform-files-'));
  try {
    assert.deepEqual(readProjectFiles(root), {});
    cpSync(join(FIXTURE, 'semantic'), join(root, 'semantic'), { recursive: true });
    cpSync(join(FIXTURE, 'semantic'), join(root, 'node_modules', 'semantic'), { recursive: true });
    cpSync(join(FIXTURE, 'project.json'), join(root, 'package.json'));
    writeFileSync(join(root, 'semantic', 'notes.txt'), 'not a project file');
    assert.deepEqual(Object.keys(readProjectFiles(root)), ['semantic/model.json']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.throws(() => readProjectFiles(join(FIXTURE, 'no-such-folder')), /There is no project folder at/);
});

describe('the command line', { concurrency: 6 }, () => {
  // A copy of the test project that can be broken. Its source is the fixture's own.
  let scratch: string;
  const copyOf = (name: string): string => {
    const root = join(scratch, name);
    cpSync(FIXTURE, root, { recursive: true });
    writeFileSync(join(root, 'sources', 'generate.ts'), `export { createSource } from ${JSON.stringify(pathToFileURL(join(FIXTURE, 'sources', 'generate.ts')).href)};\n`);
    return root;
  };

  before(() => {
    scratch = mkdtempSync(join(tmpdir(), 'data-platform-cli-'));
  });
  after(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  test('--help prints the usage; no command at all is a mistake', async () => {
    const help = await cli(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^Usage: node src\/cli\.ts <command> \[options\]/);
    for (const command of ['run', 'query', 'ask', 'dashboards', 'catalog', 'lineage', 'knowledge', 'test', 'eval', 'check']) {
      assert.match(help.stdout, new RegExp(`^  ${command}\\b`, 'm'), command);
    }
    assert.match(help.stdout, /--fault <what>/);
    assert.equal((await cli(['run', '-h'])).stdout, help.stdout);
    const none = await cli([]);
    assert.equal(none.code, 2);
    assert.match(none.stdout, /^Usage:/);
  });

  test('check validates the files and counts what it found', async () => {
    const out = await ok(['check']);
    assert.match(out, /^Test wholesaler: the project files are in order\.$/m);
    assert.match(out, /5 source tables, 10 models, 19 tests, 13 measures, 7 dimensions, 6 notes, 9 glossary terms, 14 questions, 5 alert rules, 2 digests, \d+ eval cases/);
    // From the project's own folder there is no need to say where it is.
    const inside = await cli(['check'], FIXTURE);
    assert.equal(inside.code, 0, inside.stderr);
    assert.equal(inside.stdout, out);
  });

  test('check fails on a project that does not validate, and lists what is wrong', async () => {
    const root = copyOf('invalid');
    const alerts = JSON.parse(readFileSync(join(root, 'automation', 'alerts.json'), 'utf8')) as Record<string, unknown>[];
    alerts[0].measure = 'profit';
    alerts[1].notify = 'nobody';
    writeFileSync(join(root, 'automation', 'alerts.json'), JSON.stringify(alerts));
    const outcome = await cli(['check', '--project', root]);
    assert.equal(outcome.code, 1);
    assert.equal(outcome.stdout, '');
    assert.match(outcome.stderr, /^The project has 2 problems:/);
    assert.match(outcome.stderr, /automation\/alerts\.json: "revenue-drop": "measure" names "profit"/);
    assert.match(outcome.stderr, /automation\/alerts\.json: "low-stock": "notify" names "nobody"/);
    // Nothing else runs on it either.
    assert.equal((await cli(['run', '--project', root])).code, 1);
    const nowhere = await cli(['check', '--project', join(scratch, 'nowhere')]);
    assert.equal(nowhere.code, 1);
    assert.match(nowhere.stderr, /There is no project folder at/);
  });

  test('run prints each day: steps in aligned columns, loads, tests, alerts and digests', async () => {
    const out = await ok(['run', '--days', '3', '--fault', 'duplicate:shop.orders@1', '--fault', 'rename_column:shop.orders:quantity:qty']);
    const lines = out.split('\n');
    assert.equal(lines[0], 'Test wholesaler: Quellmoor Trade Supply, small hardware wholesaler');
    assert.deepEqual(lines.filter((l) => /^\d+ \w{3} 2026/.test(l)), ['31 Mar 2026 (the first load)', '1 Apr 2026', '2 Apr 2026', '3 Apr 2026']);

    // The first day's table: every row starts its columns where the header does.
    const head = lines[3];
    assert.match(head, /^  kind +status +step +detail +time$/);
    const rows = lines.slice(5, lines.indexOf('  Loads: 5 files, 5 loaded, 0 skipped, 0 quarantined, 0 rows rejected'));
    assert.equal(rows.length, 17);
    for (const row of rows) {
      assert.match(row.slice(head.indexOf('kind')), /^(load|model|test|alert) /);
      assert.match(row.slice(head.indexOf('status')), /^(ok|warning) /);
      assert.equal(row[head.indexOf('step') - 1], ' ');
      assert.match(row, / \d+ ms$/);
      assert.equal(row.length, head.length);
    }
    assert.ok(rows.some((r) => /model +ok +core\.fact_order_line +6,000 rows/.test(r)));
    assert.ok(rows.some((r) => /load +ok +landing\/shop\/orders\/history-to-2026-03-31\.csv +6,033 rows/.test(r)));
    assert.ok(rows.some((r) => /test +ok +tests +19 checks passed/.test(r)));

    assert.equal(lines.filter((l) => l === '  Tests: 19 passed, 0 failed').length, 4);
    // The first day's alert, in words.
    assert.ok(lines.includes('    [warning] Revenue fell week on week (for Mara Ellison)'));
    assert.ok(lines.some((l) => /^      Revenue fell 13% last week: \$17\.1K against \$19\.7K the week before\./.test(l)));
    // The first of the month brings the finance lead's note.
    assert.ok(lines.includes('    The month in figures: Mar 2026 (for Tobias Renn)'));
    assert.ok(lines.some((l) => /^      Revenue was \$[\d.]+K last month, up \d+% on the month before\.$/.test(l)));
    // The duplicate on day 1 and the renamed column on the last day.
    assert.ok(lines.some((l) => /load +skipped +landing\/shop\/orders\/2026-04-01\.csv +same file already loaded/.test(l)));
    assert.ok(lines.includes('    [info] File problem: shop.orders (for Tobias Renn)'));
    assert.ok(lines.some((l) => /load +failed +landing\/shop\/orders\/2026-04-03\.csv +Quarantined: required column missing: quantity/.test(l)));
    assert.ok(lines.includes('  Loads: 3 files, 2 loaded, 0 skipped, 1 quarantined, 0 rows rejected'));
    assert.ok(lines.includes('    [problem] File problem: shop.orders (for Tobias Renn)'));
    assert.ok(lines.some((l) => l.includes('It has no quantity column, which the shop.orders contract requires.')));
    // Day 2 had no fault.
    const second = lines.slice(lines.indexOf('2 Apr 2026'), lines.indexOf('3 Apr 2026'));
    assert.ok(second.includes('  Alerts: none'));
  });

  test('query prints a formatted table and, when asked, the SQL', async () => {
    const out = await ok(['query', '--measures', 'revenue,margin_pct', '--by', 'region', '--grain', 'quarter', '--from', '2025-10-01', '--where', 'region=North,South', '--sql']);
    const lines = out.split('\n');
    assert.match(lines[0], /^Region  Quarter  Revenue  Margin %$/);
    assert.match(lines[1], /^------  -------  -------  --------$/);
    assert.match(lines[2], /^North   Q4 2025 +\$\d+\.\dK +\d+\.\d%$/);
    assert.match(lines[3], /^South   Q4 2025 +\$\d+\.\dK +\d+\.\d%$/);
    assert.match(lines[4], /^North   Q1 2026 /);
    assert.equal(lines[6], '');
    assert.ok(out.includes("and dim_customer.region in ('North', 'South')"));
    assert.ok(out.includes("date_trunc('quarter', f.order_date)"));

    // Without --sql there is only the table. A limit and a value left out both reach the query.
    const top = await ok(['query', '--measures', 'units', '--by', 'category', '--where', 'category!=Paint', '--limit', '2']);
    assert.equal(top.trim().split('\n').length, 4);
    assert.ok(!top.includes('Paint') && !top.includes('select'));
    // The clock can be run on first.
    const later = await ok(['query', '--measures', 'orders', '--grain', 'day', '--from', '2026-04-01', '--days', '2']);
    assert.deepEqual(later.trim().split('\n').slice(2).map((l) => l.split(/\s{2,}/)[0]), ['1 Apr 2026', '2 Apr 2026']);
  });

  test('query says what is wrong with a query the model cannot answer', async () => {
    const unknown = await cli(['query', '--measures', 'profit', '--project', 'test/fixture']);
    assert.equal(unknown.code, 1);
    assert.equal(unknown.stdout, '');
    assert.match(unknown.stderr, /profit/);
    const unreachable = await cli(['query', '--measures', 'net_flow', '--by', 'region', '--project', 'test/fixture']);
    assert.equal(unreachable.code, 1);
    assert.match(unreachable.stderr, /Net cash flow cannot be/);
  });

  test('ask prints the answer and its table, and with --trace every step and its SQL', async () => {
    const out = await ok(['ask', 'What was revenue by region last month?', 'and by segment?', '--trace']);
    const lines = out.split('\n');
    assert.equal(lines[0], 'Q: What was revenue by region last month?');
    assert.match(lines[1], /^A: \w+ led on revenue last month with \$[\d.]+K/);
    assert.match(lines[3], /^  Region  Revenue$/);
    assert.equal(lines.filter((l) => /^  (North|South|East|West) +\$[\d.]+K$/.test(l)).length, 4);
    assert.ok(lines.includes('  Steps (answer kind: result)'));
    assert.ok(lines.some((l) => /^    \d\. run_query /.test(l)));
    assert.ok(lines.some((l) => /^       4 rows came back\. \(\d+ ms, 4 rows\)$/.test(l)));
    assert.ok(lines.some((l) => /^ {9,}from core\.fact_order_line f$/.test(l)));
    // The follow-up kept the measure and the month.
    assert.ok(lines.includes('Q: and by segment?'));
    assert.ok(lines.some((l) => /^  Segment +Revenue$/.test(l)));
    assert.equal(lines.filter((l) => /^  (Retail|Trade|Online) +\$[\d.]+K$/.test(l)).length, 3);

    const plain = await ok(['ask', 'What does stock on hand mean?']);
    assert.match(plain, /^Q: What does stock on hand mean\?\nA: .*warehouse/);
    assert.ok(!plain.includes('Steps'));
    assert.equal((await cli(['ask', '--project', 'test/fixture'])).code, 2);
  });

  test('dashboards prints each tile as a table with why it is there', async () => {
    const out = await ok(['dashboards', '--for', 'finance']);
    const lines = out.split('\n');
    assert.equal(lines[0], 'Tobias Renn (Finance lead)');
    assert.ok(!out.includes('Mara Ellison (Owner'));
    assert.ok(lines.includes('  Gross margin and margin % by category  [table, 6 of 12 wide]'));
    assert.ok(lines.includes('    Why: 2 measures in different formats (currency, percent) cannot share an axis: a table by category. This year to 31 Mar 2026.'));
    assert.ok(lines.includes('    Answers: "What margin do we make on each range?" (Tobias Renn)'));
    assert.ok(lines.includes('    Category    Gross margin  Margin %'));
    assert.equal(lines.filter((l) => /^    (Paint|Fixings|Hand tools|Electrical) +\$[\d.]+K +\d+\.\d%$/.test(l)).length, 4);
    assert.ok(lines.includes('    Mar 2026     34.3%'), 'a thirteen-month series is shown whole');
    assert.ok(lines.includes('    ... and 24 more rows'));
    assert.equal(lines.filter((l) => l.startsWith('    Why: ')).length, 4);

    // Everybody's, with the single figures written out.
    const all = await ok(['dashboards']);
    for (const title of ['Overview', 'Mara Ellison (Owner and managing director)', 'Tobias Renn (Finance lead)', 'Jo Whitcombe (Warehouse manager)']) {
      assert.ok(all.split('\n').some((l) => l === title || l.startsWith(`${title}  (filters: `)), title);
    }
    assert.match(all, /^  Revenue  \[kpi, 3 of 12 wide\]$/m);
    assert.match(all, /^    Revenue: \$[\d.]+K, against \$[\d.]+K a year before$/m);
    assert.match(all, /^    By month: (\$[\d.]+K {2}){11}\$[\d.]+K$/m);

    const nobody = await cli(['dashboards', '--for', 'intern', '--project', 'test/fixture']);
    assert.equal(nobody.code, 1);
    assert.match(nobody.stderr, /There is nobody called "intern"\. The people are: owner, finance, warehouse\./);
  });

  test('catalog, lineage and knowledge print what they found', async () => {
    const tables = (await ok(['catalog'])).split('\n');
    assert.match(tables[0], /^table +layer +rows +columns +description$/);
    assert.ok(tables.some((l) => /^core\.fact_order_line +core +6,000 +\d+ +Order lines with their revenue/.test(l)));
    assert.ok(tables.some((l) => /^raw\.shop__orders +raw +6,033 +12 /.test(l)));
    assert.ok(tables.some((l) => /^ops\.alerts +ops +1 +7 +Alerts raised by the daily run\.$/.test(l)));

    const lineage = (await ok(['lineage', 'margin_pct'])).split('\n');
    assert.equal(lineage[0], 'measure  Margin %');
    assert.ok(lineage.includes('  measure  Gross margin'));
    assert.ok(lineage.includes('      model  core.fact_order_line'));
    assert.ok(lineage.includes('          raw  raw.shop__orders'));
    assert.ok(lineage.includes("            source  shop system's order lines"));
    assert.ok(lineage.includes('  question  "What margin do we make on each range?"'));
    assert.ok(lineage.includes('    person  Tobias Renn'));
    assert.ok(lineage.includes('    term  Gross margin'));
    assert.ok(lineage.includes('  measure  Revenue  (shown above)'));
    const missing = await cli(['lineage', 'profit', '--project', 'test/fixture']);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /There is no measure called "profit"\. The measures are: revenue, cost, /);

    const found = (await ok(['knowledge', 'what counts as revenue'])).split('\n');
    assert.match(found[0], /^Revenue  \(term:revenue, score [\d.]+\)$/);
    assert.match(found[1], /^  The value of order lines that were not returned/);
    assert.equal(await ok(['knowledge', 'zeppelin']), 'Nothing in the glossary or the notes matches.\n');
  });

  test('test lists every check; eval runs the question box against its cases', async () => {
    const tests = (await ok(['test'])).split('\n');
    assert.match(tests[0], /^result +model +test +failing rows$/);
    assert.equal(tests.filter((l) => l.startsWith('ok ')).length, 19);
    assert.ok(tests.some((l) => /^ok +core\.fact_order_line +unique\(order_line_id\)$/.test(l)));
    assert.ok(tests.includes('19 passed, 0 failed, as of 31 Mar 2026.'));

    // The cases belong to the question box. Here it is enough that the exit code says what the output says.
    const evals = await cli(['eval', '--project', 'test/fixture']);
    if (/There are no eval cases/.test(evals.stdout)) {
      assert.equal(evals.code, 0);
    } else {
      const summary = /^(\d+) passed, (\d+) failed\.$/m.exec(evals.stdout);
      assert.ok(summary !== null, evals.stdout + evals.stderr);
      assert.ok(Number(summary[1]) + Number(summary[2]) > 0);
      assert.equal(evals.code, summary[2] === '0' ? 0 : 1, evals.stdout);
      assert.match(evals.stdout, /^result +case +question +why$/m);
    }
  });

  test('a model that fails to build makes run and test exit 1, and says which', async () => {
    const root = copyOf('broken');
    writeFileSync(
      join(root, 'models', 'staging', 'stg_bank_flows.sql'),
      ['-- model: staging.stg_bank_flows', '-- description: Bank payments in and out.', '-- grain: one row per payment', '-- depends: src.bank__flows', 'select no_such_column from src.bank__flows', ''].join('\n'),
    );
    assert.equal((await cli(['check', '--project', root])).code, 0, 'the files themselves are in order');
    const run = await cli(['run', '--project', root]);
    assert.equal(run.code, 1);
    assert.match(run.stdout, /model +failed +staging\.stg_bank_flows +.*no_such_column/);
    assert.match(run.stdout, /model +skipped +core\.fact_cashflow +Not built: it reads staging\.stg_bank_flows, which failed\./);
    assert.match(run.stdout, /^  Tests: 17 passed, 2 failed$/m);
    assert.match(run.stdout, /^    failed  core\.fact_cashflow  unique\(flow_id\)  /m);
    assert.match(run.stdout, /\[problem\] Check failed: unique\(flow_id\) on core\.fact_cashflow \(for Tobias Renn\)/);
    assert.match(run.stderr, /^Failed to build: staging\.stg_bank_flows on 2026-03-31$/m);
    assert.match(run.stderr, /^Failed checks: unique\(flow_id\) on core\.fact_cashflow \(2026-03-31\), /m);

    const tests = await cli(['test', '--project', root]);
    assert.equal(tests.code, 1);
    assert.match(tests.stdout, /^failed +core\.fact_cashflow +unique\(flow_id\) /m);
    assert.match(tests.stdout, /^17 passed, 2 failed, as of 31 Mar 2026\.$/m);
    // Other commands still print what they can, and still say something is wrong.
    const query = await cli(['query', '--measures', 'revenue', '--project', root]);
    assert.equal(query.code, 1);
    assert.match(query.stdout, /^Revenue\n-+\n +\$[\d.]+[KM]$/m);
  });

  test('a command line that is wrong exits 2 and says how', async () => {
    const wrong: [string[], RegExp][] = [
      [['launch'], /There is no command called "launch"\./],
      [['run', '--colour'], /There is no option --colour\./],
      [['run', '--days'], /--days needs a value\./],
      [['run', '--days', 'two'], /--days must be a whole number, not "two"\./],
      [['run', '--days', '1', '--days', '2'], /--days was given more than once\./],
      [['run', '--scale', 'huge'], /--scale is small or full, not "huge"\./],
      [['run', 'now'], /run takes no more words, and got "now"\./],
      [['run', '--fault', 'duplicate:shop.orders'], /A fault needs a day to happen on\. Add --days 1 or more\./],
      [['run', '--days', '1', '--fault', 'explode:shop.orders'], /there is no fault called "explode"/],
      [['run', '--days', '1', '--fault', 'duplicate:orders'], /the table is written source\.table/],
      [['run', '--days', '1', '--fault', 'rename_column:shop.orders:quantity'], /rename_column is written rename_column:source\.table:column:new_name\./],
      [['run', '--days', '1', '--fault', 'bad_values:shop.orders:quantity:7'], /the share is a number from 0 to 1\./],
      [['run', '--days', '2', '--fault', 'missing:shop.orders@3'], /A fault is set for day 3, but only 2 days are run\./],
      [['run', '--days', '2', '--fault', 'missing:shop.orders@x'], /after @ comes a day number or a stretch/],
      [['query'], /query needs --measures/],
      [['query', '--measures', 'revenue', '--grain', 'fortnight'], /--grain is one of day, week, month, quarter, year, not "fortnight"\./],
      [['query', '--measures', 'revenue', '--from', '1 April'], /--from must be a day written YYYY-MM-DD/],
      [['query', '--measures', 'revenue', '--where', 'region'], /write it like region=North,South/],
      [['query', '--measures', 'revenue', '--limit', '-1'], /--limit must be a whole number/],
      [['lineage'], /lineage takes one measure/],
      [['knowledge'], /knowledge takes the text to search for/],
      [['check', '--sql=yes'], /--sql takes no value\./],
    ];
    await Promise.all(
      wrong.map(async ([args, message]) => {
        const outcome = await cli([...args, '--project', 'test/fixture']);
        assert.equal(outcome.code, 2, args.join(' '));
        assert.equal(outcome.stdout, '', args.join(' '));
        assert.match(outcome.stderr, message, args.join(' '));
        assert.match(outcome.stderr, /Run with --help to see the commands and options\.\n$/, args.join(' '));
      }),
    );
    // Running past the end of the calendar is not a usage mistake, but it is an error.
    const far = await cli(['test', '--days', '62', '--project', 'test/fixture']);
    assert.equal(far.code, 1);
    assert.match(far.stderr, /The calendar ends on 31 May 2026\. There are no more days to run\./);
  });

  test('--db keeps the warehouse in a file, replaces its own file and leaves any other alone', async () => {
    const db = join(scratch, 'warehouse.duckdb');
    const first = await cli(['catalog', '--db', db, '--project', 'test/fixture']);
    assert.equal(first.code, 0, first.stderr);
    assert.ok(existsSync(db) && statSync(db).size > 100000);
    // Again, with a day more: a fresh warehouse, not the old one carried on.
    const again = await cli(['catalog', '--db', db, '--days', '1', '--project', 'test/fixture']);
    assert.equal(again.code, 0, again.stderr);
    assert.match(first.stdout, /^ops\.load_log +ops +5 /m);
    assert.match(again.stdout, /^ops\.load_log +ops +8 /m);

    const other = join(scratch, 'notes.txt');
    writeFileSync(other, 'not a database, and somebody wants it\n');
    const refused = await cli(['catalog', '--db', other, '--project', 'test/fixture']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /is there already and is not a DuckDB file, so it was left alone\./);
    assert.equal(readFileSync(other, 'utf8'), 'not a database, and somebody wants it\n');
  });
});

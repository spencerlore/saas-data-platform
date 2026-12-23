// Builds the SQL models in dependency order and runs the tests over them.

import { quoteName, quoteValue } from './text.ts';
import type { Engine, ModelDef, ModelTest, Project, Row, RunStep, TestResult } from './types.ts';

/**
 * The models in an order where each comes after everything it reads. Where several could go next, the one
 * whose name sorts first does. Names in "depends" that are not models (raw, src and ops tables) put no
 * constraint on the order. A cycle throws, naming the models in it.
 */
export function buildOrder(models: ModelDef[]): ModelDef[] {
  const byName = new Map<string, ModelDef>();
  for (const model of models) {
    if (byName.has(model.name)) throw new Error(`Two models are called ${model.name}: ${byName.get(model.name)?.path} and ${model.path}.`);
    byName.set(model.name, model);
  }
  const waitingOn = new Map<string, Set<string>>();
  for (const model of models) {
    waitingOn.set(model.name, new Set(model.depends.filter((d) => byName.has(d))));
  }

  const ordered: ModelDef[] = [];
  while (waitingOn.size > 0) {
    const ready = [...waitingOn.keys()].filter((name) => waitingOn.get(name)?.size === 0).sort(byCodePoint);
    if (ready.length === 0) {
      throw new Error(`These models depend on each other in a circle: ${findCycle(waitingOn).join(' -> ')}.`);
    }
    const next = ready[0];
    waitingOn.delete(next);
    for (const waits of waitingOn.values()) waits.delete(next);
    ordered.push(byName.get(next) as ModelDef);
  }
  return ordered;
}

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** One cycle among models that can never become ready, written a -> b -> a, starting at its first name. */
function findCycle(waitingOn: Map<string, Set<string>>): string[] {
  // Every model left waits on at least one other model left, so walking "waits on" must come back round.
  let at = [...waitingOn.keys()].sort(byCodePoint)[0];
  const seen: string[] = [];
  while (!seen.includes(at)) {
    seen.push(at);
    at = [...(waitingOn.get(at) as Set<string>)].sort(byCodePoint)[0];
  }
  const loop = seen.slice(seen.indexOf(at));
  const first = loop.indexOf([...loop].sort(byCodePoint)[0]);
  const turned = [...loop.slice(first), ...loop.slice(0, first)];
  return [...turned, turned[0]];
}

/**
 * Builds every model as a table, in order. A model that fails carries DuckDB's message, and every model
 * that reads it, directly or not, is skipped. Models that do not read it still build. A failed or skipped
 * model's table is left as the last good build made it.
 */
export async function buildModels(
  engine: Engine,
  project: Project,
  onStep?: (step: RunStep) => void,
  timer: () => number = () => 0,
): Promise<RunStep[]> {
  const steps: RunStep[] = [];
  // For each model that did not build, the failed model at the root of it.
  const broken = new Map<string, string>();

  for (const model of buildOrder(project.models)) {
    const started = timer();
    let step: RunStep;
    const blockedBy = model.depends.find((d) => broken.has(d));
    if (blockedBy !== undefined) {
      const root = broken.get(blockedBy) as string;
      broken.set(model.name, root);
      const via = root === blockedBy ? '' : ` by way of ${blockedBy}`;
      step = { step: model.name, kind: 'model', status: 'skipped', ms: 0, detail: `Not built: it reads ${root}${via}, which failed.` };
    } else {
      try {
        await engine.exec(`create or replace table ${quoteName(model.name)} as\n${model.sql}`);
        const counted = await engine.query(`select count(*) as n from ${quoteName(model.name)}`);
        const rows = Number(counted.rows[0].n);
        step = { step: model.name, kind: 'model', status: 'ok', rows, ms: timer() - started, detail: `${withCommas(rows)} ${rows === 1 ? 'row' : 'rows'}` };
      } catch (error) {
        broken.set(model.name, model.name);
        step = { step: model.name, kind: 'model', status: 'failed', ms: timer() - started, detail: error instanceof Error ? error.message : String(error) };
      }
    }
    steps.push(step);
    onStep?.(step);
  }
  return steps;
}

function withCommas(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** The name a test goes by in results: the test and what it looks at. */
export function testName(test: ModelTest): string {
  switch (test.test) {
    case 'unique':
    case 'not_null':
      return `${test.test}(${test.columns.join(', ')})`;
    case 'relationship':
      return `relationship(${test.column} -> ${test.to}.${test.toColumn})`;
    case 'accepted_values':
      return `accepted_values(${test.column})`;
    case 'sql':
      return test.name;
  }
}

/** The query behind a test. It returns the rows that break the rule, so a passing test returns none. */
export function testSql(test: ModelTest, project: Project): string {
  const model = quoteName(test.model);
  switch (test.test) {
    case 'unique': {
      const columns = test.columns.map(quoteName).join(', ');
      return [`select ${columns}, count(*) as times`, `from ${model}`, `group by ${columns}`, 'having count(*) > 1', `order by ${columns}`].join('\n');
    }
    case 'not_null':
      return ['select *', `from ${model}`, `where ${test.columns.map((c) => `${quoteName(c)} is null`).join('\n   or ')}`, 'order by all'].join('\n');
    case 'relationship': {
      const column = quoteName(test.column);
      return [
        `select f.${column}, count(*) as times`,
        `from ${model} as f`,
        `where f.${column} is not null`,
        `  and not exists (select 1 from ${quoteName(test.to)} as d where d.${quoteName(test.toColumn)} = f.${column})`,
        `group by f.${column}`,
        `order by f.${column}`,
      ].join('\n');
    }
    case 'accepted_values': {
      const column = quoteName(test.column);
      return [
        `select ${column}, count(*) as times`,
        `from ${model}`,
        `where ${column} is not null`,
        `  and ${column} not in (${test.values.map(quoteValue).join(', ')})`,
        `group by ${column}`,
        `order by ${column}`,
      ].join('\n');
    }
    case 'sql': {
      const sql = project.testSql[test.path];
      if (sql === undefined) throw new Error(`${test.path}: the test "${test.name}" has no SQL.`);
      return sql;
    }
  }
}

/**
 * Runs every test in models/tests.json and writes the outcome to ops.test_results as one more run.
 * A test whose query cannot run (its model failed to build, say) counts as failed, and its one sample row
 * holds the error.
 */
export async function runTests(engine: Engine, project: Project, day?: string): Promise<TestResult[]> {
  const results: TestResult[] = [];
  for (const test of project.tests) {
    const name = testName(test);
    let sql = '';
    try {
      sql = testSql(test, project);
      const counted = await engine.query(`select count(*) as n from (\n${sql}\n) as failing`);
      const failures = Number(counted.rows[0].n);
      let sample: Row[] = [];
      if (failures > 0) {
        sample = (await engine.query(`select * from (\n${sql}\n) as failing\norder by all\nlimit 5`)).rows;
      }
      results.push({ model: test.model, name, passed: failures === 0, failures, sample, sql });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ model: test.model, name, passed: false, failures: 0, sample: [{ error: message }], sql });
    }
  }

  if (results.length > 0) {
    const values = results.map((r, i) =>
      [
        '(select coalesce(max(run), 0) + 1 from ops.test_results)',
        String(i + 1),
        day === undefined ? 'null' : `cast(${quoteValue(day)} as date)`,
        quoteValue(r.model),
        quoteValue(r.name),
        quoteValue(r.passed),
        String(r.failures),
        quoteValue(r.passed || r.failures > 0 ? null : String(r.sample[0]?.error ?? '')),
        quoteValue(r.sql),
      ].join(', '),
    );
    await engine.exec(
      `insert into ops.test_results (run, seq, day, model, name, passed, failures, error, sql)\nvalues\n  (${values.join('),\n  (')})`,
    );
  }
  return results;
}

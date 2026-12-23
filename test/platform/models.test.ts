import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openNodeEngine } from '../../platform/engine-node.ts';
import { loadFiles } from '../../platform/ingest.ts';
import { buildModels, buildOrder, runTests, testName, testSql } from '../../platform/models.ts';
import { addDays, parseCsv, rng } from '../../platform/text.ts';
import type { Engine, LandingFile, ModelDef, ModelTest, Project, RunStep } from '../../platform/types.ts';
import { startedFixture } from './fixture.ts';

function model(name: string, depends: string[] = [], sql = 'select 1 as a'): ModelDef {
  const [layer, table] = name.split('.');
  return { name, layer: layer as ModelDef['layer'], path: `models/${layer}/${table}.sql`, description: name, depends, sql };
}

const names = (models: ModelDef[]): string[] => models.map((m) => m.name);

// ------------------------------------------------------------------------------------------------ buildOrder

test('buildOrder puts each model after what it reads', () => {
  const order = buildOrder([model('mart.c', ['core.b']), model('core.b', ['staging.a']), model('staging.a', ['src.x__y'])]);
  assert.deepEqual(names(order), ['staging.a', 'core.b', 'mart.c']);
});

test('buildOrder breaks ties by name, whatever order the models come in', () => {
  const models = [model('staging.z'), model('core.m', ['staging.z']), model('staging.b'), model('core.a', ['staging.b']), model('mart.k')];
  const expected = ['mart.k', 'staging.b', 'core.a', 'staging.z', 'core.m'];
  assert.deepEqual(names(buildOrder(models)), expected);
  assert.deepEqual(names(buildOrder([...models].reverse())), expected);
});

test('buildOrder takes no notice of raw, src and ops tables', () => {
  const order = buildOrder([model('core.b', ['raw.s__t', 'staging.a', 'ops.load_log']), model('staging.a', ['src.s__t'])]);
  assert.deepEqual(names(order), ['staging.a', 'core.b']);
});

test('buildOrder returns the same model objects and leaves the list alone', () => {
  const models = [model('core.b', ['staging.a']), model('staging.a')];
  const copy = [...models];
  const order = buildOrder(models);
  assert.deepEqual(models, copy);
  assert.equal(order[0], models[1]);
  assert.deepEqual(buildOrder([]), []);
});

test('buildOrder names the cycle', () => {
  assert.throws(() => buildOrder([model('core.a', ['core.b']), model('core.b', ['core.a'])]), /These models depend on each other in a circle: core\.a -> core\.b -> core\.a\./);
  assert.throws(() => buildOrder([model('core.self', ['core.self'])]), /in a circle: core\.self -> core\.self\./);
  // Models outside the cycle, before it and after it, are not named.
  assert.throws(
    () => buildOrder([model('staging.ok'), model('core.x', ['mart.z', 'staging.ok']), model('core.y', ['core.x']), model('mart.z', ['core.y']), model('mart.after', ['mart.z'])]),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'These models depend on each other in a circle: core.x -> mart.z -> core.y -> core.x.');
      return true;
    },
  );
});

test('buildOrder refuses two models with one name', () => {
  assert.throws(() => buildOrder([model('core.a'), model('core.a')]), /Two models are called core\.a/);
});

test('headline for buildOrder: random graphs sort the same as a slow reference, and a cycle is always found and is real', () => {
  const random = rng(99);
  for (let round = 0; round < 500; round++) {
    const count = 1 + Math.floor(random() * 14);
    const layers = ['staging', 'core', 'mart'];
    const all = Array.from({ length: count }, (_, i) => `${layers[Math.floor(random() * 3)]}.m${String(Math.floor(random() * 1000)).padStart(3, '0')}_${i}`);
    // Edges only from a later model to an earlier one in this list, so there is no cycle.
    const models = all.map((name, i) => {
      const depends = all.slice(0, i).filter(() => random() < 0.3);
      if (random() < 0.3) depends.push('src.shop__orders');
      return model(name, depends);
    });
    // Hand them over shuffled.
    const shuffled = [...models];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const order = names(buildOrder(shuffled));

    // The slow reference: at each step, of all models whose model dependencies are placed, the first by name.
    const placed: string[] = [];
    while (placed.length < models.length) {
      const ready = models
        .filter((m) => !placed.includes(m.name) && m.depends.every((d) => !all.includes(d) || placed.includes(d)))
        .map((m) => m.name)
        .sort();
      placed.push(ready[0]);
    }
    assert.deepEqual(order, placed, `round ${round}`);

    // Now close a loop: make an early model read a later one that reads it, directly or not.
    if (count < 2) continue;
    const from = Math.floor(random() * count);
    const downstream = all.filter((name, i) => i !== from && reaches(models, name, all[from]));
    const back = downstream.length > 0 && random() < 0.8 ? downstream[Math.floor(random() * downstream.length)] : all[from];
    const looped = models.map((m, i) => (i === from ? { ...m, depends: [...m.depends, back] } : m));
    assert.throws(
      () => buildOrder(looped),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        const match = /in a circle: (.*)\.$/.exec(error.message);
        assert.ok(match, error.message);
        const loop = match[1].split(' -> ');
        assert.equal(loop[0], loop[loop.length - 1], `round ${round}: ${error.message}`);
        assert.equal(new Set(loop.slice(1)).size, loop.length - 1, `round ${round}: a model appears twice in ${error.message}`);
        // Each step in the named cycle is a real "reads".
        for (let i = 0; i + 1 < loop.length; i++) {
          const reader = looped.find((m) => m.name === loop[i]);
          assert.ok(reader?.depends.includes(loop[i + 1]), `round ${round}: ${loop[i]} does not read ${loop[i + 1]}`);
        }
        return true;
      },
    );
  }
});

function reaches(models: ModelDef[], from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const at = stack.pop() as string;
    if (at === to) return true;
    if (seen.has(at)) continue;
    seen.add(at);
    stack.push(...(models.find((m) => m.name === at)?.depends ?? []));
  }
  return false;
}

// ------------------------------------------------------------------------------------------------ buildModels

test('buildModels builds the test project: a step per model, in order, with its row count', async () => {
  const { engine, project, steps } = await startedFixture();
  try {
    assert.deepEqual(steps.map((s) => s.step), names(buildOrder(project.models)));
    assert.ok(steps.every((s) => s.kind === 'model' && s.status === 'ok' && s.ms === 0));
    for (const step of steps) {
      const counted = await engine.query(`select count(*) as n from ${step.step}`);
      assert.equal(step.rows, counted.rows[0].n, step.step);
    }
    const dim = steps.find((s) => s.step === 'core.dim_product');
    assert.equal(dim?.detail, '24 rows');
    assert.match(steps.find((s) => s.step === 'core.fact_order_line')?.detail ?? '', /^\d,\d{3} rows$/);

    // Again, with a clock and a listener: same rows, steps reported as they finish, time taken from the timer.
    let now = 0;
    const heard: RunStep[] = [];
    const again = await buildModels(engine, project, (s) => heard.push(s), () => (now += 5));
    assert.deepEqual(heard, again);
    assert.deepEqual(again.map((s) => [s.step, s.rows]), steps.map((s) => [s.step, s.rows]));
    assert.ok(again.every((s) => s.ms === 5));
  } finally {
    await engine.close();
  }
});

test('a model that fails carries the message; what reads it is skipped; the rest still build', async () => {
  const { engine, project } = await startedFixture();
  try {
    const broken: Project = {
      ...project,
      models: project.models.map((m) => (m.name === 'staging.stg_orders' ? { ...m, sql: 'select order_line_id, no_such_column from src.shop__orders' } : m)),
    };
    const before = (await engine.query('select count(*) as n from core.fact_order_line')).rows[0].n;
    const steps = await buildModels(engine, broken);
    const by = new Map(steps.map((s) => [s.step, s]));

    assert.equal(by.get('staging.stg_orders')?.status, 'failed');
    assert.match(by.get('staging.stg_orders')?.detail ?? '', /Binder Error.*no_such_column/s);
    assert.equal(by.get('staging.stg_orders')?.rows, undefined);
    assert.deepEqual([by.get('core.fact_order_line')?.status, by.get('core.fact_order_line')?.detail], ['skipped', 'Not built: it reads staging.stg_orders, which failed.']);
    for (const name of ['staging.stg_customers', 'core.dim_customer', 'core.dim_product', 'core.fact_cashflow', 'mart.fact_stock_daily']) {
      assert.equal(by.get(name)?.status, 'ok', name);
    }
    assert.deepEqual(steps.filter((s) => s.status !== 'ok').map((s) => s.step), ['staging.stg_orders', 'core.fact_order_line']);
    // The table the skipped model built last time is still there.
    assert.equal((await engine.query('select count(*) as n from core.fact_order_line')).rows[0].n, before);
  } finally {
    await engine.close();
  }
});

test('a failure skips everything downstream of it, however far', async () => {
  const engine = await openNodeEngine();
  try {
    const project = {
      models: [
        model('staging.a', [], 'select * from no_such_table'),
        model('core.b', ['staging.a'], 'select * from staging.a'),
        model('mart.c', ['core.b'], 'select * from core.b'),
        model('mart.d', ['core.b', 'staging.e'], 'select 1 as x'),
        model('staging.e', [], 'select 2 as x union all select 3'),
        model('core.f', ['staging.e'], 'select x * 2 as x from staging.e'),
      ],
    } as Project;
    await engine.exec('create schema staging; create schema core; create schema mart');
    const steps = await buildModels(engine, project);
    assert.deepEqual(
      steps.map((s) => [s.step, s.status, s.rows]),
      [
        ['staging.a', 'failed', undefined],
        ['core.b', 'skipped', undefined],
        ['mart.c', 'skipped', undefined],
        ['staging.e', 'ok', 2],
        ['core.f', 'ok', 2],
        ['mart.d', 'skipped', undefined],
      ],
    );
    assert.equal(steps[2].detail, 'Not built: it reads staging.a by way of core.b, which failed.');
    assert.match(steps[0].detail, /no_such_table/);
    assert.equal(steps[3].detail, '2 rows');
  } finally {
    await engine.close();
  }
});

// ------------------------------------------------------------------------------------------------ runTests

test('every test of the test project passes, and the outcome is written to ops.test_results', async () => {
  const { engine, project } = await startedFixture();
  try {
    const results = await runTests(engine, project, '2026-03-31');
    assert.equal(results.length, 19);
    assert.deepEqual(results.filter((r) => !r.passed), []);
    assert.ok(results.every((r) => r.failures === 0 && r.sample.length === 0 && r.sql.length > 0));
    assert.deepEqual(results.map((r) => r.name), project.tests.map(testName));
    assert.deepEqual(results.slice(0, 2).map((r) => [r.model, r.name]), [
      ['core.dim_customer', 'unique(customer_key)'],
      ['core.dim_customer', 'unique(customer_id)'],
    ]);

    const written = await engine.query('select run, seq, day, model, name, passed, failures, error, sql from ops.test_results order by run, seq');
    assert.deepEqual(
      written.rows,
      results.map((r, i) => ({ run: 1, seq: i + 1, day: '2026-03-31', model: r.model, name: r.name, passed: true, failures: 0, error: null, sql: r.sql })),
    );
    // A second run adds to the table as run 2. With no day given the day is empty.
    await runTests(engine, project);
    const runs = await engine.query('select run, count(*) as n, count(day) as days from ops.test_results group by run order by run');
    assert.deepEqual(runs.rows, [{ run: 1, n: 19, days: 19 }, { run: 2, n: 19, days: 0 }]);
  } finally {
    await engine.close();
  }
});

test('each kind of test finds what it is for, counts it, and shows at most five rows', async () => {
  const { engine, project } = await startedFixture();
  try {
    // Break the built tables by hand.
    await engine.exec(`
      insert into core.dim_customer select * from core.dim_customer where customer_key in (3, 4);
      update core.dim_product set unit_cost = null where product_key <= 7;
      update core.fact_order_line set customer_key = 9000 + (quantity % 3) where order_id in (select order_id from core.fact_order_line order by order_id limit 9);
      update core.fact_order_line set status = 'lost' where order_line_id = (select min(order_line_id) from core.fact_order_line);
      delete from mart.fact_stock_daily where product_key = 2 and snapshot_date = date '2025-06-01';
    `);
    const results = new Map((await runTests(engine, project)).map((r) => [`${r.model} ${r.name}`, r]));
    const failing = [...results.values()].filter((r) => !r.passed).map((r) => `${r.model} ${r.name}`);
    assert.deepEqual(failing.sort(), [
      'core.dim_customer unique(customer_id)',
      'core.dim_customer unique(customer_key)',
      'core.dim_product not_null(product_key, product_id, unit_cost)',
      'core.fact_order_line accepted_values(status)',
      'core.fact_order_line relationship(customer_key -> core.dim_customer.customer_key)',
      'mart.fact_stock_daily stock_has_every_day',
    ]);

    const unique = results.get('core.dim_customer unique(customer_key)');
    assert.deepEqual([unique?.failures, unique?.sample], [2, [{ customer_key: 3, times: 2 }, { customer_key: 4, times: 2 }]]);

    const notNull = results.get('core.dim_product not_null(product_key, product_id, unit_cost)');
    assert.equal(notNull?.failures, 7);
    assert.equal(notNull?.sample.length, 5, 'no more than five sample rows');
    assert.deepEqual(notNull?.sample.map((r) => [r.product_key, r.unit_cost]), [[1, null], [2, null], [3, null], [4, null], [5, null]]);

    const relationship = results.get('core.fact_order_line relationship(customer_key -> core.dim_customer.customer_key)');
    const orphans = await engine.query('select customer_key, count(*) as times from core.fact_order_line where customer_key >= 9000 group by 1 order by 1');
    assert.equal(relationship?.failures, orphans.rows.length);
    assert.deepEqual(relationship?.sample, orphans.rows);
    assert.ok(orphans.rows.length >= 1);

    const accepted = results.get('core.fact_order_line accepted_values(status)');
    assert.deepEqual([accepted?.failures, accepted?.sample], [1, [{ status: 'lost', times: 1 }]]);

    const sql = results.get('mart.fact_stock_daily stock_has_every_day');
    assert.equal(sql?.failures, 1);
    assert.deepEqual(sql?.sample.map((r) => [r.days_present, r.days_expected]), [[454, 455]]);
    assert.equal(sql?.sql, project.testSql['models/tests/stock_has_every_day.sql']);

    const written = await engine.query('select name, failures from ops.test_results where not passed order by seq');
    assert.equal(written.rows.length, 6);
  } finally {
    await engine.close();
  }
});

test('a test that cannot run counts as failed and carries the error', async () => {
  const { engine, project } = await startedFixture();
  try {
    await engine.exec('drop table core.fact_cashflow');
    const results = await runTests(engine, project);
    const broken = results.filter((r) => !r.passed);
    assert.deepEqual(broken.map((r) => r.model), ['core.fact_cashflow', 'core.fact_cashflow']);
    assert.equal(broken[0].failures, 0);
    assert.match(String(broken[0].sample[0].error), /fact_cashflow/);
    assert.equal(results.filter((r) => r.passed).length, 17);
    const written = await engine.query('select error from ops.test_results where not passed order by seq');
    assert.match(String(written.rows[0].error), /fact_cashflow/);
  } finally {
    await engine.close();
  }
});

test('the SQL of each kind of test is one readable query that quotes what came from files', () => {
  const project = { testSql: { 'models/tests/x.sql': 'select 1 where false' } } as unknown as Project;
  const sqlOf = (t: ModelTest): string => testSql(t, project);
  assert.equal(
    sqlOf({ model: 'core.dim_customer', test: 'unique', columns: ['a', 'b'] }),
    'select "a", "b", count(*) as times\nfrom "core"."dim_customer"\ngroup by "a", "b"\nhaving count(*) > 1\norder by "a", "b"',
  );
  assert.equal(sqlOf({ model: 'core.t', test: 'not_null', columns: ['a', 'b'] }), 'select *\nfrom "core"."t"\nwhere "a" is null\n   or "b" is null\norder by all');
  assert.equal(
    sqlOf({ model: 'core.t', test: 'accepted_values', column: 's', values: ["it's", 'b'] }),
    `select "s", count(*) as times\nfrom "core"."t"\nwhere "s" is not null\n  and "s" not in ('it''s', 'b')\ngroup by "s"\norder by "s"`,
  );
  assert.match(sqlOf({ model: 'core.f', test: 'relationship', column: 'k', to: 'core.d', toColumn: 'id' }), /not exists \(select 1 from "core"\."d" as d where d\."id" = f\."k"\)/);
  assert.equal(sqlOf({ model: 'core.t', test: 'sql', name: 'x', path: 'models/tests/x.sql' }), 'select 1 where false');
  assert.throws(() => sqlOf({ model: 'core.t', test: 'unique', columns: ['a"; drop table x; --'] }));
  assert.throws(() => sqlOf({ model: 'core.t; drop table x', test: 'not_null', columns: ['a'] }));
  assert.throws(() => sqlOf({ model: 'core.t', test: 'sql', name: 'y', path: 'models/tests/y.sql' }), /models\/tests\/y\.sql: the test "y" has no SQL/);
});

// ------------------------------------------------------------------------------------------------ headline

/** Order lines straight from the generator's files: the first time each line was sent, in the order sent. */
function firstSent(files: LandingFile[]): Map<string, { month: string; status: string; quantity: number; cents: number }> {
  const lines = new Map<string, { month: string; status: string; quantity: number; cents: number }>();
  for (const file of files) {
    if (file.source !== 'shop' || file.table !== 'orders') continue;
    const parsed = parseCsv(file.text);
    const at = (name: string): number => parsed.columns.indexOf(name);
    for (const row of parsed.rows) {
      const id = row[at('order_line_id')];
      if (lines.has(id)) continue;
      const [whole, pennies] = row[at('unit_price')].split('.');
      const quantity = Number(row[at('quantity')]);
      lines.set(id, { month: `${row[at('order_date')].slice(0, 7)}-01`, status: row[at('status')], quantity, cents: quantity * (Number(whole) * 100 + Number(pennies)) });
    }
  }
  return lines;
}

async function loadDays(engine: Engine, project: Project, files: LandingFile[][], from: string): Promise<void> {
  for (let n = 0; n < files.length; n++) await loadFiles(engine, project, files[n], addDays(from, n + 1));
}

test('headline: revenue by month in core.fact_order_line equals a direct sum over the generated order lines', async () => {
  for (const seed of [7, 11, 23, 42]) {
    const { engine, project, source } = await startedFixture({ seed });
    try {
      const { today } = project.info.calendar;
      const sent: LandingFile[] = [...source.initial()];
      const check = async (label: string): Promise<void> => {
        // In whole pennies, so the comparison is exact.
        const wanted = new Map<string, { lines: number; units: number; cents: number }>();
        for (const line of firstSent(sent).values()) {
          const key = `${line.month} ${line.status}`;
          const sum = wanted.get(key) ?? { lines: 0, units: 0, cents: 0 };
          wanted.set(key, { lines: sum.lines + 1, units: sum.units + line.quantity, cents: sum.cents + line.cents });
        }
        const result = await engine.query(`
          select
            cast(date_trunc('month', order_date) as date) as month,
            status,
            count(*) as lines,
            sum(quantity) as units,
            cast(sum(revenue) * 100 as bigint) as cents
          from core.fact_order_line
          group by 1, 2
          order by 1, 2`);
        const expected = [...wanted.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([key, sum]) => ({ month: key.slice(0, 10), status: key.slice(11), ...sum }));
        assert.deepEqual(result.rows, expected, label);
        assert.ok(expected.length >= 15 * 3, `${label}: ${expected.length} month and status pairs`);
      };

      await check(`seed ${seed}, first export`);

      // A fortnight more, a day at a time: lines sent again must not be counted again, or with their new status.
      const days: LandingFile[][] = [];
      for (let n = 1; n <= 14; n++) days.push(source.filesFor(addDays(today, n)));
      await loadDays(engine, project, days, today);
      sent.push(...days.flat());
      const steps = await buildModels(engine, project);
      assert.ok(steps.every((s) => s.status === 'ok'));
      await check(`seed ${seed}, a fortnight on`);

      const resent = sent.filter((f) => f.table === 'orders').flatMap((f) => parseCsv(f.text).rows.map((r) => r[0]));
      assert.ok(resent.length > new Set(resent).size, `seed ${seed}: no line was ever sent twice, so nothing was tested`);
      assert.deepEqual((await runTests(engine, project)).filter((r) => !r.passed), []);
    } finally {
      await engine.close();
    }
  }
});

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { checkConformance, compareResult, CONFORMANCE, CONFORMANCE_ERRORS } from '../../platform/conformance.ts';
import { openNodeEngine } from '../../platform/engine-node.ts';
import { addDays, addPeriods, diffDays, endOf, quoteValue, rng, startOf, toCsv, weekday } from '../../platform/text.ts';
import type { Engine, Result, Value } from '../../platform/types.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'engine-test-'));
}

const PEOPLE = `select id, name from read_csv('landing/crm/people.csv', header = true, columns = {'id': 'BIGINT', 'name': 'VARCHAR'}) order by id`;

// ------------------------------------------------------------------------------------------------ conformance

describe('the Node engine passes the conformance list', () => {
  let engine: Engine;
  before(async () => {
    engine = await openNodeEngine();
  });
  after(async () => {
    await engine.close();
  });

  test('the list is long enough and its names are all different', () => {
    assert.ok(CONFORMANCE.length >= 30, `${CONFORMANCE.length} cases`);
    const names = [...CONFORMANCE.map((c) => c.name), ...CONFORMANCE_ERRORS.map((c) => c.name)];
    assert.equal(new Set(names).size, names.length);
    assert.ok(CONFORMANCE.some((c) => c.files), 'no case reads a file');
    assert.ok(CONFORMANCE.some((c) => c.expect.length === 0 && c.columns), 'no case has an empty result');
  });

  for (const c of CONFORMANCE) {
    test(c.name, async () => {
      for (const file of c.files ?? []) await engine.putFile(file.path, file.text);
      if (c.setup) await engine.exec(c.setup);
      const result = await engine.query(c.sql);
      assert.deepStrictEqual(result.rows, c.expect);
      if (c.columns) assert.deepStrictEqual(result.columns, c.columns);
      // The row keys are the column names, in the same order.
      for (const row of result.rows) assert.deepStrictEqual(Object.keys(row), result.columns.map((col) => col.name));
      for (const file of c.files ?? []) await engine.dropFile(file.path);
    });
  }

  for (const c of CONFORMANCE_ERRORS) {
    test(`refuses ${c.name}`, async () => {
      if (c.setup) await engine.exec(c.setup);
      await assert.rejects(engine.query(c.sql), c.message);
    });
  }
});

describe('checkConformance', () => {
  let engine: Engine;
  before(async () => {
    engine = await openNodeEngine();
  });
  after(async () => {
    await engine.close();
  });

  test('passes every case on the Node engine, twice over on the same engine', async () => {
    for (let run = 0; run < 2; run++) {
      const outcomes = await checkConformance(engine);
      assert.equal(outcomes.length, CONFORMANCE.length + CONFORMANCE_ERRORS.length);
      assert.deepStrictEqual(
        outcomes.filter((o) => !o.passed),
        [],
      );
    }
  });

  // An adapter with one habit changed at a time, the way a second adapter might differ.
  const altered = (change: (result: Result) => Result): Engine => ({
    ...engine,
    query: async (sql) => change(await engine.query(sql)),
  });
  const mapValues = (result: Result, f: (v: Value) => Value): Result => ({
    columns: result.columns,
    rows: result.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, f(v)]))),
  });

  test('notices timestamps written with a T', async () => {
    const outcomes = await checkConformance(
      altered((r) => mapValues(r, (v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v) ? v.replace(' ', 'T') : v))),
    );
    const failed = outcomes.filter((o) => !o.passed);
    assert.ok(failed.length >= 5, `${failed.length} failed`);
    assert.match(failed[0].detail, /expected "\d{4}-\d\d-\d\d \d\d:\d\d:\d\d"/);
  });

  test('notices whole numbers handed back as text', async () => {
    const outcomes = await checkConformance(altered((r) => mapValues(r, (v) => (typeof v === 'number' && Number.isInteger(v) ? String(v) : v))));
    assert.ok(outcomes.filter((o) => !o.passed).length >= 20);
  });

  test('notices a type reported under another name, and missing columns on an empty result', async () => {
    const renamed = await checkConformance(
      altered((r) => ({ rows: r.rows, columns: r.columns.map((c) => ({ name: c.name, type: c.type === 'HUGEINT' ? 'DECIMAL(38,0)' : c.type })) })),
    );
    const failed = renamed.filter((o) => !o.passed);
    assert.ok(failed.length >= 3, `${failed.length} failed`);
    assert.match(failed[0].detail, /columns are \[.*DECIMAL\(38,0\).*\], expected \[.*HUGEINT.*\]/);

    const bare = await checkConformance(altered((r) => (r.rows.length === 0 ? { rows: [], columns: [] } : r)));
    assert.deepStrictEqual(
      bare.filter((o) => !o.passed).map((o) => o.name),
      ['no rows: the columns and their types are still reported', 'an empty table: every column type by name'],
    );
  });

  test('notices an adapter that lets lists and oversized numbers through', async () => {
    const lax: Engine = { ...engine, query: async (sql) => engine.query(sql).catch(() => ({ columns: [], rows: [] })) };
    const outcomes = await checkConformance(lax);
    const failed = outcomes.filter((o) => !o.passed && o.name.startsWith('refuses '));
    assert.equal(failed.length, CONFORMANCE_ERRORS.length);
    assert.match(failed[0].detail, /should have thrown/);
  });

  test('compareResult says what differs', () => {
    const result: Result = { columns: [{ name: 'a', type: 'BIGINT' }], rows: [{ a: 1 }, { a: 2 }] };
    assert.equal(compareResult(result, { expect: [{ a: 1 }, { a: 2 }], columns: [{ name: 'a', type: 'BIGINT' }] }), '');
    assert.equal(compareResult(result, { expect: [{ a: 1 }] }), '2 rows, expected 1');
    assert.equal(compareResult(result, { expect: [{ a: 1 }, { a: '2' }] }), 'row 2: a is 2 (number), expected "2"');
    assert.equal(compareResult(result, { expect: [{ a: 1 }, { a: null }] }), 'row 2: a is 2 (number), expected null (null)');
    assert.equal(compareResult(result, { expect: [{ a: 1 }, { b: 2 }] }), 'row 2: columns are [a], expected [b]');
    assert.equal(
      compareResult(result, { expect: [{ a: 1 }, { a: 2 }], columns: [{ name: 'a', type: 'INTEGER' }] }),
      'columns are [a BIGINT], expected [a INTEGER]',
    );
  });
});

// ------------------------------------------------------------------------------------------------ statements and errors

describe('statements', () => {
  let engine: Engine;
  before(async () => {
    engine = await openNodeEngine();
  });
  after(async () => {
    await engine.close();
  });

  test('exec runs several statements in order', async () => {
    await engine.exec(`
      create schema staging;
      create table staging.items (id bigint, label varchar);
      insert into staging.items values (1, 'one'), (2, 'two');
      insert into staging.items values (3, 'three');
      update staging.items set label = upper(label) where id = 2;
      delete from staging.items where id = 1;
    `);
    const result = await engine.query('select id, label from staging.items order by id');
    assert.deepStrictEqual(result.rows, [
      { id: 2, label: 'TWO' },
      { id: 3, label: 'three' },
    ]);
  });

  test('exec with nothing to run does nothing', async () => {
    await engine.exec('');
    await engine.exec('-- only a comment');
  });

  test('exec stops at the statement that fails, with DuckDB naming what is wrong; earlier statements stay', async () => {
    await assert.rejects(
      engine.exec(`
        create table kept (n bigint);
        insert into kept values (1);
        insert into no_such_table values (2);
        insert into kept values (3);
      `),
      /Catalog Error: Table with name no_such_table does not exist/,
    );
    assert.deepStrictEqual((await engine.query('select n from kept order by n')).rows, [{ n: 1 }]);
  });

  test('exec runs nothing when any statement does not parse', async () => {
    await assert.rejects(engine.exec('create table never_made (n bigint); selct 1'), /Parser Error: syntax error at or near "selct"/);
    await assert.rejects(engine.query('select * from never_made'), /Table with name never_made does not exist/);
  });

  test('query errors carry the message DuckDB gave', async () => {
    await assert.rejects(engine.query('select nope from (select 1 as a) as t'), /Binder Error: Referenced column "nope" not found/);
    await assert.rejects(engine.query('selct 1'), /^Error: Parser Error: syntax error at or near "selct"/);
    await assert.rejects(engine.query('select * from missing_table'), /Catalog Error: Table with name missing_table does not exist/);
    await assert.rejects(engine.query(`select 'abc'::bigint as n`), /Conversion Error: Could not convert string 'abc' to INT64/);
    await assert.rejects(engine.query(`select * from read_csv('landing/not/there.csv')`), /No files found that match the pattern "landing\/not\/there.csv"/);
  });

  test('the engine carries on after an error', async () => {
    await assert.rejects(engine.query('select * from missing_table'));
    assert.deepStrictEqual((await engine.query('select 1 as ok')).rows, [{ ok: 1 }]);
  });

  test('query takes exactly one statement', async () => {
    await assert.rejects(engine.query('select 1; select 2'), /query takes one statement and this is 2/);
    await assert.rejects(engine.query(''), /There is no statement to run/);
    await assert.rejects(engine.query('   \n '), /There is no statement to run/);
    await assert.rejects(engine.query('-- only a comment'), /There is no statement to run/);
    assert.deepStrictEqual((await engine.query('select 1 as one;')).rows, [{ one: 1 }]);
  });

  test('a statement that changes rows reports the count', async () => {
    await engine.exec('create or replace table counted (n bigint)');
    const result = await engine.query('insert into counted values (1), (2), (3)');
    assert.deepStrictEqual(result, { columns: [{ name: 'Count', type: 'BIGINT' }], rows: [{ Count: 3 }] });
  });

  test('a result longer than one chunk comes back whole and in order', async () => {
    const result = await engine.query('select i, i * 2 as twice, i::varchar as label from generate_series(1, 5000) as t(i) order by i');
    assert.equal(result.rows.length, 5000);
    result.rows.forEach((row, index) => {
      assert.deepStrictEqual(row, { i: index + 1, twice: (index + 1) * 2, label: String(index + 1) });
    });
  });

  test('timestamps of other precisions read the same way', async () => {
    const result = await engine.query(
      `select '2026-03-31 09:30:15'::timestamp_s as s, '2026-03-31 09:30:15.250'::timestamp_ms as ms, '2026-03-31 09:30:15.250001'::timestamp_ns as ns, timestamp '0001-01-01 00:00:00' as first, timestamp '9999-12-31 23:59:59' as last`,
    );
    assert.deepStrictEqual(result.rows, [
      { s: '2026-03-31 09:30:15', ms: '2026-03-31 09:30:15', ns: '2026-03-31 09:30:15', first: '0001-01-01 00:00:00', last: '9999-12-31 23:59:59' },
    ]);
    assert.deepStrictEqual(
      result.columns.map((c) => c.type),
      ['TIMESTAMP_S', 'TIMESTAMP_MS', 'TIMESTAMP_NS', 'TIMESTAMP', 'TIMESTAMP'],
    );
  });

  test('types a result cannot hold are refused by column and type, with what to do', async () => {
    await assert.rejects(engine.query(`select time '09:30:00' as opened`), /Column "opened" is TIME, which a result cannot hold\. Cast it/);
    await assert.rejects(engine.query(`select interval 3 day as gap`), /Column "gap" is INTERVAL/);
    await assert.rejects(engine.query(`select 'abc'::blob as bytes`), /Column "bytes" is BLOB/);
    await assert.rejects(engine.query(`select timestamptz '2026-03-31 09:30:00+00' as zoned`), /Column "zoned" is TIMESTAMP WITH TIME ZONE/);
    await assert.rejects(engine.query(`select [1, 2] as items`), /Column "items" is INTEGER\[\]\. A result cannot hold a list, struct or map: unnest it or cast it/);
    await assert.rejects(engine.query(`select {'a': 1} as pair`), /Column "pair" is STRUCT\("a" INTEGER\)/);
    // The same data is fine once it is unnested or cast.
    assert.deepStrictEqual((await engine.query(`select unnest([1, 2]) as item, time '09:30:00'::varchar as opened order by item`)).rows, [
      { item: 1, opened: '09:30:00' },
      { item: 2, opened: '09:30:00' },
    ]);
  });

  test('numbers and dates out of range are refused, not bent', async () => {
    await assert.rejects(
      engine.query('select 9007199254740992::bigint as n'),
      /Column "n" holds 9007199254740992, which is too large for a JS number\. Cast it to DOUBLE or VARCHAR/,
    );
    await assert.rejects(engine.query('select (-9007199254740992)::hugeint as n'), /too large for a JS number/);
    await assert.rejects(engine.query('select 18446744073709551615::ubigint as n'), /too large for a JS number/);
    await assert.rejects(engine.query(`select date 'infinity' as d`), /Column "d" holds a date outside 0001-01-01 to 9999-12-31/);
    await assert.rejects(engine.query(`select timestamp '-infinity' as t`), /Column "t" holds a date outside/);
    assert.deepStrictEqual((await engine.query('select 9007199254740992::bigint::double as n')).rows, [{ n: 9007199254740992 }]);
  });

  test('settings: one thread, and no extension is fetched or loaded on demand', async () => {
    const result = await engine.query(
      `select current_setting('threads') as threads, current_setting('autoinstall_known_extensions') as autoinstall, current_setting('autoload_known_extensions') as autoload`,
    );
    assert.deepStrictEqual(result.rows, [{ threads: 1, autoinstall: false, autoload: false }]);
  });

  test('calls made without waiting run in the order they were made', async () => {
    const calls = [
      engine.exec('create or replace table queued (id bigint, name varchar)'),
      engine.putFile('landing/crm/people.csv', 'id,name\n1,Ada\n2,Ben\n'),
      engine.exec(`insert into queued ${PEOPLE}`),
      engine.putFile('landing/crm/people.csv', 'id,name\n3,Cy\n'),
      engine.exec(`insert into queued ${PEOPLE}`),
      engine.dropFile('landing/crm/people.csv'),
      engine.query('select id, name from queued order by id'),
    ];
    const results = await Promise.all(calls);
    assert.deepStrictEqual((results[6] as Result).rows, [
      { id: 1, name: 'Ada' },
      { id: 2, name: 'Ben' },
      { id: 3, name: 'Cy' },
    ]);
  });

  test('a failed call does not hold up the ones behind it', async () => {
    const bad = engine.query('select * from missing_table');
    const good = engine.query('select 2 as two');
    await assert.rejects(bad, /missing_table/);
    assert.deepStrictEqual((await good).rows, [{ two: 2 }]);
  });
});

// ------------------------------------------------------------------------------------------------ files

describe('files', () => {
  test('read_csv finds a relative path as the very first statement after opening', async () => {
    const engine = await openNodeEngine();
    try {
      await engine.putFile('landing/crm/people.csv', 'id,name\n1,Ada\n2,"Ben, Jr"\n');
      assert.deepStrictEqual((await engine.query(PEOPLE)).rows, [
        { id: 1, name: 'Ada' },
        { id: 2, name: 'Ben, Jr' },
      ]);
    } finally {
      await engine.close();
    }
  });

  test('read_csv still finds a relative path after other statements have run', async () => {
    const engine = await openNodeEngine();
    try {
      await engine.exec(`
        create schema raw;
        create table raw.crm__people (id bigint, name varchar, _file varchar);
        insert into raw.crm__people values (0, 'Zero', 'made by hand');
      `);
      assert.equal((await engine.query('select count(*) as n from raw.crm__people')).rows[0].n, 1);
      await assert.rejects(engine.query('select * from nowhere'));

      await engine.putFile('landing/crm/people.csv', 'id,name\n1,Ada\n');
      await engine.exec(`insert into raw.crm__people select id, name, 'landing/crm/people.csv' from (${PEOPLE})`);
      await engine.exec('create table copied as select * from raw.crm__people');
      await engine.putFile('landing/crm/2026-04-01.csv', 'id,name\n2,Ben\n');
      await engine.exec(
        `insert into raw.crm__people select id, name, 'landing/crm/2026-04-01.csv' from read_csv('landing/crm/2026-04-01.csv', header = true, columns = {'id': 'BIGINT', 'name': 'VARCHAR'})`,
      );
      // Once loaded, the rows do not depend on the file.
      await engine.dropFile('landing/crm/people.csv');
      await engine.dropFile('landing/crm/2026-04-01.csv');
      assert.deepStrictEqual((await engine.query('select id, name, _file from raw.crm__people order by id')).rows, [
        { id: 0, name: 'Zero', _file: 'made by hand' },
        { id: 1, name: 'Ada', _file: 'landing/crm/people.csv' },
        { id: 2, name: 'Ben', _file: 'landing/crm/2026-04-01.csv' },
      ]);
    } finally {
      await engine.close();
    }
  });

  test('putFile replaces a file, dropFile removes it, and dropping a file that is not there is fine', async () => {
    const engine = await openNodeEngine();
    try {
      await engine.putFile('landing/crm/people.csv', 'id,name\n1,Ada\n');
      assert.deepStrictEqual((await engine.query(PEOPLE)).rows, [{ id: 1, name: 'Ada' }]);
      await engine.putFile('landing/crm/people.csv', 'id,name\n7,Zoë\n8,東京\n');
      assert.deepStrictEqual((await engine.query(PEOPLE)).rows, [
        { id: 7, name: 'Zoë' },
        { id: 8, name: '東京' },
      ]);
      await engine.dropFile('landing/crm/people.csv');
      await assert.rejects(engine.query(PEOPLE), /No files found that match the pattern "landing\/crm\/people.csv"/);
      await engine.dropFile('landing/crm/people.csv');
      await engine.dropFile('never/was/here.csv');
    } finally {
      await engine.close();
    }
  });

  test('putFile and dropFile take only a relative path inside the work directory', async () => {
    const engine = await openNodeEngine();
    try {
      for (const path of ['../outside.csv', 'landing/../../outside.csv', '/absolute.csv', 'C:/absolute.csv', 'back\\slash.csv', 'double//slash.csv', './dot.csv', 'trailing/', '']) {
        await assert.rejects(engine.putFile(path, 'x'), /Not a usable file path/, JSON.stringify(path));
        await assert.rejects(engine.dropFile(path), /Not a usable file path/, JSON.stringify(path));
      }
    } finally {
      await engine.close();
    }
  });

  test('the temporary work directory is removed on close', async () => {
    const engine = await openNodeEngine();
    const dir = (await engine.query(`select current_setting('file_search_path') as dir`)).rows[0].dir as string;
    await engine.putFile('landing/left/behind.csv', 'a\n1\n');
    assert.ok(existsSync(join(dir, 'landing', 'left', 'behind.csv')));
    await engine.close();
    assert.equal(existsSync(dir), false);
  });

  test('a work directory that was given is used, made if need be, and left alone on close', async () => {
    const root = tempDir();
    try {
      const workDir = join(root, 'work', 'files');
      const engine = await openNodeEngine({ workDir });
      await engine.putFile('landing/crm/people.csv', 'id,name\n1,Ada\n');
      await engine.putFile('landing/crm/other.csv', 'id,name\n2,Ben\n');
      assert.equal(readFileSync(join(workDir, 'landing', 'crm', 'people.csv'), 'utf8'), 'id,name\n1,Ada\n');
      assert.deepStrictEqual((await engine.query(PEOPLE)).rows, [{ id: 1, name: 'Ada' }]);
      await engine.dropFile('landing/crm/people.csv');
      assert.equal(existsSync(join(workDir, 'landing', 'crm', 'people.csv')), false);
      await engine.close();
      assert.ok(existsSync(join(workDir, 'landing', 'crm', 'other.csv')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('putFile refuses a path that a file under the current directory would shadow', async () => {
    // DuckDB looks under the current directory first, so it would read that file and not the one put.
    const root = tempDir();
    const before = process.cwd();
    const engine = await openNodeEngine({ workDir: join(root, 'work') });
    try {
      mkdirSync(join(root, 'landing', 'crm'), { recursive: true });
      writeFileSync(join(root, 'landing', 'crm', 'people.csv'), 'id,name\n99,Wrong file\n');
      process.chdir(root);
      await assert.rejects(
        engine.putFile('landing/crm/people.csv', 'id,name\n1,Ada\n'),
        /Cannot put landing\/crm\/people\.csv: .*people\.csv exists, and DuckDB would read that file instead/,
      );
      assert.equal(existsSync(join(root, 'work', 'landing', 'crm', 'people.csv')), false);
      // Another path is fine, and so is the same path once the other file is gone.
      await engine.putFile('landing/crm/other.csv', 'id,name\n2,Ben\n');
      rmSync(join(root, 'landing'), { recursive: true });
      await engine.putFile('landing/crm/people.csv', 'id,name\n1,Ada\n');
      assert.deepStrictEqual((await engine.query(PEOPLE)).rows, [{ id: 1, name: 'Ada' }]);
    } finally {
      process.chdir(before);
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('when the work directory is the current directory, nothing is shadowed', async () => {
    const root = tempDir();
    const before = process.cwd();
    process.chdir(root);
    const engine = await openNodeEngine({ workDir: '.' });
    try {
      await engine.putFile('landing/crm/people.csv', 'id,name\n1,Ada\n');
      await engine.putFile('landing/crm/people.csv', 'id,name\n2,Ben\n');
      assert.deepStrictEqual((await engine.query(PEOPLE)).rows, [{ id: 2, name: 'Ben' }]);
    } finally {
      process.chdir(before);
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a work directory with a comma in it is refused, because DuckDB would read it as two', async () => {
    await assert.rejects(openNodeEngine({ workDir: join(tmpdir(), 'one,two') }), /cannot have a comma/);
    assert.equal(existsSync(join(tmpdir(), 'one,two')), false);
  });

  test('a database file keeps its tables between openings', async () => {
    const root = tempDir();
    try {
      const path = join(root, 'nested', 'warehouse.duckdb');
      const first = await openNodeEngine({ path, workDir: join(root, 'work') });
      await first.exec(`create table kept (id bigint, amount decimal(18,2), day date); insert into kept values (1, 12.50, date '2026-03-31')`);
      await first.close();
      assert.ok(existsSync(path));

      const second = await openNodeEngine({ path, workDir: join(root, 'work') });
      assert.deepStrictEqual((await second.query('select * from kept')).rows, [{ id: 1, amount: 12.5, day: '2026-03-31' }]);
      await second.close();
    } finally {
      // This also shows close let go of the file: Windows will not delete one that is still open.
      rmSync(root, { recursive: true, force: true });
    }
    assert.equal(existsSync(root), false);
  });

  test('a closed engine refuses work, and closing twice is fine', async () => {
    const engine = await openNodeEngine();
    const pending = engine.query('select 1 as still_runs');
    const closing = engine.close();
    assert.deepStrictEqual((await pending).rows, [{ still_runs: 1 }]);
    await closing;
    await engine.close();
    await assert.rejects(engine.query('select 1'), /The engine is closed/);
    await assert.rejects(engine.exec('select 1'), /The engine is closed/);
    await assert.rejects(engine.putFile('a.csv', 'a\n'), /The engine is closed/);
    await assert.rejects(engine.dropFile('a.csv'), /The engine is closed/);
  });
});

// ------------------------------------------------------------------------------------------------ properties

const AWKWARD = ['"', '""', ',', '\n', '\r', '\r\n', ' ', '  ', '\t', "'", "''", '\\', ';', '|', '#', '--', 'a', 'B', '0', '-1.5', 'null', 'NULL', 'é', '東', '\u{1D11E}', 'true'];

function awkwardText(next: () => number): string {
  const pieces = Math.floor(next() * 6);
  let out = '';
  for (let i = 0; i < pieces; i++) out += AWKWARD[Math.floor(next() * AWKWARD.length)];
  return out;
}

const two = (n: number) => String(n).padStart(2, '0');

describe('properties checked against DuckDB', () => {
  let engine: Engine;
  before(async () => {
    engine = await openNodeEngine();
  });
  after(async () => {
    await engine.close();
  });

  test('property: a table written by toCsv comes back from read_csv value for value', async () => {
    const next = rng(20260331);
    const maybe = <T>(make: () => T): T | null => (next() < 0.12 ? null : make());
    const columns = ['id', 'label', 'count', 'amount', 'ratio', 'day', 'seen_at', 'ok'];
    const read = `
      select *
      from read_csv('property/table.csv', header = true, auto_detect = false, delim = ',', quote = '"', escape = '"', allow_quoted_nulls = false,
        columns = {'id': 'BIGINT', 'label': 'VARCHAR', 'count': 'BIGINT', 'amount': 'DECIMAL(18,2)', 'ratio': 'DOUBLE', 'day': 'DATE', 'seen_at': 'TIMESTAMP', 'ok': 'BOOLEAN'})`;
    let cells = 0;
    // Mostly small tables, and one long enough to span several of DuckDB's chunks.
    for (const height of [0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 5000]) {
      const rows: Value[][] = [];
      let cents = 0;
      let counted = 0;
      let amounts = 0;
      for (let id = 0; id < height; id++) {
        const amount = maybe(() => Math.floor((next() - 0.5) * 2e11));
        const count = maybe(() => Math.floor((next() - 0.5) * 2e9));
        const day = maybe(() => addDays('1900-01-01', Math.floor(next() * 73000)));
        const second = Math.floor(next() * 86400);
        rows.push([
          id,
          maybe(() => awkwardText(next)),
          count,
          amount === null ? null : amount / 100,
          maybe(() => (next() - 0.5) * 10 ** (Math.floor(next() * 30) - 12)),
          day,
          day === null ? null : `${day} ${two(Math.floor(second / 3600))}:${two(Math.floor(second / 60) % 60)}:${two(second % 60)}`,
          maybe(() => next() < 0.5),
        ]);
        cents += amount ?? 0;
        counted += count ?? 0;
        amounts += amount === null ? 0 : 1;
      }
      await engine.putFile('property/table.csv', toCsv(columns, rows));
      const result = await engine.query(`${read} order by id`);
      assert.deepStrictEqual(
        result.rows,
        rows.map((row) => Object.fromEntries(row.map((value, c) => [columns[c], value]))),
        `a table of ${height} rows`,
      );

      // The totals DuckDB works out match the ones added up here in whole pennies.
      const totals = await engine.query(`select count(*) as n, count(amount) as amounts, sum(amount) as amount, sum(count) as counted from (${read})`);
      assert.deepStrictEqual(totals.rows, [
        { n: height, amounts, amount: amounts === 0 ? null : cents / 100, counted: rows.some((r) => r[2] !== null) ? counted : null },
      ]);
      cells += height * columns.length;
    }
    await engine.dropFile('property/table.csv');
    assert.ok(cells > 40000);
  });

  test('property: text written by quoteValue is read by DuckDB as the same text', async () => {
    const next = rng(4);
    for (let round = 0; round < 10; round++) {
      const texts = Array.from({ length: 300 }, () => awkwardText(next) + (next() < 0.3 ? "'" : '') + awkwardText(next));
      const values = texts.map((text, i) => `(${i}, ${quoteValue(text)})`).join(',\n');
      const result = await engine.query(`select v from (values ${values}) as t(i, v) order by i`);
      assert.deepStrictEqual(
        result.rows.map((row) => row.v),
        texts,
      );
      // And as a filter: each text finds itself and nothing else.
      const picked = texts[Math.floor(next() * texts.length)];
      const found = await engine.query(`select count(*) as n from (values ${values}) as t(i, v) where v = ${quoteValue(picked)}`);
      assert.equal(found.rows[0].n, texts.filter((text) => text === picked).length);
    }
  });

  test('property: numbers, booleans and null written by quoteValue are read back the same', async () => {
    const next = rng(8);
    for (let round = 0; round < 10; round++) {
      const numbers: number[] = [];
      for (let i = 0; i < 150; i++) {
        const roll = next();
        if (roll < 0.3) numbers.push(Math.floor((next() - 0.5) * 2 * Number.MAX_SAFE_INTEGER));
        else if (roll < 0.5) numbers.push(Math.round((next() - 0.5) * 2e9) / 100);
        else if (roll < 0.9) numbers.push((next() - 0.5) * 10 ** (Math.floor(next() * 26) - 12));
        else numbers.push((next() - 0.5) * 10 ** (22 + Math.floor(next() * 280)));
      }
      // Left out: whole numbers past 2^53 that JS still writes in full. DuckDB reads those as HUGEINT.
      const usable = numbers.filter((n) => !Number.isInteger(n) || Number.isSafeInteger(n) || Math.abs(n) >= 1e21);
      const result = await engine.query(`select ${usable.map((n, i) => `${quoteValue(n)} as c${i}`).join(', ')}`);
      assert.deepStrictEqual(Object.values(result.rows[0]), usable);
    }
    const others = await engine.query(`select ${quoteValue(true)} as yes, ${quoteValue(false)} as no, ${quoteValue(null)} as nothing, ${quoteValue(-0)} as zero`);
    assert.deepStrictEqual(others.rows, [{ yes: true, no: false, nothing: null, zero: 0 }]);
  });

  test('property: the date helpers agree with DuckDB', async () => {
    const next = rng(1900);
    const cases = Array.from({ length: 1500 }, (_, i) => ({
      i,
      day: addDays('1850-01-01', Math.floor(next() * 110000)),
      other: addDays('1850-01-01', Math.floor(next() * 110000)),
      n: Math.floor(next() * 81) - 40,
    }));
    const values = cases.map((c) => `(${c.i}, date ${quoteValue(c.day)}, date ${quoteValue(c.other)}, ${c.n})`).join(',\n');
    const result = await engine.query(`
      select
        i,
        d + n as plus_days,
        date_diff('day', d, other) as diff,
        isodow(d) - 1 as weekday,
        date_trunc('week', d)::date as week_start,
        date_trunc('month', d)::date as month_start,
        date_trunc('quarter', d)::date as quarter_start,
        date_trunc('year', d)::date as year_start,
        (date_trunc('week', d) + interval 6 day)::date as week_end,
        last_day(d) as month_end,
        (date_trunc('quarter', d) + interval 3 month - interval 1 day)::date as quarter_end,
        (date_trunc('year', d) + interval 1 year - interval 1 day)::date as year_end,
        d + 7 * n as plus_weeks,
        (d + to_months(n))::date as plus_months,
        (d + to_months(3 * n))::date as plus_quarters,
        (d + to_years(n))::date as plus_years
      from (values ${values}) as t(i, d, other, n)
      order by i`);
    assert.deepStrictEqual(
      result.rows,
      cases.map((c) => ({
        i: c.i,
        plus_days: addDays(c.day, c.n),
        diff: diffDays(c.day, c.other),
        weekday: weekday(c.day),
        week_start: startOf(c.day, 'week'),
        month_start: startOf(c.day, 'month'),
        quarter_start: startOf(c.day, 'quarter'),
        year_start: startOf(c.day, 'year'),
        week_end: endOf(c.day, 'week'),
        month_end: endOf(c.day, 'month'),
        quarter_end: endOf(c.day, 'quarter'),
        year_end: endOf(c.day, 'year'),
        plus_weeks: addPeriods(c.day, 'week', c.n),
        plus_months: addPeriods(c.day, 'month', c.n),
        plus_quarters: addPeriods(c.day, 'quarter', c.n),
        plus_years: addPeriods(c.day, 'year', c.n),
      })),
    );
  });
});

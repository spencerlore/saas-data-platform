import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openNodeEngine } from '../../platform/engine-node.ts';
import { applyFaults } from '../../platform/faults.ts';
import { OPS_TABLES, loadFiles, prepareWarehouse, rawTable, srcView } from '../../platform/ingest.ts';
import { loadProject } from '../../platform/project.ts';
import { addDays, hashText, isDay, parseCsv, rng } from '../../platform/text.ts';
import type { ContractColumn, Engine, Fault, LandingFile, LoadRecord, Project, Row, SourceContract, Value } from '../../platform/types.ts';
import { fixtureFiles, fixtureSource } from './fixture.ts';

const DAY = '2026-04-01';

function fixtureProject(): Project {
  return loadProject(fixtureFiles());
}

/** A project with only these contracts, for tests that want their own tables. */
function projectWith(contracts: SourceContract[]): Project {
  return { ...fixtureProject(), contracts, models: [], tests: [], testSql: {}, semantic: { facts: [], dimensions: [], measures: [] } };
}

function contract(table: string, mode: SourceContract['mode'], key: string[], columns: ContractColumn[]): SourceContract {
  return { source: 't', table, system: 'test', description: 'A test table.', cadence: 'daily', mode, key, columns };
}

async function warehouse(project: Project): Promise<Engine> {
  const engine = await openNodeEngine();
  await prepareWarehouse(engine, project);
  return engine;
}

function landing(source: string, table: string, name: string, lines: string[]): LandingFile {
  return { path: `landing/${source}/${table}/${name}.csv`, source, table, day: DAY, text: `${lines.join('\n')}\n` };
}

const FLOWS_HEADER = 'flow_id,flow_date,account,amount,memo';
function flows(name: string, lines: string[], header = FLOWS_HEADER): LandingFile {
  return landing('bank', 'flows', name, [header, ...lines]);
}

async function rows(engine: Engine, sql: string): Promise<Row[]> {
  return (await engine.query(sql)).rows;
}

async function withEngine(project: Project, work: (engine: Engine) => Promise<void>): Promise<void> {
  const engine = await warehouse(project);
  try {
    await work(engine);
  } finally {
    await engine.close();
  }
}

// ------------------------------------------------------------------------------------------------ prepareWarehouse

test('prepareWarehouse makes the schemas, a raw table and a src view per contract, and the ops tables', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const made = await rows(
      engine,
      "select table_schema || '.' || table_name as name, table_type from information_schema.tables where table_schema <> 'main' order by 1",
    );
    assert.deepEqual(made, [
      ...OPS_TABLES.map((name) => ({ name, table_type: 'BASE TABLE' })).sort((a, b) => (a.name < b.name ? -1 : 1)),
      ...project.contracts.map((c) => ({ name: rawTable(c), table_type: 'BASE TABLE' })),
      ...project.contracts.map((c) => ({ name: srcView(c), table_type: 'VIEW' })),
    ]);
    const schemas = await rows(engine, "select schema_name from information_schema.schemata where schema_name in ('raw', 'src', 'staging', 'core', 'mart', 'ops') order by 1");
    assert.deepEqual(schemas.map((s) => s.schema_name), ['core', 'mart', 'ops', 'raw', 'src', 'staging']);

    const columns = await rows(engine, "select column_name, data_type from information_schema.columns where table_schema = 'raw' and table_name = 'bank__flows' order by ordinal_position");
    assert.deepEqual(columns, [
      { column_name: 'flow_id', data_type: 'VARCHAR' },
      { column_name: 'flow_date', data_type: 'DATE' },
      { column_name: 'account', data_type: 'VARCHAR' },
      { column_name: 'amount', data_type: 'DECIMAL(18,2)' },
      { column_name: 'memo', data_type: 'VARCHAR' },
      { column_name: '_file', data_type: 'VARCHAR' },
      { column_name: '_day', data_type: 'DATE' },
      { column_name: '_row', data_type: 'BIGINT' },
      { column_name: '_seq', data_type: 'BIGINT' },
    ]);
  });
});

test('prepareWarehouse can be called again without losing what is loaded', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    await loadFiles(engine, project, [flows('a', ['F1,2026-04-01,Operating,10.00,x'])], DAY);
    await prepareWarehouse(engine, project);
    assert.equal((await rows(engine, 'select count(*) as n from raw.bank__flows'))[0].n, 1);
    assert.equal((await rows(engine, 'select count(*) as n from ops.load_log'))[0].n, 1);
  });
});

test('prepareWarehouse refuses a contract it cannot make a table for', async () => {
  const engine = await openNodeEngine();
  try {
    const bad = contract('x', 'append', ['id'], [{ name: 'id', type: 'TEXT' as ContractColumn['type'] }]);
    await assert.rejects(prepareWarehouse(engine, projectWith([bad])), /sources\/contracts\/t\.x\.json: the column "id" has the type "TEXT"/);
    const noKey = contract('x', 'append', ['nope'], [{ name: 'id', type: 'VARCHAR' }]);
    await assert.rejects(prepareWarehouse(engine, projectWith([noKey])), /the key column "nope" is not one of the columns/);
    const hostile = contract('x', 'append', ['id'], [{ name: 'id" VARCHAR); drop schema raw; --', type: 'VARCHAR' }]);
    await assert.rejects(prepareWarehouse(engine, projectWith([hostile])));
  } finally {
    await engine.close();
  }
});

// ------------------------------------------------------------------------------------------------ loadFiles, case by case

test('a clean file loads: typed rows, the bookkeeping columns, one line in the log', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const file = flows('2026-04-01', ['F1,2026-04-01,Operating,1250.50,Receipts', 'F2,2026-04-01,Savings,-40.00,']);
    const records = await loadFiles(engine, project, [file], DAY);
    assert.deepEqual(records, [
      { file: file.path, source: 'bank', table: 'flows', day: DAY, status: 'loaded', reason: '', rowsRead: 2, rowsLoaded: 2, rowsRejected: 0, hash: hashText(file.text) },
    ]);
    assert.deepEqual(await rows(engine, 'select * from raw.bank__flows order by _seq'), [
      { flow_id: 'F1', flow_date: '2026-04-01', account: 'Operating', amount: 1250.5, memo: 'Receipts', _file: file.path, _day: DAY, _row: 1, _seq: 1 },
      { flow_id: 'F2', flow_date: '2026-04-01', account: 'Savings', amount: -40, memo: null, _file: file.path, _day: DAY, _row: 2, _seq: 2 },
    ]);
    assert.deepEqual(await rows(engine, 'select * from ops.load_log'), [
      { seq: 1, file: file.path, source: 'bank', table_name: 'flows', day: DAY, status: 'loaded', reason: '', rows_read: 2, rows_loaded: 2, rows_rejected: 0, hash: hashText(file.text) },
    ]);
    assert.equal((await rows(engine, 'select count(*) as n from ops.rejected_rows'))[0].n, 0);
  });
});

test('the same file text for the same table is skipped, under the same path or another', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const file = flows('a', ['F1,2026-04-01,Operating,10.00,x']);
    const copy = { ...file, path: 'landing/bank/flows/a-copy.csv' };
    const records = await loadFiles(engine, project, [file, copy], DAY);
    assert.deepEqual(records.map((r) => [r.file, r.status, r.reason, r.rowsLoaded]), [
      [copy.path, 'loaded', '', 1],
      [file.path, 'skipped', 'same file already loaded', 0],
    ]);
    const later = await loadFiles(engine, project, [file], addDays(DAY, 3));
    assert.deepEqual(later.map((r) => [r.status, r.reason]), [['skipped', 'same file already loaded']]);
    assert.equal((await rows(engine, 'select count(*) as n from raw.bank__flows'))[0].n, 1);
    assert.deepEqual((await rows(engine, 'select status from ops.load_log order by seq')).map((r) => r.status), ['loaded', 'skipped', 'skipped']);
  });
});

test('a required column missing from the header quarantines the file, naming the column', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const renamed = flows('a', ['F1,2026-04-01,Operating,10.00,x'], 'flow_id,flow_date,account,amount_usd,memo');
    const dropped = flows('b', ['2026-04-01,Operating'], 'flow_date,account');
    const records = await loadFiles(engine, project, [renamed, dropped], DAY);
    assert.deepEqual(records.map((r) => [r.status, r.reason, r.rowsLoaded]), [
      ['quarantined', 'required column missing: amount (the file has a column the contract does not know: amount_usd)', 0],
      ['quarantined', 'required column missing: flow_id, amount', 0],
    ]);
    assert.equal((await rows(engine, 'select count(*) as n from raw.bank__flows'))[0].n, 0);
    assert.deepEqual((await rows(engine, 'select status, reason from ops.load_log order by seq')).map((r) => r.status), ['quarantined', 'quarantined']);
  });
});

test('a column the contract does not know is ignored and noted; a missing optional column loads as NULL and is noted', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const file = flows('a', ['F1,GBP,2026-04-01,Operating,10.00,web', 'F2,USD,2026-04-02,Savings,5.00,branch'], 'flow_id,currency,flow_date,account,amount,channel');
    const [record] = await loadFiles(engine, project, [file], DAY);
    assert.equal(record.status, 'loaded');
    assert.equal(record.reason, 'new column ignored: currency; new column ignored: channel; optional column missing, loaded as null: memo');
    assert.equal(record.rowsLoaded, 2);
    assert.deepEqual(await rows(engine, 'select flow_id, flow_date, account, amount, memo from raw.bank__flows order by _seq'), [
      { flow_id: 'F1', flow_date: '2026-04-01', account: 'Operating', amount: 10, memo: null },
      { flow_id: 'F2', flow_date: '2026-04-02', account: 'Savings', amount: 5, memo: null },
    ]);
  });
});

test('the order of the columns in the file does not matter', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const file = flows('a', ['note,7.25,Operating,2026-04-01,F1'], 'memo,amount,account,flow_date,flow_id');
    const [record] = await loadFiles(engine, project, [file], DAY);
    assert.equal(record.status, 'loaded');
    assert.equal(record.reason, '');
    assert.deepEqual(await rows(engine, 'select flow_id, flow_date, account, amount, memo from raw.bank__flows'), [
      { flow_id: 'F1', flow_date: '2026-04-01', account: 'Operating', amount: 7.25, memo: 'note' },
    ]);
  });
});

test('bad rows are rejected with their row number and reason, and the rest load', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const good = Array.from({ length: 12 }, (_, i) => `G${i},2026-04-01,Operating,${i}.00,ok`);
    const file = flows('a', [
      ...good.slice(0, 3),
      ',2026-04-01,Operating,1.00,no id', // row 4: required value empty
      ...good.slice(3, 6),
      'B2,2026-04-01,Operating,twelve,bad amount', // row 8: does not cast
      ...good.slice(6, 12),
      'B3,2026-04-01,Petty cash,3.00,bad account', // row 15: not accepted
    ]);
    const [record] = await loadFiles(engine, project, [file], DAY);
    assert.deepEqual([record.status, record.reason, record.rowsRead, record.rowsLoaded, record.rowsRejected], ['loaded', '3 rows rejected', 15, 12, 3]);
    assert.deepEqual(await rows(engine, 'select file, source, table_name, day, hash, file_row, reason, row_text from ops.rejected_rows order by file_row'), [
      { file: file.path, source: 'bank', table_name: 'flows', day: DAY, hash: record.hash, file_row: 4, reason: 'flow_id is empty', row_text: ',2026-04-01,Operating,1.00,no id' },
      { file: file.path, source: 'bank', table_name: 'flows', day: DAY, hash: record.hash, file_row: 8, reason: 'amount is not an amount: twelve', row_text: 'B2,2026-04-01,Operating,twelve,bad amount' },
      { file: file.path, source: 'bank', table_name: 'flows', day: DAY, hash: record.hash, file_row: 15, reason: 'account is not an accepted value: Petty cash', row_text: 'B3,2026-04-01,Petty cash,3.00,bad account' },
    ]);
    const loaded = await rows(engine, 'select flow_id, _row, _seq from raw.bank__flows order by _seq');
    assert.deepEqual(loaded.map((r) => r.flow_id), good.map((line) => line.split(',')[0]));
    assert.deepEqual(loaded.map((r) => r._row), [1, 2, 3, 5, 6, 7, 9, 10, 11, 12, 13, 14]);
    assert.deepEqual(loaded.map((r) => r._seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
});

test('a row with several things wrong lists them all', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const good = Array.from({ length: 9 }, (_, i) => `G${i},2026-04-01,Operating,${i}.00,ok`);
    await loadFiles(engine, project, [flows('a', [...good, ',not a day,Offshore,lots,x'])], DAY);
    assert.deepEqual(await rows(engine, 'select file_row, reason from ops.rejected_rows'), [
      { file_row: 10, reason: 'flow_id is empty; flow_date is not a date: not a day; account is not an accepted value: Offshore; amount is not an amount: lots' },
    ]);
  });
});

test('more than a fifth of the rows rejected quarantines the whole file; exactly a fifth does not', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const line = (id: string, amount: string): string => `${id},2026-04-01,Operating,${amount},x`;
    const fifth = flows('fifth', [line('A1', '1.00'), line('A2', '1.00'), line('A3', '1.00'), line('A4', '1.00'), line('A5', 'n/a')]);
    const over = flows('over', [line('B1', '1.00'), line('B2', '1.00'), line('B3', 'n/a'), line('B4', '1.00'), line('B5', '1.00'), line('B6', '1.00'), line('B7', 'n/a'), line('B8', '1.00'), line('B9', '1.00')]);
    const records = await loadFiles(engine, project, [fifth, over], DAY);
    assert.deepEqual([records[0].status, records[0].rowsRead, records[0].rowsLoaded, records[0].rowsRejected], ['loaded', 5, 4, 1]);
    assert.deepEqual([records[1].status, records[1].rowsRead, records[1].rowsLoaded, records[1].rowsRejected], ['quarantined', 9, 0, 2]);
    assert.equal(records[1].reason, '2 of 9 rows rejected, which is more than a fifth. First, row 3: amount is not an amount: n/a');
    // Nothing of the quarantined file is in raw, and its bad rows can still be looked at.
    assert.deepEqual((await rows(engine, 'select flow_id from raw.bank__flows order by _seq')).map((r) => r.flow_id), ['A1', 'A2', 'A3', 'A4']);
    assert.deepEqual(await rows(engine, `select file_row from ops.rejected_rows where file = '${over.path}' order by file_row`), [{ file_row: 3 }, { file_row: 7 }]);

    // A quarantined file that arrives again unchanged is quarantined again, and its bad rows are still listed once.
    const again = await loadFiles(engine, project, [over], addDays(DAY, 1));
    assert.equal(again[0].status, 'quarantined');
    assert.equal((await rows(engine, `select count(*) as n from ops.rejected_rows where file = '${over.path}'`))[0].n, 2);
  });
});

test('a file for a table with no contract is quarantined', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const file = landing('bank', 'fees', 'a', ['fee_id,amount', 'X1,2.00']);
    const [record] = await loadFiles(engine, project, [file], DAY);
    assert.deepEqual([record.status, record.reason, record.rowsRead, record.rowsLoaded], ['quarantined', 'no contract for this table', 0, 0]);
    assert.deepEqual(await rows(engine, 'select status, reason, table_name from ops.load_log'), [{ status: 'quarantined', reason: 'no contract for this table', table_name: 'fees' }]);
  });
});

test('a file that cannot be read is quarantined, not thrown', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const cases: [LandingFile, RegExp][] = [
      [{ ...flows('empty', []), text: '' }, /^the file is empty$/],
      [{ ...flows('blank', []), text: '\n\n' }, /^the file is empty$/],
      [flows('ragged', ['F1,2026-04-01,Operating,1.00,x,extra,fields']), /^the file could not be read: .*Line: 2 .*Expected Number of Columns: 5 Found: 6$/],
      [{ ...flows('quote', []), text: '"flow_id,flow_date\nF1,2026-04-01\n' }, /^not a readable CSV: /],
      [flows('twice', ['F1,2026-04-01,Operating,1.00,2.00'], 'flow_id,flow_date,account,amount,amount'), /^column appears twice in the header: amount$/],
    ];
    for (const [file, reason] of cases) {
      const [record] = await loadFiles(engine, project, [file], DAY);
      assert.equal(record.status, 'quarantined', file.path);
      assert.match(record.reason, reason, file.path);
    }
    assert.equal((await rows(engine, 'select count(*) as n from raw.bank__flows'))[0].n, 0);
  });
});

test('a file with a header and no rows loads as nothing', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const [record] = await loadFiles(engine, project, [flows('none', [])], DAY);
    assert.deepEqual([record.status, record.rowsRead, record.rowsLoaded, record.rowsRejected], ['loaded', 0, 0, 0]);
  });
});

test('awkward text survives: commas, quotes, line breaks, SQL in a value', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const memo = `He said "no", then\nleft; drop table raw.bank__flows; -- 'x'`;
    const file = flows('a', [`F1,2026-04-01,Operating,1.00,"${memo.replace(/"/g, '""')}"`, `"F'2",2026-04-01,Operating,2.00,  padded  `]);
    const [record] = await loadFiles(engine, project, [file], DAY);
    assert.equal(record.status, 'loaded');
    assert.deepEqual(await rows(engine, 'select flow_id, memo from raw.bank__flows order by _seq'), [
      { flow_id: 'F1', memo },
      { flow_id: "F'2", memo: '  padded  ' },
    ]);
  });
});

test('files are handled by source, table and path, whatever order they are given in', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const files = [
      landing('stock', 'levels', 'b', ['snapshot_date,product_id,on_hand', '2026-04-01,P001,5']),
      landing('shop', 'products', 'a', ['product_id,product_name,category,unit_cost', 'P001,Thing,Paint,1.00']),
      flows('z', ['F2,2026-04-01,Operating,1.00,x']),
      landing('stock', 'levels', 'a', ['snapshot_date,product_id,on_hand', '2026-04-01,P002,6']),
      flows('y', ['F1,2026-04-01,Operating,1.00,x']),
    ];
    const records = await loadFiles(engine, project, files, DAY);
    assert.deepEqual(records.map((r) => r.file), [
      'landing/bank/flows/y.csv',
      'landing/bank/flows/z.csv',
      'landing/shop/products/a.csv',
      'landing/stock/levels/a.csv',
      'landing/stock/levels/b.csv',
    ]);
    assert.deepEqual((await rows(engine, 'select file from ops.load_log order by seq')).map((r) => r.file), records.map((r) => r.file));
    assert.deepEqual((await rows(engine, 'select flow_id from raw.bank__flows order by _seq')).map((r) => r.flow_id), ['F1', 'F2']);
  });
});

test('loading the same files twice changes nothing the second time', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    const files = [
      flows('good', ['F1,2026-04-01,Operating,1.00,x', 'F2,2026-04-01,Operating,2.00,y']),
      flows('some-bad', ['F3,2026-04-01,Operating,1.00,x', 'F4,2026-04-01,Operating,1.00,x', 'F5,2026-04-01,Operating,1.00,x', 'F6,2026-04-01,Operating,1.00,x', 'F7,2026-04-01,Operating,1.00,x', 'F8,2026-04-01,Nowhere,1.00,x']),
      flows('all-bad', ['F9,2026-04-01,Operating,x,x']),
      landing('bank', 'fees', 'a', ['fee_id', 'X1']),
    ];
    const first = await loadFiles(engine, project, files, DAY);
    assert.deepEqual(first.map((r) => r.status), ['quarantined', 'quarantined', 'loaded', 'loaded']);
    const before = [await rows(engine, 'select * from raw.bank__flows order by _seq'), await rows(engine, 'select * from ops.rejected_rows order by file, file_row')];
    const second = await loadFiles(engine, project, files, DAY);
    assert.deepEqual(second.map((r) => r.status), ['quarantined', 'quarantined', 'skipped', 'skipped']);
    const after = [await rows(engine, 'select * from raw.bank__flows order by _seq'), await rows(engine, 'select * from ops.rejected_rows order by file, file_row')];
    assert.deepEqual(after, before);
    assert.equal(before[0].length, 7);
    // Every arrival is in the log, the second time too.
    assert.equal((await rows(engine, 'select count(*) as n from ops.load_log'))[0].n, 8);
  });
});

test('a load day that is not a day is refused', async () => {
  const project = fixtureProject();
  await withEngine(project, async (engine) => {
    await assert.rejects(loadFiles(engine, project, [], '2026-02-30'), /The load day "2026-02-30" is not a day/);
  });
});

// ------------------------------------------------------------------------------------------------ types

test('every type is checked on the way in, and an empty field is NULL whatever the type', async () => {
  const types = contract('types', 'append', ['id'], [
    { name: 'id', type: 'VARCHAR' },
    { name: 'n', type: 'BIGINT' },
    { name: 'x', type: 'DOUBLE' },
    { name: 'amount', type: 'DECIMAL(18,2)' },
    { name: 'd', type: 'DATE' },
    { name: 'ts', type: 'TIMESTAMP' },
    { name: 'ok', type: 'BOOLEAN' },
    { name: 'note', type: 'VARCHAR' },
  ]);
  const project = projectWith([types]);
  await withEngine(project, async (engine) => {
    const header = 'id,n,x,amount,d,ts,ok,note';
    // Twenty good rows first, so the bad ones stay under a fifth.
    const filler = Array.from({ length: 60 }, (_, i) => `ok${i},${i},0.5,1.00,2026-01-01,2026-01-01 00:00:00,true,`);
    const good = ['g1,42,1.5,12.34,2026-04-01,2026-04-01 13:45:10,true,hello', 'g2,-7,-2e3,-0.5,2024-02-29,2026-04-01T00:00:00,false,""', 'g3,,,,,,,', 'g4,12.0,7,1.005,2026-4-1,2026-04-01,1,x'];
    const bad: [string, string][] = [
      ['b1,1.5,,,,,,', 'n is not a whole number: 1.5'],
      ['b2,nine,,,,,,', 'n is not a whole number: nine'],
      ['b3,9007199254740993,,,,,,', 'n is not a whole number: 9007199254740993'],
      ['b4,,inf,,,,,', 'x is not a number: inf'],
      ['b5,,nan,,,,,', 'x is not a number: nan'],
      ['b6,,1 000,,,,,', 'x is not a number: 1 000'],
      ['b7,,,12.3.4,,,,', 'amount is not an amount: 12.3.4'],
      ['b8,,,99999999999999999.00,,,,', 'amount is not an amount: 99999999999999999.00'],
      ['b9,,,,31/12/2025,,,', 'd is not a date: 31/12/2025'],
      ['b10,,,,2026-02-30,,,', 'd is not a date: 2026-02-30'],
      ['b11,,,,infinity,,,', 'd is not a date: infinity'],
      ['b12,,,,,yesterday,,', 'ts is not a date and time: yesterday'],
      ['b13,,,,,,maybe,', 'ok is not true or false: maybe'],
    ];
    const file = landing('t', 'types', 'a', [header, ...filler, ...good, ...bad.map((b) => b[0])]);
    const [record] = await loadFiles(engine, project, [file], DAY);
    assert.deepEqual([record.status, record.rowsRead, record.rowsLoaded, record.rowsRejected], ['loaded', 77, 64, 13]);
    assert.deepEqual(
      await rows(engine, 'select row_text, reason from ops.rejected_rows order by file_row'),
      bad.map(([line, reason]) => ({ row_text: line, reason })),
    );
    assert.deepEqual(await rows(engine, "select id, n, x, amount, d, ts, ok, note from raw.t__types where id like 'g%' order by _seq"), [
      { id: 'g1', n: 42, x: 1.5, amount: 12.34, d: '2026-04-01', ts: '2026-04-01 13:45:10', ok: true, note: 'hello' },
      { id: 'g2', n: -7, x: -2000, amount: -0.5, d: '2024-02-29', ts: '2026-04-01 00:00:00', ok: false, note: null },
      { id: 'g3', n: null, x: null, amount: null, d: null, ts: null, ok: null, note: null },
      { id: 'g4', n: 12, x: 7, amount: 1.01, d: '2026-04-01', ts: '2026-04-01 00:00:00', ok: true, note: 'x' },
    ]);
  });
});

// ------------------------------------------------------------------------------------------------ the src views

const MODE_COLUMNS: ContractColumn[] = [
  { name: 'id', type: 'VARCHAR', required: true },
  { name: 'v', type: 'BIGINT' },
];

test('src view of an upsert table: the latest row for each key', async () => {
  const project = projectWith([contract('up', 'upsert', ['id'], MODE_COLUMNS)]);
  await withEngine(project, async (engine) => {
    await loadFiles(engine, project, [landing('t', 'up', 'd1', ['id,v', 'a,1', 'b,1', 'a,2'])], '2026-04-01');
    assert.deepEqual(await rows(engine, 'select id, v from src.t__up order by id'), [{ id: 'a', v: 2 }, { id: 'b', v: 1 }]);
    await loadFiles(engine, project, [landing('t', 'up', 'd2', ['id,v', 'b,5', 'c,9'])], '2026-04-02');
    assert.deepEqual(await rows(engine, 'select id, v from src.t__up order by id'), [{ id: 'a', v: 2 }, { id: 'b', v: 5 }, { id: 'c', v: 9 }]);
    assert.equal((await rows(engine, 'select count(*) as n from raw.t__up'))[0].n, 5, 'raw keeps every row');
  });
});

test('src view of an append table: the first row for each key', async () => {
  const project = projectWith([contract('app', 'append', ['id'], MODE_COLUMNS)]);
  await withEngine(project, async (engine) => {
    await loadFiles(engine, project, [landing('t', 'app', 'd1', ['id,v', 'a,1', 'b,1', 'a,2'])], '2026-04-01');
    await loadFiles(engine, project, [landing('t', 'app', 'd2', ['id,v', 'b,5', 'c,9'])], '2026-04-02');
    assert.deepEqual(await rows(engine, 'select id, v from src.t__app order by id'), [{ id: 'a', v: 1 }, { id: 'b', v: 1 }, { id: 'c', v: 9 }]);
    assert.equal((await rows(engine, 'select count(*) as n from raw.t__app'))[0].n, 5);
  });
});

test('src view of a snapshot table: the rows of the latest day, and a table can go back to how it was', async () => {
  const project = projectWith([contract('snap', 'snapshot', ['id'], MODE_COLUMNS)]);
  await withEngine(project, async (engine) => {
    const first = ['id,v', 'a,1', 'b,1'];
    const second = ['id,v', 'a,2', 'c,2'];
    const view = (): Promise<Row[]> => rows(engine, 'select id, v from src.t__snap order by id');

    await loadFiles(engine, project, [landing('t', 'snap', 'w1', first)], '2026-04-06');
    assert.deepEqual(await view(), [{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
    await loadFiles(engine, project, [landing('t', 'snap', 'w2', second)], '2026-04-13');
    assert.deepEqual(await view(), [{ id: 'a', v: 2 }, { id: 'c', v: 2 }], 'b is gone: it was not in the latest file');

    // The same list again the week after: nothing new to load, and the view stands.
    const same = await loadFiles(engine, project, [landing('t', 'snap', 'w3', second)], '2026-04-20');
    assert.equal(same[0].status, 'skipped');
    assert.deepEqual(await view(), [{ id: 'a', v: 2 }, { id: 'c', v: 2 }]);

    // The table goes back to exactly the first list. That is a change, so it loads.
    const back = await loadFiles(engine, project, [landing('t', 'snap', 'w4', first)], '2026-04-27');
    assert.equal(back[0].status, 'loaded');
    assert.deepEqual(await view(), [{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);

    // An old file sent again for its own day is still a repeat.
    const old = await loadFiles(engine, project, [landing('t', 'snap', 'w2', second)], '2026-04-13');
    assert.equal(old[0].status, 'skipped');
    assert.deepEqual(await view(), [{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
  });
});

test('for upsert and append tables a file seen before is a repeat on any later day, even after other files', async () => {
  const project = projectWith([contract('up', 'upsert', ['id'], MODE_COLUMNS), contract('app', 'append', ['id'], MODE_COLUMNS)]);
  await withEngine(project, async (engine) => {
    for (const table of ['up', 'app']) {
      const first = landing('t', table, 'd1', ['id,v', 'a,1']);
      const second = landing('t', table, 'd2', ['id,v', 'a,2']);
      await loadFiles(engine, project, [first], '2026-04-01');
      await loadFiles(engine, project, [second], '2026-04-02');
      // The first file turns up again two days later, under a new name. It is stale, not news.
      const [late] = await loadFiles(engine, project, [{ ...first, path: `landing/t/${table}/d3.csv` }], '2026-04-03');
      assert.deepEqual([late.status, late.reason], ['skipped', 'same file already loaded'], table);
      assert.equal((await rows(engine, `select count(*) as n from raw.t__${table}`))[0].n, 2, table);
    }
    assert.deepEqual(await rows(engine, 'select id, v from src.t__up'), [{ id: 'a', v: 2 }]);
    assert.deepEqual(await rows(engine, 'select id, v from src.t__app'), [{ id: 'a', v: 1 }]);
  });
});

test('a key column must be filled and present even when the contract does not mark it required', async () => {
  const loose = contract('loose', 'upsert', ['id', 'part'], [{ name: 'id', type: 'VARCHAR' }, { name: 'part', type: 'BIGINT' }, { name: 'v', type: 'BIGINT' }]);
  const project = projectWith([loose]);
  await withEngine(project, async (engine) => {
    const good = Array.from({ length: 10 }, (_, i) => `k${i},1,${i}`);
    const [record] = await loadFiles(engine, project, [landing('t', 'loose', 'a', ['id,part,v', ...good, ',1,5', 'x,,6', 'y,2,'])], DAY);
    assert.deepEqual([record.status, record.rowsLoaded, record.rowsRejected], ['loaded', 11, 2]);
    assert.deepEqual(await rows(engine, 'select file_row, reason from ops.rejected_rows order by file_row'), [
      { file_row: 11, reason: 'id is empty' },
      { file_row: 12, reason: 'part is empty' },
    ]);
    const [noKey] = await loadFiles(engine, project, [landing('t', 'loose', 'b', ['id,v', 'k1,1'])], DAY);
    assert.deepEqual([noKey.status, noKey.reason], ['quarantined', 'required column missing: part']);
  });
});

// ------------------------------------------------------------------------------------------------ headline

// A second, slow way to work out what loading should do: plain TypeScript over the parsed files, with no SQL.
// It knows the rules (which files are repeats, which rows break the contract, the fifth, the three modes) and
// nothing about how ingest.ts carries them out.
interface Shadow {
  contract: SourceContract;
  rows: { values: (string | null)[]; day: string; seq: number }[];
  loaded: { hash: string; day: string }[];
}

interface Expected {
  file: string;
  status: LoadRecord['status'];
  rowsLoaded: number;
  rowsRejected: number;
  rejected: number[];
  hash: string;
}

function fieldFits(column: ContractColumn, text: string): boolean {
  if (column.accepted !== undefined && !column.accepted.includes(text)) return false;
  switch (column.type) {
    case 'BIGINT':
      return /^-?\d+$/.test(text);
    case 'DECIMAL(18,2)':
      return /^-?\d+(\.\d\d?)?$/.test(text);
    case 'DATE':
      return isDay(text);
    case 'VARCHAR':
      return true;
    default:
      throw new Error(`the shadow loader does not know ${column.type}`);
  }
}

function shadowLoad(state: Map<string, Shadow>, project: Project, files: LandingFile[], day: string): Expected[] {
  const order = [...files].sort((a, b) => (a.source !== b.source ? (a.source < b.source ? -1 : 1) : a.table !== b.table ? (a.table < b.table ? -1 : 1) : a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const out: Expected[] = [];
  for (const file of order) {
    const hash = hashText(file.text);
    const result: Expected = { file: file.path, status: 'quarantined', rowsLoaded: 0, rowsRejected: 0, rejected: [], hash };
    out.push(result);
    const name = `${file.source}.${file.table}`;
    const found = project.contracts.find((c) => `${c.source}.${c.table}` === name);
    if (found === undefined) continue;
    if (!state.has(name)) state.set(name, { contract: found, rows: [], loaded: [] });
    const shadow = state.get(name) as Shadow;

    const repeat =
      found.mode === 'snapshot'
        ? shadow.loaded.some((l) => l.hash === hash && l.day === day) || (shadow.loaded.length > 0 && shadow.loaded[shadow.loaded.length - 1].hash === hash)
        : shadow.loaded.some((l) => l.hash === hash);
    if (repeat) {
      result.status = 'skipped';
      continue;
    }

    const parsed = parseCsv(file.text);
    const at = found.columns.map((c) => parsed.columns.indexOf(c.name));
    const mustFill = found.columns.map((c) => c.required === true || found.key.includes(c.name));
    if (found.columns.some((_, i) => mustFill[i] && at[i] === -1)) continue;

    const good: (string | null)[][] = [];
    parsed.rows.forEach((row, r) => {
      const values = found.columns.map((_, i) => (at[i] === -1 || row[at[i]] === '' ? null : row[at[i]]));
      const fine = found.columns.every((c, i) => (values[i] === null ? !mustFill[i] : fieldFits(c, values[i] as string)));
      if (fine) good.push(values);
      else result.rejected.push(r + 1);
    });
    result.rowsRejected = result.rejected.length;
    if (result.rejected.length * 5 > parsed.rows.length) continue;

    result.status = 'loaded';
    result.rowsLoaded = good.length;
    for (const values of good) shadow.rows.push({ values, day, seq: shadow.rows.length + 1 });
    shadow.loaded.push({ hash, day });
  }
  return out;
}

/** What the src view should hold, ordered by key. */
function shadowView(shadow: Shadow): Value[][] {
  const { contract: c } = shadow;
  const keyAt = c.key.map((k) => c.columns.findIndex((col) => col.name === k));
  const keyOf = (values: (string | null)[]): string => keyAt.map((i) => values[i]).join('\u0000');
  let candidates = shadow.rows;
  if (c.mode === 'snapshot') {
    const latest = candidates.reduce((max, r) => (r.day > max ? r.day : max), '');
    candidates = candidates.filter((r) => r.day === latest);
  }
  const kept = new Map<string, (string | null)[]>();
  for (const row of candidates) {
    const key = keyOf(row.values);
    if (c.mode === 'append' ? !kept.has(key) : true) kept.set(key, row.values);
  }
  return [...kept.entries()]
    .sort((a, b) => {
      for (const i of keyAt) {
        const x = a[1][i] as string;
        const y = b[1][i] as string;
        if (x !== y) return x < y ? -1 : 1;
      }
      return 0;
    })
    .map(([, values]) => values.map((v, i) => (v === null ? null : c.columns[i].type === 'BIGINT' || c.columns[i].type === 'DECIMAL(18,2)' ? Number(v) : v)));
}

function randomFaults(random: () => number, project: Project, files: LandingFile[]): Fault[] {
  const faults: Fault[] = [];
  const roll = random();
  const count = files.length === 0 || roll < 0.3 ? 0 : roll < 0.7 ? 1 : 2;
  for (let i = 0; i < count; i++) {
    const file = files[Math.floor(random() * files.length)];
    const found = project.contracts.find((c) => c.source === file.source && c.table === file.table) as SourceContract;
    const column = found.columns[Math.floor(random() * found.columns.length)].name;
    const target = { source: file.source, table: file.table };
    const kind = Math.floor(random() * 5);
    if (kind === 0) faults.push({ kind: 'duplicate', ...target });
    else if (kind === 1) faults.push({ kind: 'missing', ...target });
    else if (kind === 2) faults.push({ kind: 'rename_column', ...target, column, to: `${column}_v2` });
    else if (kind === 3) faults.push({ kind: 'drop_column', ...target, column });
    else faults.push({ kind: 'bad_values', ...target, column, share: [0.02, 0.1, 0.2, 0.25, 0.6][Math.floor(random() * 5)] });
  }
  return faults;
}

async function dumpRaw(engine: Engine, project: Project): Promise<string> {
  const parts: string[] = [];
  for (const c of project.contracts) parts.push(JSON.stringify(await rows(engine, `select * from ${rawTable(c)} order by _seq`)));
  parts.push(JSON.stringify(await rows(engine, 'select * from ops.rejected_rows order by file, hash, file_row')));
  return parts.join('\n');
}

test('headline: random days with random faults load the same as a slow independent loader, and reloading changes nothing', async () => {
  const project = fixtureProject();
  const { today } = project.info.calendar;
  const seen = { loaded: 0, skipped: 0, quarantined: 0, rejectedRows: 0, faults: 0, days: 0 };

  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const random = rng(seed * 7919);
    const source = fixtureSource({ seed, scale: 'small', info: project.info });
    const engine = await warehouse(project);
    try {
      const state = new Map<string, Shadow>();
      const deliveries: { day: string; files: LandingFile[] }[] = [];
      const rejectedByFile = new Map<string, number[]>();

      const deliver = async (day: string, files: LandingFile[], label: string): Promise<void> => {
        const expected = shadowLoad(state, project, files, day);
        const records = await loadFiles(engine, project, files, day);
        assert.deepEqual(
          records.map((r) => [r.file, r.status, r.rowsLoaded, r.rowsRejected, r.hash]),
          expected.map((e) => [e.file, e.status, e.rowsLoaded, e.rowsRejected, e.hash]),
          label,
        );
        for (const e of expected) {
          seen[e.status] += 1;
          if (e.status !== 'skipped' && e.rejected.length > 0) rejectedByFile.set(`${e.file}|${e.hash}`, e.rejected);
        }
        deliveries.push({ day, files });

        // Straight away again: nothing in raw or in the rejected rows may move.
        const before = await dumpRaw(engine, project);
        const again = await loadFiles(engine, project, files, day);
        assert.ok(again.every((r) => r.status !== 'loaded'), `${label}: a file loaded twice`);
        assert.ok((await dumpRaw(engine, project)) === before, `${label}: reloading changed the warehouse`);
      };

      await deliver(today, source.initial(), `seed ${seed}, first export`);

      // A run of later days. Now and then a day is missed altogether, as when the job did not run.
      const length = 8 + Math.floor(random() * 7);
      for (let n = 1; n <= length; n++) {
        const day = addDays(today, n);
        if (random() < 0.12) continue;
        const arrived = source.filesFor(day);
        const faults = randomFaults(random, project, arrived);
        seen.faults += faults.length;
        seen.days += 1;
        await deliver(day, applyFaults(arrived, faults, project), `seed ${seed}, ${day}, faults ${JSON.stringify(faults)}`);
      }

      // Then every delivery once more, in a shuffled order: old files turning up late change nothing either.
      const before = await dumpRaw(engine, project);
      const replay = [...deliveries];
      for (let i = replay.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [replay[i], replay[j]] = [replay[j], replay[i]];
      }
      for (const { day, files } of replay) {
        const again = await loadFiles(engine, project, files, day);
        assert.ok(again.every((r) => r.status !== 'loaded'), `seed ${seed}: a file loaded again on replay of ${day}`);
      }
      assert.ok((await dumpRaw(engine, project)) === before, `seed ${seed}: replaying old files changed the warehouse`);

      // Each src view against the slow loader's idea of the table as it stands.
      for (const c of project.contracts) {
        const shadow = state.get(`${c.source}.${c.table}`);
        assert.ok(shadow, `${c.source}.${c.table} never loaded`);
        const result = await engine.query(`select ${c.columns.map((col) => `"${col.name}"`).join(', ')} from ${srcView(c)} order by ${c.key.map((k) => `"${k}"`).join(', ')}`);
        const actual = result.rows.map((row) => c.columns.map((col) => row[col.name]));
        const expected = shadowView(shadow);
        assert.equal(actual.length, expected.length, `seed ${seed}: rows in ${srcView(c)}`);
        assert.deepEqual(actual, expected, `seed ${seed}: ${srcView(c)}`);
        assert.equal((await rows(engine, `select count(*) as n from ${rawTable(c)}`))[0].n, shadow.rows.length, `seed ${seed}: rows in ${rawTable(c)}`);
      }

      // And the rejected rows, by file and row number.
      const listed = await rows(engine, "select file || '|' || hash as file, file_row from ops.rejected_rows order by 1, 2");
      const wanted = [...rejectedByFile.entries()].flatMap(([file, numbers]) => numbers.map((n) => ({ file, file_row: n })));
      wanted.sort((a, b) => (a.file !== b.file ? (a.file < b.file ? -1 : 1) : a.file_row - b.file_row));
      assert.deepEqual(listed, wanted, `seed ${seed}: rejected rows`);
      seen.rejectedRows += wanted.length;
    } finally {
      await engine.close();
    }
  }

  // The runs above must have met every outcome, or the comparison proves little.
  assert.ok(seen.days >= 40, `only ${seen.days} days`);
  assert.ok(seen.faults >= 30, `only ${seen.faults} faults`);
  assert.ok(seen.loaded >= 150, `only ${seen.loaded} loads`);
  assert.ok(seen.skipped >= 5, `only ${seen.skipped} skips`);
  assert.ok(seen.quarantined >= 10, `only ${seen.quarantined} quarantined`);
  assert.ok(seen.rejectedRows >= 20, `only ${seen.rejectedRows} rejected rows`);
});

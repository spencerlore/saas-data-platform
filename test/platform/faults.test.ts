import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openNodeEngine } from '../../platform/engine-node.ts';
import { applyFaults } from '../../platform/faults.ts';
import { loadFiles, prepareWarehouse } from '../../platform/ingest.ts';
import { loadProject } from '../../platform/project.ts';
import { parseCsv, rng, toCsv } from '../../platform/text.ts';
import type { Fault, LandingFile, Project } from '../../platform/types.ts';
import { fixtureFiles } from './fixture.ts';

const project: Project = loadProject(fixtureFiles());
const DAY = '2026-04-01';

function file(source: string, table: string, columns: string[], rows: (string | null)[][], name = DAY): LandingFile {
  return { path: `landing/${source}/${table}/${name}.csv`, source, table, day: DAY, text: toCsv(columns, rows) };
}

const FLOW_COLUMNS = ['flow_id', 'flow_date', 'account', 'amount', 'memo'];
function flows(count: number): LandingFile {
  return file('bank', 'flows', FLOW_COLUMNS, Array.from({ length: count }, (_, i) => [`F${i + 1}`, DAY, 'Operating', `${i + 1}.50`, i % 3 === 0 ? null : `memo ${i}`]));
}
function levels(): LandingFile {
  return file('stock', 'levels', ['snapshot_date', 'product_id', 'on_hand'], [[DAY, 'P001', '5'], [DAY, 'P002', '7']]);
}

const BANK = { source: 'bank', table: 'flows' };

test('duplicate: the file arrives twice, under two paths, with the same text', () => {
  const input = [flows(3), levels()];
  const out = applyFaults(input, [{ kind: 'duplicate', ...BANK }], project);
  assert.deepEqual(out.map((f) => f.path), ['landing/bank/flows/2026-04-01.csv', 'landing/bank/flows/2026-04-01-copy.csv', 'landing/stock/levels/2026-04-01.csv']);
  assert.equal(out[1].text, out[0].text);
  assert.deepEqual({ ...out[1], path: out[0].path }, out[0]);
  assert.deepEqual(out[2], input[1]);
});

test('duplicate twice: three arrivals, three different paths', () => {
  const out = applyFaults([flows(2)], [{ kind: 'duplicate', ...BANK }, { kind: 'duplicate', ...BANK }], project);
  assert.equal(out.length, 4);
  assert.equal(new Set(out.map((f) => f.path)).size, 4);
  assert.equal(new Set(out.map((f) => f.text)).size, 1);
});

test('missing: the file does not arrive, and the others do', () => {
  const input = [flows(3), levels()];
  assert.deepEqual(applyFaults(input, [{ kind: 'missing', ...BANK }], project), [input[1]]);
});

test('rename_column: the header changes and the data does not', () => {
  const input = flows(4);
  const [out] = applyFaults([input], [{ kind: 'rename_column', ...BANK, column: 'amount', to: 'amount_usd' }], project);
  const before = parseCsv(input.text);
  const after = parseCsv(out.text);
  assert.deepEqual(after.columns, ['flow_id', 'flow_date', 'account', 'amount_usd', 'memo']);
  assert.deepEqual(after.rows, before.rows);
  assert.equal(out.path, input.path);
});

test('drop_column: the column is gone from the header and every row', () => {
  const input = flows(4);
  const [out] = applyFaults([input], [{ kind: 'drop_column', ...BANK, column: 'account' }], project);
  const before = parseCsv(input.text);
  const after = parseCsv(out.text);
  assert.deepEqual(after.columns, ['flow_id', 'flow_date', 'amount', 'memo']);
  assert.deepEqual(after.rows, before.rows.map((row) => [row[0], row[1], row[3], row[4]]));
});

test('bad_values: that share of the rows get a value the column cannot take, and nothing else moves', () => {
  const input = flows(40);
  const [out] = applyFaults([input], [{ kind: 'bad_values', ...BANK, column: 'amount', share: 0.25 }], project);
  const before = parseCsv(input.text).rows;
  const after = parseCsv(out.text).rows;
  assert.equal(after.length, 40);
  const changed = after.map((_, r) => r).filter((r) => after[r].join('|') !== before[r].join('|'));
  assert.equal(changed.length, 10);
  for (const r of changed) {
    assert.equal(after[r][3], 'n/a');
    assert.deepEqual([after[r][0], after[r][1], after[r][2], after[r][4]], [before[r][0], before[r][1], before[r][2], before[r][4]]);
  }
});

test('bad_values: the same file breaks the same way every time, and a different file differently', () => {
  const fault: Fault = { kind: 'bad_values', ...BANK, column: 'amount', share: 0.2 };
  const spoiledRows = (input: LandingFile): number[] =>
    parseCsv(applyFaults([input], [fault], project)[0].text)
      .rows.map((row, r) => (row[3] === 'n/a' ? r : -1))
      .filter((r) => r >= 0);
  const a = spoiledRows(flows(50));
  assert.deepEqual(spoiledRows(flows(50)), a);
  assert.equal(a.length, 10);
  const other = file('bank', 'flows', FLOW_COLUMNS, Array.from({ length: 50 }, (_, i) => [`G${i + 1}`, DAY, 'Savings', `${i}.00`, null]));
  assert.notDeepEqual(spoiledRows(other), a);
});

test('bad_values: the value depends on what the column is', () => {
  const customers = file('shop', 'customers', ['customer_id', 'customer_name', 'segment', 'region', 'signed_up', 'email', 'updated_at'], [['C1', 'A', 'Trade', 'North', DAY, 'a@b.example', DAY]]);
  const orders = file('shop', 'orders', ['order_line_id', 'order_id', 'order_date', 'customer_id', 'product_id', 'quantity', 'unit_price', 'status'], [['L1', 'O1', DAY, 'C1', 'P1', '2', '3.00', 'shipped']]);
  const spoil = (input: LandingFile, column: string): string => {
    const [out] = applyFaults([input], [{ kind: 'bad_values', source: input.source, table: input.table, column, share: 1 }], project);
    const parsed = parseCsv(out.text);
    return parsed.rows[0][parsed.columns.indexOf(column)];
  };
  assert.equal(spoil(orders, 'quantity'), 'n/a');
  assert.equal(spoil(orders, 'unit_price'), 'n/a');
  assert.equal(spoil(orders, 'order_date'), '00/00/0000');
  assert.equal(spoil(orders, 'status'), '???');
  assert.equal(spoil(customers, 'segment'), '???');
  // Free text has no value that cannot load, so it is blanked.
  assert.equal(spoil(customers, 'customer_name'), '');
  assert.equal(spoil(customers, 'email'), '');
});

test('bad_values: at least one row when the share is above zero, none when it is zero, all when it is one', () => {
  const count = (rows: number, share: number): number =>
    parseCsv(applyFaults([flows(rows)], [{ kind: 'bad_values', ...BANK, column: 'amount', share }], project)[0].text).rows.filter((row) => row[3] === 'n/a').length;
  assert.equal(count(30, 0.001), 1);
  assert.equal(count(30, 0), 0);
  assert.equal(count(30, 1), 30);
  assert.equal(count(30, 0.5), 15);
  assert.equal(count(0, 0.5), 0);
});

test('a share that is not between 0 and 1 is refused', () => {
  for (const share of [-0.1, 1.5, Number.NaN]) {
    assert.throws(() => applyFaults([flows(3)], [{ kind: 'bad_values', ...BANK, column: 'amount', share }], project), /share between 0 and 1/);
  }
});

test('a fault for a table with no file, or a column the file does not have, changes nothing', () => {
  const input = [flows(3)];
  const faults: Fault[] = [
    { kind: 'missing', source: 'stock', table: 'levels' },
    { kind: 'duplicate', source: 'shop', table: 'orders' },
    { kind: 'rename_column', ...BANK, column: 'currency', to: 'ccy' },
    { kind: 'drop_column', ...BANK, column: 'currency' },
    { kind: 'bad_values', ...BANK, column: 'currency', share: 0.5 },
  ];
  assert.deepEqual(applyFaults(input, faults, project), input);
  assert.deepEqual(applyFaults(input, [], project), input);
});

test('the list given is not changed', () => {
  const input = [flows(5), levels()];
  const copy = JSON.parse(JSON.stringify(input));
  const out = applyFaults(input, [{ kind: 'bad_values', ...BANK, column: 'amount', share: 1 }, { kind: 'missing', source: 'stock', table: 'levels' }], project);
  assert.deepEqual(input, copy);
  assert.notEqual(out[0], input[0]);
});

test('faults apply in the order given', () => {
  const input = [flows(10)];
  const renameThenSpoil = applyFaults(input, [{ kind: 'rename_column', ...BANK, column: 'amount', to: 'value' }, { kind: 'bad_values', ...BANK, column: 'amount', share: 1 }], project);
  assert.ok(!renameThenSpoil[0].text.includes('n/a'), 'the column was already renamed, so there was nothing called amount to spoil');
  const spoilThenRename = applyFaults(input, [{ kind: 'bad_values', ...BANK, column: 'amount', share: 1 }, { kind: 'rename_column', ...BANK, column: 'amount', to: 'value' }], project);
  assert.equal(parseCsv(spoilThenRename[0].text).rows.filter((row) => row[3] === 'n/a').length, 10);
  const duplicateThenMissing = applyFaults(input, [{ kind: 'duplicate', ...BANK }, { kind: 'missing', ...BANK }], project);
  assert.deepEqual(duplicateThenMissing, []);
});

test('the loader meets each fault as the real thing', async () => {
  const engine = await openNodeEngine();
  try {
    await prepareWarehouse(engine, project);
    const load = async (name: string, faults: Fault[], rows = 20) => {
      const input = { ...flows(rows), path: `landing/bank/flows/${name}.csv`, text: flows(rows).text.replace(/F(\d+),/g, `${name}$1,`) };
      return loadFiles(engine, project, applyFaults([input], faults, project), DAY);
    };
    const summary = (records: { status: string; rowsLoaded: number; rowsRejected: number; reason: string }[]) => records.map((r) => [r.status, r.rowsLoaded, r.rowsRejected, r.reason]);

    assert.deepEqual(summary(await load('clean', [])), [['loaded', 20, 0, '']]);
    assert.deepEqual(summary(await load('dup', [{ kind: 'duplicate', ...BANK }])), [
      ['loaded', 20, 0, ''],
      ['skipped', 0, 0, 'same file already loaded'],
    ]);
    assert.deepEqual(summary(await load('gone', [{ kind: 'missing', ...BANK }])), []);
    assert.deepEqual(summary(await load('renamed', [{ kind: 'rename_column', ...BANK, column: 'amount', to: 'amount_usd' }])), [
      ['quarantined', 0, 0, 'required column missing: amount (the file has a column the contract does not know: amount_usd)'],
    ]);
    assert.deepEqual(summary(await load('nomemo', [{ kind: 'drop_column', ...BANK, column: 'memo' }])), [['loaded', 20, 0, 'optional column missing, loaded as null: memo']]);
    assert.deepEqual(summary(await load('nokey', [{ kind: 'drop_column', ...BANK, column: 'flow_id' }])), [['quarantined', 0, 0, 'required column missing: flow_id']]);
    assert.deepEqual(summary(await load('few', [{ kind: 'bad_values', ...BANK, column: 'amount', share: 0.1 }])), [['loaded', 18, 2, '2 rows rejected']]);
    const many = await load('many', [{ kind: 'bad_values', ...BANK, column: 'flow_date', share: 0.5 }]);
    assert.deepEqual([many[0].status, many[0].rowsLoaded, many[0].rowsRejected], ['quarantined', 0, 10]);
    assert.match(many[0].reason, /^10 of 20 rows rejected, which is more than a fifth\. First, row \d+: flow_date is not a date: 00\/00\/0000$/);
    assert.deepEqual(summary(await load('blankmemo', [{ kind: 'bad_values', ...BANK, column: 'memo', share: 1 }])), [['loaded', 20, 0, '']]);
  } finally {
    await engine.close();
  }
});

// ------------------------------------------------------------------------------------------------ headline

test('headline: on random files, each fault does exactly what it says and nothing more', () => {
  const random = rng(4242);
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
  const AWKWARD = ['plain', 'with, comma', 'with "quotes"', 'two\nlines', ' spaced ', "it's", '-12.50', '2026-04-01', 'é and 中', ';--', 'n/a'];
  const tables = project.contracts.map((c) => ({ source: c.source, table: c.table, columns: c.columns.map((col) => col.name) }));

  for (let round = 0; round < 400; round++) {
    // A day's files: some of the tables, each with a few random rows. Fields are never empty, so a blanked
    // field can be told from one that was there.
    const files: LandingFile[] = [];
    for (const t of tables) {
      if (random() < 0.3) continue;
      const rows = Array.from({ length: Math.floor(random() * 30) }, () => t.columns.map(() => pick(AWKWARD)));
      files.push(file(t.source, t.table, t.columns, rows));
    }
    const target = pick(tables);
    const column = pick(target.columns);
    const share = pick([0, 0.01, 0.1, 0.33, 0.5, 0.99, 1]);
    const fault = pick<Fault>([
      { kind: 'duplicate', source: target.source, table: target.table },
      { kind: 'missing', source: target.source, table: target.table },
      { kind: 'rename_column', source: target.source, table: target.table, column, to: 'renamed' },
      { kind: 'drop_column', source: target.source, table: target.table, column },
      { kind: 'bad_values', source: target.source, table: target.table, column, share },
    ]);
    const label = `round ${round}: ${JSON.stringify(fault)}`;
    const out = applyFaults(files, [fault], project);
    const hit = (f: LandingFile): boolean => f.source === target.source && f.table === target.table;

    // Files of other tables come through untouched and in place.
    assert.deepEqual(out.filter((f) => !hit(f)), files.filter((f) => !hit(f)), label);
    const before = files.find(hit);
    const after = out.filter(hit);
    if (before === undefined) {
      assert.equal(after.length, 0, label);
      continue;
    }
    const was = parseCsv(before.text);
    const at = was.columns.indexOf(column);

    if (fault.kind === 'missing') {
      assert.equal(after.length, 0, label);
    } else if (fault.kind === 'duplicate') {
      assert.equal(after.length, 2, label);
      assert.deepEqual(after[0], before, label);
      assert.equal(after[1].text, before.text, label);
      assert.notEqual(after[1].path, before.path, label);
      assert.ok(after[1].path.startsWith(`landing/${target.source}/${target.table}/`) && after[1].path.endsWith('.csv'), label);
    } else {
      assert.equal(after.length, 1, label);
      assert.equal(after[0].path, before.path, label);
      const now = parseCsv(after[0].text);
      if (fault.kind === 'rename_column') {
        assert.deepEqual(now.columns, was.columns.map((name, i) => (i === at ? 'renamed' : name)), label);
        assert.deepEqual(now.rows, was.rows, label);
      } else if (fault.kind === 'drop_column') {
        assert.deepEqual(now.columns, was.columns.filter((_, i) => i !== at), label);
        assert.deepEqual(now.rows, was.rows.map((row) => row.filter((_, i) => i !== at)), label);
      } else {
        assert.deepEqual(now.columns, was.columns, label);
        assert.equal(now.rows.length, was.rows.length, label);
        const wanted = share === 0 ? 0 : Math.min(was.rows.length, Math.max(1, Math.round(share * was.rows.length)));
        let spoiled = 0;
        const values = new Set<string>();
        now.rows.forEach((row, r) => {
          row.forEach((value, c) => {
            if (c !== at) assert.equal(value, was.rows[r][c], label);
          });
          // 'n/a' is one of the awkward values, so count by position: a spoiled field is one that changed,
          // or one that already held the bad value.
          if (row[at] !== was.rows[r][at]) {
            spoiled += 1;
            values.add(row[at]);
          }
        });
        const alreadyBad = was.rows.filter((row) => values.has(row[at])).length;
        assert.ok(spoiled <= wanted && spoiled + alreadyBad >= wanted, `${label}: ${spoiled} changed, ${alreadyBad} already bad, ${wanted} wanted`);
        assert.ok(values.size <= 1, `${label}: one bad value per column`);
      }
    }
  }
});

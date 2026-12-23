// The test project itself: that its generator is repeatable and plants the mess it says it does, and that
// its models turn that mess into exactly the tables the semantic model expects.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadFiles } from '../../platform/ingest.ts';
import { buildModels, runTests } from '../../platform/models.ts';
import { loadProject } from '../../platform/project.ts';
import { addDays, parseCsv, weekday } from '../../platform/text.ts';
import type { LandingFile, SourceWorld } from '../../platform/types.ts';
import { fixtureFiles, fixtureSource, startedFixture } from './fixture.ts';

const project = loadProject(fixtureFiles());
const { start, today, end } = project.info.calendar;
const world = (seed = project.info.seed): SourceWorld => fixtureSource({ seed, scale: 'small', info: project.info });

function table(file: LandingFile | undefined): { columns: string[]; rows: Record<string, string>[] } {
  assert.ok(file, 'the file is not there');
  const parsed = parseCsv(file.text);
  return { columns: parsed.columns, rows: parsed.rows.map((row) => Object.fromEntries(parsed.columns.map((c, i) => [c, row[i]]))) };
}
const find = (files: LandingFile[], name: string): LandingFile | undefined => files.find((f) => `${f.source}.${f.table}` === name);
const laterDays = (): string[] => {
  const days: string[] = [];
  for (let day = addDays(today, 1); day <= end; day = addDays(day, 1)) days.push(day);
  return days;
};

// ------------------------------------------------------------------------------------------------ the generator

test('fixtureFiles reads every project file under test/fixture, by its path from there', () => {
  const files = fixtureFiles();
  for (const path of ['project.json', 'semantic/model.json', 'models/tests.json', 'models/core/dim_customer.sql', 'models/tests/stock_has_every_day.sql', 'sources/contracts/shop.orders.json']) {
    assert.equal(typeof files[path], 'string', path);
  }
  assert.ok(Object.keys(files).every((path) => /\.(json|md|sql)$/.test(path) && !path.includes('\\') && !path.startsWith('/')));
  assert.equal(files['sources/generate.ts'], undefined);
});

test('the same seed gives the same files, in any order of asking; another seed gives others', () => {
  const a = world();
  const b = world();
  assert.deepEqual(a.initial(), b.initial());
  const days = laterDays();
  const forwards = days.map((day) => a.filesFor(day));
  const backwards = [...days].reverse().map((day) => b.filesFor(day)).reverse();
  assert.deepEqual(forwards, backwards);
  assert.deepEqual(a.initial(), b.initial(), 'asking for later days does not disturb the first export');
  assert.notDeepEqual(world(8).initial().map((f) => f.text), a.initial().map((f) => f.text));
});

test('the first export is one file per source table, shaped as its contract says', () => {
  const files = world().initial();
  assert.deepEqual(files.map((f) => `${f.source}.${f.table}`), project.contracts.map((c) => `${c.source}.${c.table}`));
  for (const file of files) {
    const contract = project.contracts.find((c) => c.source === file.source && c.table === file.table);
    assert.deepEqual(parseCsv(file.text).columns, contract?.columns.map((c) => c.name), file.path);
    assert.equal(file.path, `landing/${file.source}/${file.table}/history-to-${today}.csv`);
    assert.equal(file.day, today);
    assert.ok(file.text.endsWith('\n') && !file.text.includes('\r'));
  }
});

test('the small business is the size the tests are written for', () => {
  const files = world().initial();
  const customers = new Set(table(find(files, 'shop.customers')).rows.map((r) => r.customer_id));
  const products = table(find(files, 'shop.products')).rows;
  const lines = new Set(table(find(files, 'shop.orders')).rows.map((r) => r.order_line_id));
  assert.ok(customers.size >= 54 && customers.size <= 66, `${customers.size} customers`);
  assert.equal(products.length, 24);
  assert.deepEqual([...new Set(products.map((p) => p.category))].sort(), ['Electrical', 'Fixings', 'Hand tools', 'Paint']);
  assert.ok(lines.size >= 5400 && lines.size <= 6600, `${lines.size} order lines`);
  const flows = table(find(files, 'bank.flows')).rows;
  assert.deepEqual([...new Set(flows.map((f) => f.account))].sort(), ['Operating', 'Savings', 'Tax reserve']);
  assert.ok(flows.some((f) => Number(f.amount) < 0) && flows.some((f) => Number(f.amount) > 0));
});

test('history runs from the first day of the calendar to today and no further', () => {
  const files = world().initial();
  const orderDays = table(find(files, 'shop.orders')).rows.map((r) => r.order_date).sort();
  assert.equal(orderDays[0], start);
  assert.equal(orderDays[orderDays.length - 1], today);
  const stockDays = table(find(files, 'stock.levels')).rows.map((r) => r.snapshot_date);
  assert.equal(stockDays.filter((d) => d === start).length, 24, 'the first count covers every product');
  assert.ok(stockDays.every((d) => d >= start && d <= today));
  assert.ok(table(find(files, 'bank.flows')).rows.every((r) => r.flow_date >= start && r.flow_date <= today));
});

test('the planted mess is there', () => {
  const source = world();
  const files = source.initial();

  // A customer sent several times, and names with a stray space.
  const customers = table(find(files, 'shop.customers')).rows;
  const timesSent = new Map<string, number>();
  for (const row of customers) timesSent.set(row.customer_id, (timesSent.get(row.customer_id) ?? 0) + 1);
  assert.ok((timesSent.get('C0003') ?? 0) >= 3, 'C0003 is sent at least three times before today');
  assert.ok(customers.some((r) => r.customer_name !== r.customer_name.trim()), 'some names carry a stray space');
  assert.ok(customers.some((r) => r.email === ''), 'some customers have no address');
  assert.ok(customers.every((r) => r.email === '' || r.email.endsWith('.example')), 'addresses use the reserved .example ending');

  // An order line sent again with a different status, in the first export and on the day after today.
  const sentTwice = (rows: Record<string, string>[], earlier: Record<string, string>[]): Record<string, string>[] =>
    rows.filter((row, i) => [...earlier, ...rows.slice(0, i)].some((e) => e.order_line_id === row.order_line_id && e.status !== row.status));
  const history = table(find(files, 'shop.orders')).rows;
  assert.ok(sentTwice(history, []).length >= 5, 'lines sent again in the first export');
  const tomorrow = table(find(source.filesFor(addDays(today, 1)), 'shop.orders')).rows;
  assert.equal(sentTwice(tomorrow, history).length, 1, 'one line is sent again the day after today');

  // The stock file only lists what moved.
  const counted = table(find(source.filesFor(addDays(today, 1)), 'stock.levels')).rows;
  assert.ok(counted.length > 0 && counted.length < 24);
});

test('later days: products on Mondays only, nothing from the bank at weekends, and nothing outside the calendar', () => {
  const source = world();
  let customerFiles = 0;
  for (const day of laterDays()) {
    const files = source.filesFor(day);
    assert.equal(find(files, 'shop.products') !== undefined, weekday(day) === 0, `products on ${day}`);
    if (weekday(day) >= 5) assert.equal(find(files, 'bank.flows'), undefined, `bank on ${day}`);
    if (find(files, 'shop.customers') !== undefined) customerFiles += 1;
    for (const file of files) {
      assert.equal(file.day, day);
      assert.equal(file.path, `landing/${file.source}/${file.table}/${day}.csv`);
      assert.ok(parseCsv(file.text).rows.length > 0, `${file.path} is empty`);
    }
    assert.deepEqual(files.map((f) => `${f.source}.${f.table}`), files.map((f) => `${f.source}.${f.table}`).sort());
  }
  assert.ok(customerFiles >= 3, 'customers change after today too');
  assert.throws(() => source.filesFor(today), /There are files for the days after 2026-03-31 up to 2026-05-31/);
  assert.throws(() => source.filesFor(addDays(end, 1)));
  assert.throws(() => source.filesFor('soon'));
});

test('the full scale is about ten times the small one', () => {
  const small = world().initial();
  const full = fixtureSource({ seed: project.info.seed, scale: 'full', info: project.info }).initial();
  const lines = (files: LandingFile[]): number => table(find(files, 'shop.orders')).rows.length;
  assert.ok(lines(full) > lines(small) * 8 && lines(full) < lines(small) * 12, `${lines(full)} against ${lines(small)}`);
  assert.equal(table(find(full, 'shop.products')).rows.length, 96);
});

// ------------------------------------------------------------------------------------------------ the models

const EXPECTED_TABLES: Record<string, [string, string][]> = {
  'core.dim_customer': [['customer_key', 'BIGINT'], ['customer_id', 'VARCHAR'], ['customer_name', 'VARCHAR'], ['segment', 'VARCHAR'], ['region', 'VARCHAR'], ['signed_up', 'DATE']],
  'core.dim_product': [['product_key', 'BIGINT'], ['product_id', 'VARCHAR'], ['product_name', 'VARCHAR'], ['category', 'VARCHAR'], ['unit_cost', 'DECIMAL(18,2)']],
  'core.fact_order_line': [['order_line_id', 'VARCHAR'], ['order_id', 'VARCHAR'], ['order_date', 'DATE'], ['customer_key', 'BIGINT'], ['product_key', 'BIGINT'], ['quantity', 'BIGINT'], ['revenue', 'DECIMAL(18,2)'], ['cost', 'DECIMAL(18,2)'], ['status', 'VARCHAR']],
  'mart.fact_stock_daily': [['snapshot_date', 'DATE'], ['product_key', 'BIGINT'], ['on_hand', 'BIGINT']],
  'core.fact_cashflow': [['flow_id', 'VARCHAR'], ['flow_date', 'DATE'], ['account', 'VARCHAR'], ['amount', 'DECIMAL(18,2)']],
};

test('the models build exactly the tables the semantic model is written against', async () => {
  const { engine, loads, steps } = await startedFixture();
  try {
    assert.ok(loads.every((l) => l.status === 'loaded' && l.rowsRejected === 0 && l.reason === ''), 'the first export loads clean');
    assert.ok(steps.every((s) => s.status === 'ok'));
    for (const [name, columns] of Object.entries(EXPECTED_TABLES)) {
      const described = await engine.query(`describe ${name}`);
      assert.deepEqual(described.rows.map((r) => [r.column_name, r.column_type]), columns, name);
    }
    // Every fact, dimension table and column the semantic model names is there to be read.
    for (const fact of project.semantic.facts) {
      await engine.query(`select f."${fact.time}" from ${fact.table} as f limit 1`);
      for (const join of fact.joins) await engine.query(`select count(*) as n from ${fact.table} as f join ${join.table} as d on ${join.on}`);
    }
    for (const dimension of project.semantic.dimensions) {
      const from = project.semantic.facts.find((f) => f.name === dimension.table)?.table ?? dimension.table;
      await engine.query(`select "${dimension.column}" from ${from} limit 1`);
    }
  } finally {
    await engine.close();
  }
});

test('the models cope with the mess: latest customer row, first order line, tidy names, stock carried forward', async () => {
  const { engine, source } = await startedFixture();
  try {
    const files = source.initial();
    const one = async (sql: string) => (await engine.query(sql)).rows;

    // Customers: the last row sent wins, and names are trimmed.
    const latest = new Map<string, Record<string, string>>();
    for (const row of table(find(files, 'shop.customers')).rows) latest.set(row.customer_id, row);
    const dim = await one('select customer_key, customer_id, customer_name, segment, region, signed_up from core.dim_customer order by customer_id');
    assert.deepEqual(
      dim.map((r) => [r.customer_id, r.customer_name, r.segment, r.region, r.signed_up]),
      [...latest.values()].sort((a, b) => (a.customer_id < b.customer_id ? -1 : 1)).map((r) => [r.customer_id, r.customer_name.trim(), r.segment, r.region, r.signed_up]),
    );
    assert.deepEqual(dim.map((r) => r.customer_key).sort((a, b) => Number(a) - Number(b)), dim.map((_, i) => i + 1), 'keys run 1 to n');

    // Order lines: the first one sent wins.
    const first = new Map<string, Record<string, string>>();
    for (const row of table(find(files, 'shop.orders')).rows) if (!first.has(row.order_line_id)) first.set(row.order_line_id, row);
    const fact = await one('select order_line_id, status, quantity from core.fact_order_line order by order_line_id');
    assert.deepEqual(
      fact.map((r) => [r.order_line_id, r.status, r.quantity]),
      [...first.values()].sort((a, b) => (a.order_line_id < b.order_line_id ? -1 : 1)).map((r) => [r.order_line_id, r.status, Number(r.quantity)]),
    );

    // Cost is quantity times the product's cost, to the penny.
    const off = await one('select count(*) as n from core.fact_order_line as f join core.dim_product as p on p.product_key = f.product_key where f.cost <> f.quantity * p.unit_cost');
    assert.equal(off[0].n, 0);

    // Stock: every product on every day, each day holding the last count on or before it.
    const counts = table(find(files, 'stock.levels')).rows;
    const stock = await one('select s.snapshot_date, p.product_id, s.on_hand from mart.fact_stock_daily as s join core.dim_product as p on p.product_key = s.product_key order by p.product_id, s.snapshot_date');
    const lastCount = new Map<string, number>();
    const byDay = new Map<string, Record<string, string>[]>();
    for (const row of counts) byDay.set(row.snapshot_date, [...(byDay.get(row.snapshot_date) ?? []), row]);
    const expected: [string, string, number][] = [];
    for (let day = start; day <= today; day = addDays(day, 1)) {
      for (const row of byDay.get(day) ?? []) lastCount.set(row.product_id, Number(row.on_hand));
      for (const [product, onHand] of lastCount) expected.push([day, product, onHand]);
    }
    expected.sort((a, b) => (a[1] !== b[1] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
    assert.equal(stock.length, 24 * 455);
    assert.deepEqual(stock.map((r) => [r.snapshot_date, r.product_id, r.on_hand]), expected);
  } finally {
    await engine.close();
  }
});

test('days go by: keys stay put, a cost change arrives with the Monday file, and the tests keep passing', async () => {
  const { engine, project: loaded, source } = await startedFixture();
  try {
    const keys = async (): Promise<Map<string, number>> => new Map((await engine.query('select customer_id, customer_key from core.dim_customer order by 1')).rows.map((r) => [String(r.customer_id), Number(r.customer_key)]));
    const costs = async (): Promise<Map<string, number>> => new Map((await engine.query('select product_id, unit_cost from core.dim_product order by 1')).rows.map((r) => [String(r.product_id), Number(r.unit_cost)]));
    const keysBefore = await keys();
    const costsBefore = await costs();
    const regionBefore = (await engine.query("select region from core.dim_customer where customer_id = 'C0003'")).rows[0].region;

    // Up to the Sunday: the cost has changed at the shop but no product file has come.
    for (let day = addDays(today, 1); day <= '2026-04-05'; day = addDays(day, 1)) await loadFiles(engine, loaded, source.filesFor(day), day);
    await buildModels(engine, loaded);
    assert.deepEqual(await costs(), costsBefore);
    const regionAfter = (await engine.query("select region from core.dim_customer where customer_id = 'C0003'")).rows[0].region;
    assert.notEqual(regionAfter, regionBefore, 'C0003 moved region two days after today');

    // Monday's file brings it.
    await loadFiles(engine, loaded, source.filesFor('2026-04-06'), '2026-04-06');
    const steps = await buildModels(engine, loaded);
    assert.ok(steps.every((s) => s.status === 'ok'));
    const costsAfter = await costs();
    const changed = [...costsAfter.keys()].filter((id) => costsAfter.get(id) !== costsBefore.get(id));
    assert.ok(changed.includes('P005'), `P005 should cost more; changed: ${changed.join(', ')}`);
    assert.ok((costsAfter.get('P005') ?? 0) > (costsBefore.get('P005') ?? 0));
    assert.equal(costsAfter.size, 24, 'still one row per product after a second product file');
    assert.equal((await engine.query('select count(*) as n from raw.shop__products')).rows[0].n, 48, 'raw keeps both lists');

    // Customers that were there keep their key; new ones get the next numbers.
    const keysAfter = await keys();
    for (const [id, key] of keysBefore) assert.equal(keysAfter.get(id), key, id);
    assert.ok(keysAfter.size >= keysBefore.size);

    const results = await runTests(engine, loaded, '2026-04-06');
    assert.deepEqual(results.filter((r) => !r.passed), []);
    assert.equal((await engine.query('select max(snapshot_date) as d from mart.fact_stock_daily')).rows[0].d, '2026-04-06');
  } finally {
    await engine.close();
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PROFILE_LIMIT, catalog, profileData } from '../../platform/catalog.ts';
import { openNodeEngine } from '../../platform/engine-node.ts';
import { OPS_TABLES } from '../../platform/ingest.ts';
import { runTests } from '../../platform/models.ts';
import { parseCsv, quoteValue, rng } from '../../platform/text.ts';
import type { DimensionDef, Engine, FactDef, SemanticModel } from '../../platform/types.ts';
import { startedFixture } from './fixture.ts';

// ------------------------------------------------------------------------------------------------ catalog

test('the catalogue lists every table of the test project, layer by layer, with true row counts', async () => {
  const { engine, project } = await startedFixture();
  try {
    await runTests(engine, project);
    const tables = await catalog(engine, project);
    assert.deepEqual(
      tables.map((t) => t.name),
      [
        'raw.bank__flows', 'raw.shop__customers', 'raw.shop__orders', 'raw.shop__products', 'raw.stock__levels',
        'staging.stg_bank_flows', 'staging.stg_customers', 'staging.stg_orders', 'staging.stg_products', 'staging.stg_stock_levels',
        'core.dim_customer', 'core.dim_product', 'core.fact_cashflow', 'core.fact_order_line',
        'mart.fact_stock_daily',
        ...[...OPS_TABLES].sort(),
      ],
    );
    for (const table of tables) {
      assert.equal(table.layer, table.name.split('.')[0], table.name);
      assert.equal(table.rows, (await engine.query(`select count(*) as n from ${table.name}`)).rows[0].n, table.name);
      assert.ok(table.description.length > 10, `${table.name} has no description`);
      const described = await engine.query(`describe ${table.name}`);
      assert.deepEqual(table.columns.map((c) => [c.name, c.type]), described.rows.map((r) => [r.column_name, r.column_type]), table.name);
    }
    const rowsOf = (name: string): number | undefined => tables.find((t) => t.name === name)?.rows;
    assert.equal(rowsOf('core.dim_product'), 24);
    assert.equal(rowsOf('ops.load_log'), 5);
    assert.equal(rowsOf('ops.test_results'), 19);
    assert.equal(rowsOf('ops.alerts'), 0);
    // Views and the loader's working table are not tables of the warehouse.
    assert.ok(!tables.some((t) => t.name.startsWith('src.') || t.name.includes('load_incoming')));
  } finally {
    await engine.close();
  }
});

test('descriptions come from the contract or the model header, and personal data is flagged on the raw table', async () => {
  const { engine, project } = await startedFixture();
  try {
    const tables = new Map((await catalog(engine, project)).map((t) => [t.name, t]));

    const customers = tables.get('raw.shop__customers');
    assert.ok(customers);
    assert.equal(customers.description, "A customer as the shop system holds it. A row is sent whenever a customer is added or changed. Every row loaded from the shop system's customer export.");
    assert.deepEqual(customers.columns.filter((c) => c.pii === true).map((c) => c.name), ['email']);
    assert.ok(customers.columns.every((c) => c.pii === true || c.pii === undefined), 'pii is only ever set to true');
    assert.deepEqual(customers.columns.find((c) => c.name === 'segment'), { name: 'segment', type: 'VARCHAR', description: 'How the customer buys.' });
    assert.deepEqual(customers.columns.find((c) => c.name === '_row'), { name: '_row', type: 'BIGINT', description: 'The row within the file. 1 is the first row under the header.' });
    assert.ok(customers.columns.every((c) => typeof c.description === 'string'));

    // Only raw tables carry the flag. Nothing else in the warehouse has one.
    for (const table of tables.values()) {
      if (table.name !== 'raw.shop__customers') assert.ok(table.columns.every((c) => c.pii === undefined), table.name);
    }

    const fact = tables.get('core.fact_order_line');
    assert.equal(fact?.description, project.models.find((m) => m.name === 'core.fact_order_line')?.description);
    assert.deepEqual(fact?.columns[0], { name: 'order_line_id', type: 'VARCHAR' });

    const log = tables.get('ops.load_log');
    assert.equal(log?.description, 'One row per file each time it arrives: loaded, skipped or quarantined, and why.');
    assert.ok(log?.columns.every((c) => typeof c.description === 'string'));
  } finally {
    await engine.close();
  }
});

test('a table nobody described is still listed', async () => {
  const { engine, project } = await startedFixture();
  try {
    await engine.exec('create table mart.scratch as select 1 as a, cast(2.5 as decimal(18,2)) as b');
    const scratch = (await catalog(engine, project)).find((t) => t.name === 'mart.scratch');
    assert.deepEqual(scratch, { name: 'mart.scratch', layer: 'mart', description: '', rows: 1, columns: [{ name: 'a', type: 'INTEGER' }, { name: 'b', type: 'DECIMAL(18,2)' }] });
  } finally {
    await engine.close();
  }
});

// ------------------------------------------------------------------------------------------------ profileData

test('the profile of the test project matches what the generated files hold', async () => {
  const { engine, project, source } = await startedFixture();
  try {
    const profile = await profileData(engine, project.semantic);
    assert.deepEqual(Object.keys(profile.dimensions), project.semantic.dimensions.map((d) => d.name));

    // Straight from the files: the last row sent for each customer, the product list, the order statuses.
    const files = new Map(source.initial().map((f) => [`${f.source}.${f.table}`, parseCsv(f.text)]));
    const column = (table: string, name: string): string[] => {
      const parsed = files.get(table);
      assert.ok(parsed);
      return parsed.rows.map((row) => row[parsed.columns.indexOf(name)]);
    };
    const latest = new Map<string, string[]>();
    const customers = files.get('shop.customers');
    assert.ok(customers);
    for (const row of customers.rows) latest.set(row[0], row);
    const alphabetical = (values: Iterable<string>): string[] => [...new Set(values)].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : a < b ? -1 : a > b ? 1 : 0));

    assert.deepEqual(profile.dimensions.segment, { distinct: 3, values: alphabetical([...latest.values()].map((r) => r[2])) });
    assert.deepEqual(profile.dimensions.region.values, alphabetical([...latest.values()].map((r) => r[3])));
    assert.deepEqual(profile.dimensions.customer.values, alphabetical([...latest.values()].map((r) => r[1].trim())));
    assert.equal(profile.dimensions.customer.distinct, latest.size);
    assert.deepEqual(profile.dimensions.product.values, alphabetical(column('shop.products', 'product_name')));
    assert.deepEqual(profile.dimensions.category, { distinct: 4, values: ['Electrical', 'Fixings', 'Hand tools', 'Paint'] });
    assert.deepEqual(profile.dimensions.order_status.values, alphabetical(column('shop.orders', 'status')));
    assert.deepEqual(profile.dimensions.account.values, alphabetical(column('bank.flows', 'account')));

    const span = (days: string[]): { min: string; max: string } => ({ min: days.reduce((a, b) => (a < b ? a : b)), max: days.reduce((a, b) => (a > b ? a : b)) });
    assert.deepEqual(profile.time, {
      orders: span(column('shop.orders', 'order_date')),
      stock: span(column('stock.levels', 'snapshot_date')),
      cashflow: span(column('bank.flows', 'flow_date')),
    });
    assert.equal(profile.time.orders.max, project.info.calendar.today);
  } finally {
    await engine.close();
  }
});

async function scratch(work: (engine: Engine) => Promise<void>): Promise<void> {
  const engine = await openNodeEngine();
  try {
    await engine.exec('create schema core');
    await work(engine);
  } finally {
    await engine.close();
  }
}

const dimension = (name: string, table: string, column: string, more: Partial<DimensionDef> = {}): DimensionDef => ({ name, label: name, kind: 'category', table, column, ...more });
const fact = (name: string, table: string, time: string, joins: FactDef['joins'] = []): FactDef => ({ name, table, label: name, grain: 'row', time, joins });

test('values come in the order to show them: by sortBy, else words alphabetically, numbers by size', async () => {
  await scratch(async (engine) => {
    await engine.exec(`
      create table core.dim_deal as
      select * from (values
        (1, 'Seed', 1, 5, true),
        (2, 'Series A', 2, 10, false),
        (3, 'Series B', 3, 100, true),
        (4, 'Growth', 4, 9, null),
        (5, 'seed', 1, 5, true),
        (6, null, 9, null, false),
        (7, 'Exit', 5, 20, false)
      ) as t(deal_key, stage, stage_order, team_size, is_lead);
      create table core.fact_round as select 1 as deal_key, date '2024-03-05' as closed_on, 'won' as outcome union all select 2, date '2026-01-31', 'lost' union all select 3, date '2025-07-01', 'won';
      create table core.fact_empty (deal_key integer, booked_on date);
      create table core.fact_stamped as select timestamp '2025-05-05 23:59:59' as at_time union all select timestamp '2025-01-02 00:00:00';
    `);
    const model: SemanticModel = {
      facts: [
        fact('rounds', 'core.fact_round', 'closed_on', [{ table: 'core.dim_deal', on: 'f.deal_key = d.deal_key' }]),
        fact('empty', 'core.fact_empty', 'booked_on'),
        fact('stamped', 'core.fact_stamped', 'at_time'),
      ],
      dimensions: [
        dimension('stage', 'core.dim_deal', 'stage', { sortBy: 'stage_order' }),
        dimension('stage_az', 'core.dim_deal', 'stage'),
        dimension('team_size', 'core.dim_deal', 'team_size', { kind: 'number' }),
        dimension('is_lead', 'core.dim_deal', 'is_lead', { kind: 'flag' }),
        dimension('outcome', 'rounds', 'outcome'),
        dimension('nothing', 'empty', 'deal_key', { kind: 'number' }),
      ],
      measures: [],
    };
    const profile = await profileData(engine, model);
    assert.deepEqual(profile.dimensions, {
      // By stage_order, and within one order by the value. NULL is not a value.
      stage: { distinct: 6, values: ['Seed', 'seed', 'Series A', 'Series B', 'Growth', 'Exit'] },
      // Alphabetical without regard to case; the same word in two cases, capitals first.
      stage_az: { distinct: 6, values: ['Exit', 'Growth', 'Seed', 'seed', 'Series A', 'Series B'] },
      // By size, not as text: 9 before 10 before 100.
      team_size: { distinct: 5, values: ['5', '9', '10', '20', '100'] },
      is_lead: { distinct: 2, values: ['false', 'true'] },
      // A dimension that sits on the fact itself is read from the fact's table.
      outcome: { distinct: 2, values: ['lost', 'won'] },
      nothing: { distinct: 0, values: [] },
    });
    // A fact with no rows has no span. A TIMESTAMP time column gives days.
    assert.deepEqual(profile.time, { rounds: { min: '2024-03-05', max: '2026-01-31' }, stamped: { min: '2025-01-02', max: '2025-05-05' } });
  });
});

test('a dimension with more than 200 values lists the first 200 and still counts them all', async () => {
  await scratch(async (engine) => {
    await engine.exec("create table core.dim_many as select 'v' || lpad(cast(i as varchar), 4, '0') as code from generate_series(1, 1234) as t(i) union all select 'v0001'");
    const profile = await profileData(engine, { facts: [], dimensions: [dimension('code', 'core.dim_many', 'code')], measures: [] });
    assert.equal(PROFILE_LIMIT, 200);
    assert.equal(profile.dimensions.code.distinct, 1234);
    assert.equal(profile.dimensions.code.values.length, 200);
    assert.equal(profile.dimensions.code.values[0], 'v0001');
    assert.equal(profile.dimensions.code.values[199], 'v0200');
    assert.deepEqual(profile.time, {});
  });
});

test('names from the model are quoted, and a bad one is refused', async () => {
  await scratch(async (engine) => {
    await engine.exec('create table core.t as select 1 as "select", 2 as "Order"');
    const profile = await profileData(engine, { facts: [], dimensions: [dimension('a', 'core.t', 'select', { kind: 'number' }), dimension('b', 'core.t', 'Order', { kind: 'number' })], measures: [] });
    assert.deepEqual(profile.dimensions, { a: { distinct: 1, values: ['1'] }, b: { distinct: 1, values: ['2'] } });
    await assert.rejects(profileData(engine, { facts: [], dimensions: [dimension('x', 'core.t; drop table core.t', 'select')], measures: [] }));
    await assert.rejects(profileData(engine, { facts: [], dimensions: [dimension('x', 'core.t', 'a" from core.t; --')], measures: [] }));
    assert.equal((await engine.query('select count(*) as n from core.t')).rows[0].n, 1);
  });
});

// ------------------------------------------------------------------------------------------------ headline

test('headline: on random tables the profile equals a count and sort done in TypeScript', async () => {
  const random = rng(31337);
  const LETTERS = 'abcXYZ mno019-_';
  const word = (): string => Array.from({ length: 1 + Math.floor(random() * 4) }, () => LETTERS[Math.floor(random() * LETTERS.length)]).join('');

  await scratch(async (engine) => {
    for (let round = 0; round < 60; round++) {
      // A table of up to 600 rows: a text column drawn from a pool of random size (so some rounds go past
      // the limit of 200), a sort key tied to the text's length, a whole number, a date, and some NULLs.
      const pool = Array.from({ length: 1 + Math.floor(random() * 350) }, word);
      const count = Math.floor(random() * 600);
      const rows = Array.from({ length: count }, () => {
        const text = random() < 0.08 ? null : pool[Math.floor(random() * pool.length)];
        const number = random() < 0.1 ? null : Math.floor(random() * 40) - 10;
        const day = `20${10 + Math.floor(random() * 20)}-${String(1 + Math.floor(random() * 12)).padStart(2, '0')}-${String(1 + Math.floor(random() * 28)).padStart(2, '0')}`;
        return { text, rank: text === null ? null : text.length, number, day: random() < 0.05 ? null : day };
      });
      await engine.exec('create or replace table core.t (label varchar, label_rank integer, size bigint, seen_on date)');
      if (rows.length > 0) {
        await engine.exec(`insert into core.t values ${rows.map((r) => `(${quoteValue(r.text)}, ${quoteValue(r.rank)}, ${quoteValue(r.number)}, ${r.day === null ? 'null' : `date ${quoteValue(r.day)}`})`).join(', ')}`);
      }
      const model: SemanticModel = {
        facts: [fact('t', 'core.t', 'seen_on')],
        dimensions: [dimension('label', 't', 'label'), dimension('ranked', 'core.t', 'label', { sortBy: 'label_rank' }), dimension('size', 't', 'size', { kind: 'number' })],
        measures: [],
      };
      const profile = await profileData(engine, model);

      const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
      const texts = [...new Set(rows.flatMap((r) => (r.text === null ? [] : [r.text])))];
      const alphabetical = [...texts].sort((a, b) => byCode(a.toLowerCase(), b.toLowerCase()) || byCode(a, b));
      const ranked = [...texts].sort((a, b) => a.length - b.length || byCode(a, b));
      const numbers = [...new Set(rows.flatMap((r) => (r.number === null ? [] : [r.number])))].sort((a, b) => a - b);
      const label = `round ${round}`;
      assert.deepEqual(profile.dimensions.label, { distinct: texts.length, values: alphabetical.slice(0, 200) }, label);
      assert.deepEqual(profile.dimensions.ranked, { distinct: texts.length, values: ranked.slice(0, 200) }, label);
      assert.deepEqual(profile.dimensions.size, { distinct: numbers.length, values: numbers.map(String) }, label);

      const days = rows.flatMap((r) => (r.day === null ? [] : [r.day])).sort();
      assert.deepEqual(profile.time, days.length === 0 ? {} : { t: { min: days[0], max: days[days.length - 1] } }, label);
    }
  });
});

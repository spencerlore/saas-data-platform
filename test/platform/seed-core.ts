// The test project's five modelled tables, made directly, so the semantic layer and the dashboards can be
// tested without the pipeline that would normally build them. The business is a small made-up wholesaler.
// The same seed always gives the same rows.

import { readFileSync } from 'node:fs';

import { addDays, diffDays, rng, toCsv } from '../../platform/text.ts';
import type { Engine, SemanticModel, Value } from '../../platform/types.ts';

export const FIXTURE_START = '2025-01-01';
export const FIXTURE_TODAY = '2026-03-31';

/** Days with no orders at all, so a daily series has gaps to fill. */
export const CLOSED_DAYS = ['2025-12-25', '2025-12-26', '2026-01-01'];

/** test/fixture/semantic/model.json, read fresh each time so a test can change its copy. */
export function semanticFixture(): SemanticModel {
  return JSON.parse(readFileSync(new URL('../fixture/semantic/model.json', import.meta.url), 'utf8')) as SemanticModel;
}

const SEGMENTS = ['Retail', 'Trade', 'Online'];
const REGIONS = ['North', 'South', 'East', 'West'];
const NAME_FIRST = ['Alder', 'Birch', 'Cedar', 'Dale', 'Elm', 'Fern', 'Gorse', 'Hazel', 'Iris', 'Juniper', 'Kestrel', 'Larch'];
const NAME_LAST = ['Hardware', 'Supplies', 'Trading', 'Stores', 'and Sons'];
const PRODUCTS: Record<string, string[]> = {
  'Hand tools': ['Claw hammer', 'Tape measure', 'Spirit level', 'Wood chisel', 'Hand saw', 'Adjustable spanner'],
  Fixings: ['Wood screws', 'Wall plugs', 'Masonry nails', 'Coach bolts', 'Cable ties', 'Panel pins'],
  Paint: ['White emulsion', 'Gloss white', 'Wood primer', 'Masonry paint', 'Wood stain', 'Clear varnish'],
  Electrical: ['Extension lead', 'Light switch', 'Double socket', 'Junction box', 'Cable reel', 'LED bulb'],
};
const ACCOUNTS = ['Current', 'Reserve', 'Project'];

interface Table {
  name: string;
  columns: [string, string][];
  rows: Value[][];
}

/** The rows of the five tables for a seed, before they are loaded. */
export function coreTables(seed: number = 20260331): Table[] {
  const random = rng(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
  const between = (low: number, high: number): number => low + Math.floor(random() * (high - low + 1));
  const days = diffDays(FIXTURE_START, FIXTURE_TODAY) + 1;

  // 60 customers. The last one never orders.
  const customers: Value[][] = [];
  for (let i = 0; i < 60; i++) {
    const name = `${NAME_FIRST[i % NAME_FIRST.length]} ${NAME_LAST[Math.floor(i / NAME_FIRST.length)]}`;
    customers.push([i + 1, `C${String(i + 1).padStart(3, '0')}`, name, pick(SEGMENTS), pick(REGIONS), addDays('2022-01-01', between(0, 1095))]);
  }
  // Bigger customers order more often.
  const weight = customers.slice(0, 59).map(() => 1 + Math.floor(random() * random() * 12));
  const weighted: number[] = [];
  weight.forEach((w, i) => {
    for (let k = 0; k < w; k++) weighted.push(i + 1);
  });

  // 24 products, six in each of four categories. Costs are kept in pennies.
  const products: Value[][] = [];
  const costPence: number[] = [];
  let key = 0;
  for (const category of Object.keys(PRODUCTS)) {
    for (const name of PRODUCTS[category]) {
      key += 1;
      const cost = between(150, 6000);
      costPence.push(cost);
      products.push([key, `P${String(key).padStart(3, '0')}`, name, category, cost / 100]);
    }
  }

  // 6,000 order lines. Product 23 only ever comes back, and product 24 is never ordered.
  const open: string[] = [];
  for (let d = 0; d < days; d++) {
    const day = addDays(FIXTURE_START, d);
    if (!CLOSED_DAYS.includes(day)) open.push(day);
  }
  const orders: { day: string; lines: number }[] = [];
  let lineCount = 0;
  while (lineCount < 6000) {
    // Later days are a little busier than earlier ones.
    const at = Math.floor(Math.pow(random(), 0.85) * open.length);
    const lines = Math.min(between(1, 3), 6000 - lineCount);
    orders.push({ day: open[at], lines });
    lineCount += lines;
  }
  orders.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const orderLines: Value[][] = [];
  orders.forEach((order, i) => {
    const orderId = `O${String(i + 1).padStart(5, '0')}`;
    const customer = pick(weighted);
    for (let line = 1; line <= order.lines; line++) {
      const product = random() < 0.01 ? 23 : between(1, 22);
      const quantity = between(1, 12);
      const cost = costPence[product - 1];
      const price = Math.round(cost * (1.25 + random() * 0.55));
      let status = 'shipped';
      if (product === 23 || random() < 0.06) status = 'returned';
      else if (diffDays(order.day, FIXTURE_TODAY) < 7) status = 'placed';
      orderLines.push([`${orderId}-${line}`, orderId, order.day, customer, product, quantity, (quantity * price) / 100, (quantity * cost) / 100, status]);
    }
  });

  // Stock for every product on every day: it drifts down and is topped up when it runs low.
  const stock: Value[][] = [];
  for (let product = 1; product <= 24; product++) {
    let onHand = between(60, 400);
    for (let d = 0; d < days; d++) {
      onHand += between(-14, 10);
      if (onHand < 20 && random() < 0.4) onHand += between(80, 200);
      if (onHand < 0) onHand = 0;
      stock.push([addDays(FIXTURE_START, d), product, onHand]);
    }
  }

  // 42 cash flows over three accounts: money out in the first half of 2025, money back from August on.
  // The last account gets back less than it paid out.
  const flows: { day: string; account: string; pence: number }[] = [];
  ACCOUNTS.forEach((account, a) => {
    let out = 0;
    for (let i = 0; i < 6; i++) {
      const pence = between(500000, 4000000);
      out += pence;
      flows.push({ day: addDays('2025-01-06', between(0, 170)), account, pence: -pence });
    }
    const back = Math.round(out * (a === 2 ? 0.93 : 1.08 + random() * 0.2));
    const shares = Array.from({ length: 8 }, () => 0.5 + random());
    const total = shares.reduce((sum, s) => sum + s, 0);
    let paid = 0;
    shares.forEach((share, i) => {
      const pence = i === shares.length - 1 ? back - paid : Math.round((back * share) / total);
      paid += pence;
      flows.push({ day: addDays('2025-08-01', between(0, 240)), account, pence });
    });
  });
  flows.sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : x.account < y.account ? -1 : x.account > y.account ? 1 : x.pence - y.pence));
  const cashflow: Value[][] = flows.map((f, i) => [`F${String(i + 1).padStart(3, '0')}`, f.day, f.account, f.pence / 100]);

  return [
    {
      name: 'core.dim_customer',
      columns: [
        ['customer_key', 'BIGINT'],
        ['customer_id', 'VARCHAR'],
        ['customer_name', 'VARCHAR'],
        ['segment', 'VARCHAR'],
        ['region', 'VARCHAR'],
        ['signed_up', 'DATE'],
      ],
      rows: customers,
    },
    {
      name: 'core.dim_product',
      columns: [
        ['product_key', 'BIGINT'],
        ['product_id', 'VARCHAR'],
        ['product_name', 'VARCHAR'],
        ['category', 'VARCHAR'],
        ['unit_cost', 'DECIMAL(18,2)'],
      ],
      rows: products,
    },
    {
      name: 'core.fact_order_line',
      columns: [
        ['order_line_id', 'VARCHAR'],
        ['order_id', 'VARCHAR'],
        ['order_date', 'DATE'],
        ['customer_key', 'BIGINT'],
        ['product_key', 'BIGINT'],
        ['quantity', 'BIGINT'],
        ['revenue', 'DECIMAL(18,2)'],
        ['cost', 'DECIMAL(18,2)'],
        ['status', 'VARCHAR'],
      ],
      rows: orderLines,
    },
    {
      name: 'mart.fact_stock_daily',
      columns: [
        ['snapshot_date', 'DATE'],
        ['product_key', 'BIGINT'],
        ['on_hand', 'BIGINT'],
      ],
      rows: stock,
    },
    {
      name: 'core.fact_cashflow',
      columns: [
        ['flow_id', 'VARCHAR'],
        ['flow_date', 'DATE'],
        ['account', 'VARCHAR'],
        ['amount', 'DECIMAL(18,2)'],
      ],
      rows: cashflow,
    },
  ];
}

/** Creates core.dim_customer, core.dim_product, core.fact_order_line, mart.fact_stock_daily and core.fact_cashflow, and fills them. */
export async function seedCore(engine: Engine, seed: number = 20260331): Promise<void> {
  await engine.exec('create schema if not exists core; create schema if not exists mart;');
  for (const table of coreTables(seed)) {
    const path = `seed-core/${table.name.replace('.', '-')}.csv`;
    const typed = table.columns.map(([name, type]) => `${name} ${type}`).join(', ');
    const read = table.columns.map(([name, type]) => `'${name}': '${type}'`).join(', ');
    await engine.putFile(path, toCsv(table.columns.map(([name]) => name), table.rows));
    await engine.exec(
      `create or replace table ${table.name} (${typed});
       insert into ${table.name}
       select * from read_csv('${path}', header = true, auto_detect = false, delim = ',', quote = '"', escape = '"',
         allow_quoted_nulls = false, columns = {${read}});`,
    );
    await engine.dropFile(path);
  }
}

// How long a first load takes at the full size and how big each table is. Printed, so a run shows the
// figures, and held to the limits the page was designed around. The calendar tests check the largest table
// again on the last day, when the usage export has been sent a month more.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { start } from './start.ts';

for (const scale of ['small', 'full'] as const) {
  test(`time and size at ${scale}`, async () => {
    const s = await start(scale);
    try {
      const tables = await s.platform.catalog();
      const lines = tables.filter((t) => t.layer !== 'ops').map((t) => `  ${t.name.padEnd(36)} ${String(t.rows).padStart(8)}`);
      console.log(`start() at ${scale}: ${Math.round(s.ms)} ms\n${lines.join('\n')}`);
      const rows = Object.fromEntries(tables.map((t) => [t.name, t.rows]));
      const largest = Math.max(...tables.map((t) => t.rows));
      assert.equal(largest, rows['raw.product__usage_daily']);
      assert.ok(largest < 300_000);
      assert.equal(rows['mart.fact_customer_count'], 70);
      assert.equal(rows['raw.finance__price_list'], 10);
      // The full size is four times the small one, near enough.
      const expected = scale === 'full' ? { customers: 3100, usage: 115_000, weekly: 112_000, mrr: 11_000 } : { customers: 780, usage: 31_000, weekly: 30_500, mrr: 3_000 };
      const within = (name: string, target: number): void => assert.ok(Math.abs(rows[name] - target) <= target * 0.1, `${name} has ${rows[name]} rows, expected about ${target}`);
      within('raw.billing__customers', expected.customers);
      within('raw.product__usage_daily', expected.usage);
      within('mart.fact_usage_weekly', expected.weekly);
      within('mart.fact_mrr_monthly', expected.mrr);
      // A first load should feel quick. The limit is loose because test machines vary.
      assert.ok(s.ms < (scale === 'full' ? 30_000 : 15_000), `${Math.round(s.ms)} ms`);
    } finally {
      await s.close();
    }
  });
}

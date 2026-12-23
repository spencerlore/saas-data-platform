import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { formatPeriod, formatValue, NO_VALUE } from '../../platform/format.ts';
import { addDays, rng, startOf } from '../../platform/text.ts';
import type { Format, Grain } from '../../platform/types.ts';

describe('formatValue', () => {
  const cases: [number | string | boolean | null, Format | undefined, string, string][] = [
    // money
    [950, 'currency', 'USD', '$950'],
    [0, 'currency', 'USD', '$0'],
    [82.37, 'currency', 'USD', '$82.37'],
    [949.6, 'currency', 'USD', '$949.60'],
    [999.994, 'currency', 'USD', '$999.99'],
    [999.999, 'currency', 'USD', '$1.0K'],
    [1000, 'currency', 'USD', '$1.0K'],
    [12400, 'currency', 'USD', '$12.4K'],
    [12449, 'currency', 'USD', '$12.4K'],
    [960000, 'currency', 'USD', '$960.0K'],
    [999949, 'currency', 'USD', '$999.9K'],
    [999960, 'currency', 'USD', '$1.0M'],
    [1200000, 'currency', 'USD', '$1.2M'],
    [999960000, 'currency', 'USD', '$1.00B'],
    [3450000000, 'currency', 'USD', '$3.45B'],
    [2500000000000, 'currency', 'USD', '$2.50T'],
    [1234000000000000, 'currency', 'USD', '$1,234.00T'],
    [-1200000, 'currency', 'USD', '-$1.2M'],
    [-0.004, 'currency', 'USD', '$0'],
    [12400, 'currency', 'GBP', '£12.4K'],
    [12400, 'currency', 'EUR', '€12.4K'],
    [12400, 'currency', 'CHF', 'CHF 12.4K'],
    [12400, 'currency', '', '12.4K'],
    // shares, multiples, counts, days
    [0.123, 'percent', 'USD', '12.3%'],
    [1, 'percent', 'USD', '100.0%'],
    [-0.0512, 'percent', 'USD', '-5.1%'],
    [12.5, 'percent', 'USD', '1,250.0%'],
    [-0.0004, 'percent', 'USD', '0.0%'],
    [1.84, 'multiple', 'USD', '1.84x'],
    [0, 'multiple', 'USD', '0.00x'],
    [12, 'multiple', 'USD', '12.00x'],
    [1204, 'integer', 'USD', '1,204'],
    [1204.6, 'integer', 'USD', '1,205'],
    [999, 'integer', 'USD', '999'],
    [1234567, 'integer', 'USD', '1,234,567'],
    [-1234567, 'integer', 'USD', '-1,234,567'],
    [-0.2, 'integer', 'USD', '0'],
    [42, 'days', 'USD', '42 days'],
    [1, 'days', 'USD', '1 day'],
    [0, 'days', 'USD', '0 days'],
    [12.54, 'days', 'USD', '12.5 days'],
    [1204.5, 'number', 'USD', '1,204.5'],
    [3.14159, 'number', 'USD', '3.14'],
    [3, 'number', 'USD', '3'],
    [1204.5, undefined, 'USD', '1,204.5'],
    // things that are not numbers
    [null, 'currency', 'USD', '-'],
    [null, undefined, 'USD', '-'],
    [Number.NaN, 'integer', 'USD', '-'],
    [Number.POSITIVE_INFINITY, 'percent', 'USD', '-'],
    ['North', 'currency', 'USD', 'North'],
    [true, undefined, 'USD', 'Yes'],
    [false, 'integer', 'USD', 'No'],
  ];
  for (const [value, format, currency, expected] of cases) {
    test(`${JSON.stringify(value)} as ${format ?? 'nothing in particular'} (${currency || 'no currency'}) is ${expected}`, () => {
      assert.equal(formatValue(value, format, currency), expected);
    });
  }

  test('a missing value is a plain hyphen, not a long dash', () => {
    assert.equal(NO_VALUE, '-');
    assert.equal(NO_VALUE.charCodeAt(0), 45);
  });

  test('property: whole numbers match the grouping Intl gives, and money reads back to the value it came from', () => {
    const random = rng(4821);
    const grouping = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
    const size: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 };
    for (let i = 0; i < 3000; i++) {
      // Spread over many magnitudes, both signs.
      const whole = Math.round((random() - 0.3) * Math.pow(10, 1 + Math.floor(random() * 12)));
      assert.equal(formatValue(whole, 'integer', 'USD'), grouping.format(whole === 0 ? 0 : whole));

      const amount = Math.round((random() - 0.3) * Math.pow(10, 1 + Math.floor(random() * 13)) * 100) / 100;
      const text = formatValue(amount, 'currency', 'USD');
      const m = /^(-?)\$([\d,]+(?:\.\d+)?)([KMBT]?)$/.exec(text);
      assert.ok(m, `${amount} came out as ${text}`);
      const [, sign, digits, unit] = m;
      const shown = Number(digits.replace(/,/g, ''));
      const scale = unit ? size[unit] : 1;
      const decimals = digits.includes('.') ? digits.length - digits.indexOf('.') - 1 : 0;
      // What is shown is within half a unit in the last place of the real amount.
      const step = scale / Math.pow(10, decimals);
      assert.ok(Math.abs(shown * scale - Math.abs(amount)) <= step / 2 + 1e-6 * scale, `${amount} came out as ${text}`);
      assert.equal(sign === '-', amount < 0 && shown !== 0, `${amount} came out as ${text}`);
      // The figure in front of a unit is always from 1 up to, but not including, 1000 (except past trillions).
      if (unit && unit !== 'T') assert.ok(shown >= 1 && shown < 1000, `${amount} came out as ${text}`);
      if (!unit) assert.ok(shown < 1000, `${amount} came out as ${text}`);
      // K and M carry one decimal, B and T two.
      if (unit) assert.equal(decimals, unit === 'K' || unit === 'M' ? 1 : 2, text);

      const share = (random() - 0.5) * 4;
      const percent = formatValue(share, 'percent', 'USD');
      assert.match(percent, /^-?[\d,]+\.\d%$/);
      assert.ok(Math.abs(Number(percent.replace(/[%,]/g, '')) - share * 100) <= 0.05 + 1e-9, `${share} came out as ${percent}`);
    }
  });
});

describe('formatPeriod', () => {
  test('each grain has its own label', () => {
    assert.equal(formatPeriod('2026-03-03', 'day'), '3 Mar 2026');
    assert.equal(formatPeriod('2026-03-02', 'week'), 'w/c 2 Mar 2026');
    assert.equal(formatPeriod('2026-03-01', 'month'), 'Mar 2026');
    assert.equal(formatPeriod('2026-01-01', 'quarter'), 'Q1 2026');
    assert.equal(formatPeriod('2026-04-01', 'quarter'), 'Q2 2026');
    assert.equal(formatPeriod('2025-07-01', 'quarter'), 'Q3 2025');
    assert.equal(formatPeriod('2025-10-01', 'quarter'), 'Q4 2025');
    assert.equal(formatPeriod('2026-01-01', 'year'), '2026');
    assert.equal(formatPeriod('2025-12-31', 'day'), '31 Dec 2025');
    // A day that is not the first of its period is still labelled with the period it falls in.
    assert.equal(formatPeriod('2026-03-15', 'quarter'), 'Q1 2026');
    assert.equal(formatPeriod('2025-12-31', 'quarter'), 'Q4 2025');
    assert.equal(formatPeriod('2025-12-31', 'month'), 'Dec 2025');
  });

  test('it refuses text that is not a day, and a grain it does not know', () => {
    assert.throws(() => formatPeriod('March 2026', 'month'), /YYYY-MM-DD/);
    assert.throws(() => formatPeriod('2026-02-30', 'day'), /YYYY-MM-DD/);
    assert.throws(() => formatPeriod('2026-03-01', 'decade' as Grain), /Not a grain/);
  });

  test('property: labels agree with the calendar JavaScript keeps', () => {
    const random = rng(99);
    const month = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });
    for (let i = 0; i < 2000; i++) {
      const day = addDays('1995-01-01', Math.floor(random() * 20000));
      const date = new Date(`${day}T00:00:00Z`);
      const y = date.getUTCFullYear();
      const name = month.format(date);
      assert.equal(formatPeriod(day, 'day'), `${date.getUTCDate()} ${name} ${y}`);
      assert.equal(formatPeriod(startOf(day, 'month'), 'month'), `${name} ${y}`);
      assert.equal(formatPeriod(startOf(day, 'quarter'), 'quarter'), `Q${Math.floor(date.getUTCMonth() / 3) + 1} ${y}`);
      assert.equal(formatPeriod(day, 'quarter'), `Q${Math.floor(date.getUTCMonth() / 3) + 1} ${y}`);
      assert.equal(formatPeriod(startOf(day, 'year'), 'year'), String(y));
      const monday = new Date(`${startOf(day, 'week')}T00:00:00Z`);
      assert.equal(monday.getUTCDay(), 1);
      assert.equal(formatPeriod(startOf(day, 'week'), 'week'), `w/c ${monday.getUTCDate()} ${month.format(monday)} ${monday.getUTCFullYear()}`);
    }
  });
});

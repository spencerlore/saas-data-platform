// How a value and a time period are written for a person to read. Plain string work: no Intl, so the same
// text comes out in Node and in every browser.

import { isDay } from './text.ts';
import type { Format, Grain, Value } from './types.ts';

const SYMBOLS: Record<string, string> = { USD: '$', GBP: '£', EUR: '€' };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** What stands in for a missing value. A plain hyphen. */
export const NO_VALUE = '-';

/** 1204.5 as "1,204.5": the number with a fixed count of decimals and commas between the thousands. */
function grouped(value: number, decimals: number): string {
  const fixed = Math.abs(value).toFixed(decimals);
  const dot = fixed.indexOf('.');
  const whole = dot < 0 ? fixed : fixed.slice(0, dot);
  const rest = dot < 0 ? '' : fixed.slice(dot);
  const text = whole.replace(/\B(?=(\d{3})+$)/g, ',') + rest;
  // A value that rounds to nothing is written without a sign.
  return value < 0 && Number(fixed) !== 0 ? `-${text}` : text;
}

/** Up to this many decimals, with trailing zeros dropped: 3.10 is "3.1" and 3.00 is "3". */
function trimmed(value: number, decimals: number): string {
  const text = grouped(value, decimals);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

function money(value: number, currency: string): string {
  const symbol = SYMBOLS[currency] ?? (currency ? `${currency} ` : '');
  // Work in whole pennies so 999.999 is 1,000 before a unit is chosen.
  const amount = Math.round(Math.abs(value) * 100) / 100;
  const sign = value < 0 && amount !== 0 ? '-' : '';
  if (amount < 1000) return `${sign}${symbol}${Number.isInteger(amount) ? String(amount) : amount.toFixed(2)}`;
  const units: [number, string, number][] = [
    [1e3, 'K', 1],
    [1e6, 'M', 1],
    [1e9, 'B', 2],
    [1e12, 'T', 2],
  ];
  let pick = 0;
  for (let i = 1; i < units.length; i++) {
    if (amount >= units[i][0]) pick = i;
  }
  // 999,960 would print as 1000.0K, so it moves up to 1.0M.
  if (pick < units.length - 1 && Number((amount / units[pick][0]).toFixed(units[pick][2])) >= 1000) pick += 1;
  const [size, letter, decimals] = units[pick];
  return `${sign}${symbol}${grouped(amount / size, decimals)}${letter}`;
}

/**
 * A value as text: $950, $12.4K, $1.2M, $3.45B for money; 12.3% for a share (given as a fraction, 0.123);
 * 1.84x for a multiple; 1,204 for a count; "42 days". A missing value is "-".
 * Text and true/false pass through, since a dimension's value can be either.
 */
export function formatValue(value: Value, format: Format | undefined, currency: string): string {
  if (value === null || value === undefined) return NO_VALUE;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (!Number.isFinite(value)) return NO_VALUE;
  switch (format) {
    case 'currency':
      return money(value, currency);
    case 'percent':
      return `${grouped(value * 100, 1)}%`;
    case 'multiple':
      return `${grouped(value, 2)}x`;
    case 'integer':
      return grouped(value, 0);
    case 'days': {
      const text = trimmed(value, 1);
      return `${text} ${text === '1' || text === '-1' ? 'day' : 'days'}`;
    }
    default:
      return trimmed(value, 2);
  }
}

/**
 * A period's first day as a label: day "3 Mar 2026", week "w/c 2 Mar 2026", month "Mar 2026",
 * quarter "Q1 2026", year "2026".
 */
export function formatPeriod(period: string, grain: Grain): string {
  if (!isDay(period)) throw new Error(`A period is the day it starts on, written YYYY-MM-DD, not ${JSON.stringify(period)}.`);
  const year = period.slice(0, 4);
  const month = Number(period.slice(5, 7));
  const day = Number(period.slice(8, 10));
  switch (grain) {
    case 'day':
      return `${day} ${MONTHS[month - 1]} ${year}`;
    case 'week':
      return `w/c ${day} ${MONTHS[month - 1]} ${year}`;
    case 'month':
      return `${MONTHS[month - 1]} ${year}`;
    case 'quarter':
      return `Q${Math.floor((month - 1) / 3) + 1} ${year}`;
    case 'year':
      return year;
    default:
      throw new Error(`Not a grain: ${JSON.stringify(grain)}`);
  }
}

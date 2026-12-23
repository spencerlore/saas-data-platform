// Small pure helpers everything else leans on: CSV text, a hash, dates as 'YYYY-MM-DD' strings, SQL quoting
// and a seeded random number generator. No clock, no Node, no DOM.

import type { Grain, Value } from './types.ts';

// ------------------------------------------------------------------------------------------------ CSV

/**
 * Writes rows as CSV: a header row, commas, \n line ends, double quotes only where they are needed.
 * null is an empty field and an empty string is "", so the two stay apart in the text.
 */
export function toCsv(columns: string[], rows: Value[][]): string {
  if (columns.length === 0) throw new Error('A CSV needs at least one column.');
  const lines: string[] = [columns.map(csvField).join(',')];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.length !== columns.length) {
      throw new Error(`Row ${i + 1} has ${row.length} values but there are ${columns.length} columns.`);
    }
    lines.push(row.map(csvField).join(','));
  }
  return lines.join('\n') + '\n';
}

function csvField(value: Value): string {
  if (value === null) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Cannot write ${value} to a CSV.`);
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  // A leading byte order mark is quoted too, or a reader would strip it from the first field.
  if (value === '' || /[",\r\n]/.test(value) || value.charCodeAt(0) === 0xfeff) {
    return '"' + value.replace(/"/g, '""') + '"';
  }
  return value;
}

/**
 * Reads CSV text with a header row. Fields may be quoted and may hold commas, quotes ("" inside quotes) and
 * line breaks. Lines end in \n, \r\n or \r. Every value comes back as a string; an empty field is ''.
 *
 * A blank line is skipped, unless the header has a single column: then it is a row with one empty value,
 * which is how DuckDB's read_csv treats it too. Rows are returned as they are, even when a row has more or
 * fewer fields than the header: the caller decides what to do with those.
 */
export function parseCsv(text: string): { columns: string[]; rows: string[][] } {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  // True once the current field has opened with a quote, so a line holding only "" is a row and not a blank line.
  let started = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;

  const endRecord = () => {
    if (record.length > 0 || field !== '' || started) {
      record.push(field);
      records.push(record);
    } else {
      // A blank line. Kept as an empty record for now; whether it counts depends on the header.
      records.push([]);
    }
    record = [];
    field = '';
    started = false;
  };

  while (i < n) {
    const c = text[i];
    if (c === '"' && field === '' && !started) {
      // A quoted field: read to the closing quote.
      started = true;
      i++;
      let closed = false;
      while (i < n) {
        const q = text.indexOf('"', i);
        if (q === -1) break;
        field += text.slice(i, q);
        if (text[q + 1] === '"') {
          field += '"';
          i = q + 2;
        } else {
          i = q + 1;
          closed = true;
          break;
        }
      }
      if (!closed) throw new Error(`CSV record ${records.length + 1} has a quoted field that never closes.`);
    } else if (c === ',') {
      record.push(field);
      field = '';
      started = false;
      i++;
    } else if (c === '\n' || c === '\r') {
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
      endRecord();
    } else {
      field += c;
      i++;
    }
  }
  if (record.length > 0 || field !== '' || started) endRecord();

  const header = records.findIndex((r) => r.length > 0);
  if (header === -1) return { columns: [], rows: [] };
  const columns = records[header];
  const rows: string[][] = [];
  for (let r = header + 1; r < records.length; r++) {
    if (records[r].length > 0) rows.push(records[r]);
    else if (columns.length === 1) rows.push(['']);
  }
  return { columns, rows };
}

// ------------------------------------------------------------------------------------------------ hash

/**
 * A stable hash of some text, as 16 hex characters: FNV-1a, 64 bits, over the text's UTF-8 bytes.
 * Good for telling whether a file has been seen before. Not for anything secret.
 */
export function hashText(text: string): string {
  // The 64-bit state as four 16-bit limbs, lowest first, so every product stays an exact JS number.
  let h0 = 0x2325;
  let h1 = 0x8422;
  let h2 = 0x9ce4;
  let h3 = 0xcbf2;
  const mix = (byte: number) => {
    h0 ^= byte;
    // Multiply by the FNV prime 0x100000001b3, which is 2^40 + 0x1b3.
    const t0 = h0 * 0x1b3;
    const t1 = h1 * 0x1b3 + (t0 >>> 16);
    const t2 = h2 * 0x1b3 + (h0 << 8) + (t1 >>> 16);
    const t3 = h3 * 0x1b3 + (h1 << 8) + (t2 >>> 16);
    h0 = t0 & 0xffff;
    h1 = t1 & 0xffff;
    h2 = t2 & 0xffff;
    h3 = t3 & 0xffff;
  };
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Half of a pair on its own: hashed as the replacement character, as a UTF-8 encoder would write it.
      code = 0xfffd;
    }
    if (code < 0x80) {
      mix(code);
    } else if (code < 0x800) {
      mix(0xc0 | (code >> 6));
      mix(0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      mix(0xe0 | (code >> 12));
      mix(0x80 | ((code >> 6) & 0x3f));
      mix(0x80 | (code & 0x3f));
    } else {
      mix(0xf0 | (code >> 18));
      mix(0x80 | ((code >> 12) & 0x3f));
      mix(0x80 | ((code >> 6) & 0x3f));
      mix(0x80 | (code & 0x3f));
    }
  }
  const hex = (limb: number) => limb.toString(16).padStart(4, '0');
  return hex(h3) + hex(h2) + hex(h1) + hex(h0);
}

// ------------------------------------------------------------------------------------------------ dates

// A day is a 'YYYY-MM-DD' string in the proleptic Gregorian calendar, years 0001 to 9999. There are no time
// zones here: a day is a day. Inside this file a day is also a count of days since 1970-01-01.

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_DAY = -719162; // 0001-01-01
const MAX_DAY = 2932896; // 9999-12-31

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeap(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Whether the text is a real day written 'YYYY-MM-DD'. */
export function isDay(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const m = DAY_PATTERN.exec(text);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function parts(day: string): [number, number, number] {
  if (!isDay(day)) throw new Error(`Not a day (YYYY-MM-DD): ${JSON.stringify(day)}`);
  return [Number(day.slice(0, 4)), Number(day.slice(5, 7)), Number(day.slice(8, 10))];
}

function write(year: number, month: number, day: number): string {
  if (year < 1 || year > 9999) throw new Error(`Year ${year} is outside 0001 to 9999.`);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// Days since 1970-01-01. The year is counted from 1 March so the leap day falls at its end; 400 years
// are always 146,097 days.
function toNumber(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

function fromNumber(n: number): string {
  if (!Number.isInteger(n) || n < MIN_DAY || n > MAX_DAY) throw new Error(`Day number ${n} is outside 0001-01-01 to 9999-12-31.`);
  const z = n + 719468;
  const era = Math.floor(z / 146097);
  const dayOfEra = z - era * 146097;
  const yearOfEra = Math.floor(
    (dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365,
  );
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shifted = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * shifted + 2) / 5) + 1;
  const month = shifted < 10 ? shifted + 3 : shifted - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  return write(year, month, day);
}

function dayNumber(day: string): number {
  const [y, m, d] = parts(day);
  return toNumber(y, m, d);
}

function whole(n: number, what: string): number {
  if (!Number.isInteger(n)) throw new Error(`${what} must be a whole number, not ${n}.`);
  return n;
}

/** The day n days after this one (before it, when n is negative). */
export function addDays(day: string, n: number): string {
  return fromNumber(dayNumber(day) + whole(n, 'A number of days'));
}

/** How many days from a to b: positive when b is the later day. The same way round as DuckDB's date_diff. */
export function diffDays(a: string, b: string): number {
  return dayNumber(b) - dayNumber(a);
}

/** 0 for Monday through 6 for Sunday. */
export function weekday(day: string): number {
  // 1970-01-01 was a Thursday.
  return (((dayNumber(day) + 3) % 7) + 7) % 7;
}

/** The first day of the period this day falls in. Weeks start on Monday; quarters are calendar quarters. */
export function startOf(day: string, grain: Grain): string {
  const [y, m] = parts(day);
  switch (grain) {
    case 'day':
      return day;
    case 'week':
      return addDays(day, -weekday(day));
    case 'month':
      return write(y, m, 1);
    case 'quarter':
      return write(y, m - ((m - 1) % 3), 1);
    case 'year':
      return write(y, 1, 1);
    default:
      throw new Error(`Not a grain: ${JSON.stringify(grain)}`);
  }
}

/** The last day of the period this day falls in. */
export function endOf(day: string, grain: Grain): string {
  const [y, m] = parts(day);
  switch (grain) {
    case 'day':
      return day;
    case 'week':
      return addDays(day, 6 - weekday(day));
    case 'month':
      return write(y, m, daysInMonth(y, m));
    case 'quarter': {
      const last = m - ((m - 1) % 3) + 2;
      return write(y, last, daysInMonth(y, last));
    }
    case 'year':
      return write(y, 12, 31);
    default:
      throw new Error(`Not a grain: ${JSON.stringify(grain)}`);
  }
}

/**
 * The day n periods on (back, when n is negative). Days and weeks are exact. For months, quarters and years
 * the day of the month is kept, or pulled back to the month's last day when the month is too short:
 * 2024-01-31 plus one month is 2024-02-29. That is what DuckDB does with "+ interval 1 month" too.
 * So the start of a period stays a start, but the end of one does not stay an end: use endOf for that.
 */
export function addPeriods(day: string, grain: Grain, n: number): string {
  whole(n, 'A number of periods');
  switch (grain) {
    case 'day':
      return addDays(day, n);
    case 'week':
      return addDays(day, 7 * n);
    case 'month':
      return addMonths(day, n);
    case 'quarter':
      return addMonths(day, 3 * n);
    case 'year':
      return addMonths(day, 12 * n);
    default:
      throw new Error(`Not a grain: ${JSON.stringify(grain)}`);
  }
}

function addMonths(day: string, n: number): string {
  const [y, m, d] = parts(day);
  const index = y * 12 + (m - 1) + n;
  const year = Math.floor(index / 12);
  const month = index - year * 12 + 1;
  if (year < 1 || year > 9999) throw new Error(`Year ${year} is outside 0001 to 9999.`);
  return write(year, month, Math.min(d, daysInMonth(year, month)));
}

// ------------------------------------------------------------------------------------------------ SQL

const NAME_PART = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Checks a table or column name that came from a file and returns it double-quoted, ready to go into SQL.
 * A name is letters, digits and underscores, not starting with a digit. One dot is allowed, for
 * schema.table: quoteName('core.dim_fund') is "core"."dim_fund".
 */
export function quoteName(name: string): string {
  const pieces = typeof name === 'string' ? name.split('.') : [];
  if (pieces.length < 1 || pieces.length > 2 || !pieces.every((p) => NAME_PART.test(p))) {
    throw new Error(
      `Not a usable name: ${JSON.stringify(name)}. A name is letters, digits and underscores, not starting with a digit, with at most one dot (schema.table).`,
    );
  }
  return pieces.map((p) => `"${p}"`).join('.');
}

/** A value as a SQL literal: null, true, 42, 'it''s'. */
export function quoteValue(value: Value): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Cannot write ${value} as a SQL value.`);
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'string') {
    if (value.includes('\0')) throw new Error('Cannot write text holding a NUL character as a SQL value.');
    return `'${value.replace(/'/g, "''")}'`;
  }
  throw new Error(`Cannot write a ${typeof value} as a SQL value.`);
}

// ------------------------------------------------------------------------------------------------ random

/**
 * A seeded random number generator (mulberry32). The same seed gives the same numbers, each 0 <= x < 1.
 * Fine for making up data; not for anything secret.
 */
export function rng(seed: number): () => number {
  if (!Number.isFinite(seed)) throw new Error(`A seed must be a number, not ${seed}.`);
  let state = Math.floor(seed) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  addDays,
  addPeriods,
  diffDays,
  endOf,
  hashText,
  isDay,
  parseCsv,
  quoteName,
  quoteValue,
  rng,
  startOf,
  toCsv,
  weekday,
} from '../../platform/text.ts';
import type { Grain, Value } from '../../platform/types.ts';

const GRAINS: Grain[] = ['day', 'week', 'month', 'quarter', 'year'];

// ------------------------------------------------------------------------------------------------ CSV

test('toCsv writes a header, \\n line ends and quotes only where needed', () => {
  const text = toCsv(
    ['id', 'name', 'amount', 'ok'],
    [
      [1, 'Ada', 12.5, true],
      [2, 'Smith, John', -3, false],
      [3, 'She said "hi"', null, null],
      [4, 'two\nlines', 0, true],
      [5, '', 1e21, false],
    ],
  );
  assert.equal(
    text,
    'id,name,amount,ok\n1,Ada,12.5,true\n2,"Smith, John",-3,false\n3,"She said ""hi""",,\n4,"two\nlines",0,true\n5,"",1e+21,false\n',
  );
});

test('toCsv with no rows is just the header', () => {
  assert.equal(toCsv(['a', 'b'], []), 'a,b\n');
});

test('toCsv refuses a row of the wrong length, no columns, and numbers that are not numbers', () => {
  assert.throws(() => toCsv(['a', 'b'], [[1, 2], [3]]), /Row 2 has 1 values but there are 2 columns/);
  assert.throws(() => toCsv([], []), /at least one column/);
  assert.throws(() => toCsv(['a'], [[NaN]]), /Cannot write NaN/);
  assert.throws(() => toCsv(['a'], [[Infinity]]), /Cannot write Infinity/);
});

test('parseCsv reads quotes, commas and line breaks inside values', () => {
  const parsed = parseCsv('id,name,note\n1,"Smith, John","said ""hi"""\n2,plain,"two\nlines"\n3,,\n');
  assert.deepEqual(parsed, {
    columns: ['id', 'name', 'note'],
    rows: [
      ['1', 'Smith, John', 'said "hi"'],
      ['2', 'plain', 'two\nlines'],
      ['3', '', ''],
    ],
  });
});

test('parseCsv takes \\r\\n and \\r line ends, a missing last line end and a byte order mark', () => {
  const want = { columns: ['a', 'b'], rows: [['1', 'x'], ['2', 'y']] };
  assert.deepEqual(parseCsv('a,b\r\n1,x\r\n2,y\r\n'), want);
  assert.deepEqual(parseCsv('a,b\r1,x\r2,y\r'), want);
  assert.deepEqual(parseCsv('a,b\n1,x\n2,y'), want);
  assert.deepEqual(parseCsv('\uFEFFa,b\n1,x\n2,y\n'), want);
  assert.deepEqual(parseCsv('a,b\n1,"x"\n2,"y"'), want);
});

test('parseCsv keeps a line break inside quotes as it was written', () => {
  assert.deepEqual(parseCsv('a\n"one\r\ntwo"\n"three\rfour"\n').rows, [['one\r\ntwo'], ['three\rfour']]);
});

test('parseCsv skips blank lines, except in a one-column file where they are empty values', () => {
  assert.deepEqual(parseCsv('a,b\n\n1,x\n\n\n2,y\n\n'), { columns: ['a', 'b'], rows: [['1', 'x'], ['2', 'y']] });
  assert.deepEqual(parseCsv('a\nx\n\n""\ny\n'), { columns: ['a'], rows: [['x'], [''], [''], ['y']] });
});

test('parseCsv leaves short and long rows as they are', () => {
  assert.deepEqual(parseCsv('a,b\n1\n1,2,3\n1,\n').rows, [['1'], ['1', '2', '3'], ['1', '']]);
});

test('parseCsv treats a quote in the middle of a plain field as a character', () => {
  assert.deepEqual(parseCsv('a,b\n5" pipe,x\n').rows, [['5" pipe', 'x']]);
});

test('parseCsv of nothing is nothing, and of a header alone has no rows', () => {
  assert.deepEqual(parseCsv(''), { columns: [], rows: [] });
  assert.deepEqual(parseCsv('\n\n'), { columns: [], rows: [] });
  assert.deepEqual(parseCsv('a,b\n'), { columns: ['a', 'b'], rows: [] });
  assert.deepEqual(parseCsv('a,b'), { columns: ['a', 'b'], rows: [] });
});

test('parseCsv says which record has a quote that never closes', () => {
  assert.throws(() => parseCsv('a,b\n1,x\n2,"never closed\n3,y\n'), /record 3 has a quoted field that never closes/);
});

// The pieces random values are built from: everything CSV finds awkward, plus some ordinary text.
const AWKWARD = ['"', '""', ',', '\n', '\r', '\r\n', ' ', '  ', '\t', "'", '\\', ';', '|', '\uFEFF', 'a', 'B', '0', '-1.5', 'null', 'é', '東', '\u{1D11E}', 'true'];

function awkwardText(next: () => number): string {
  const pieces = Math.floor(next() * 6);
  let out = '';
  for (let i = 0; i < pieces; i++) out += AWKWARD[Math.floor(next() * AWKWARD.length)];
  return out;
}

function awkwardValue(next: () => number): Value {
  const roll = next();
  if (roll < 0.1) return null;
  if (roll < 0.15) return next() < 0.5;
  if (roll < 0.25) return Math.round((next() - 0.5) * 2e6) / 100;
  if (roll < 0.3) return Math.floor((next() - 0.5) * 2 ** 53);
  return awkwardText(next);
}

test('property: any table written by toCsv is read back the same by parseCsv', () => {
  const next = rng(20260331);
  let cells = 0;
  for (let round = 0; round < 1500; round++) {
    const width = 1 + Math.floor(next() * 6);
    const height = Math.floor(next() * 9);
    const columns = Array.from({ length: width }, () => awkwardText(next));
    const rows = Array.from({ length: height }, () => Array.from({ length: width }, () => awkwardValue(next)));
    const text = toCsv(columns, rows);
    const parsed = parseCsv(text);
    const expected = rows.map((row) => row.map((value) => (value === null ? '' : String(value))));
    assert.deepEqual(parsed, { columns, rows: expected }, `round ${round}: ${JSON.stringify(text)}`);
    // Writing what was read gives the same text again, apart from the nulls that became empty strings.
    assert.deepEqual(parseCsv(toCsv(parsed.columns, parsed.rows)), parsed, `round ${round}, second pass`);
    cells += width * height;
  }
  assert.ok(cells > 20000, `only ${cells} values were tried`);
});

test('property: \\r\\n line ends read the same as \\n line ends', () => {
  const next = rng(7);
  for (let round = 0; round < 500; round++) {
    const width = 1 + Math.floor(next() * 4);
    // No line breaks inside the values here, so every \n in the text is a line end.
    const plain = () => awkwardText(next).replace(/[\r\n]/g, '_');
    const columns = Array.from({ length: width }, (_, i) => `c${i}`);
    const rows = Array.from({ length: Math.floor(next() * 6) }, () => Array.from({ length: width }, plain));
    const text = toCsv(columns, rows);
    assert.deepEqual(parseCsv(text.replace(/\n/g, '\r\n')), parseCsv(text));
  }
});

// ------------------------------------------------------------------------------------------------ hash

// FNV-1a, 64 bits, the slow way: one BigInt multiply for each UTF-8 byte.
function slowHash(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= BigInt(byte);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

test('hashText matches the published FNV-1a 64-bit values', () => {
  assert.equal(hashText(''), 'cbf29ce484222325');
  assert.equal(hashText('a'), 'af63dc4c8601ec8c');
  assert.equal(hashText('foobar'), '85944171f73967e8');
});

test('hashText is 16 hex characters, the same every time, and different for different text', () => {
  const text = 'id,name\n1,Ada\n';
  assert.match(hashText(text), /^[0-9a-f]{16}$/);
  assert.equal(hashText(text), hashText(text));
  assert.notEqual(hashText(text), hashText(text + ' '));
  assert.notEqual(hashText('ab'), hashText('ba'));
});

test('property: hashText agrees with a BigInt FNV-1a over the UTF-8 bytes', () => {
  const next = rng(99);
  const seen = new Set<string>();
  for (let round = 0; round < 3000; round++) {
    let text = awkwardText(next) + awkwardText(next);
    // Some longer text, some characters from all over Unicode, and now and then half of a surrogate pair.
    const extra = Math.floor(next() * 40);
    for (let i = 0; i < extra; i++) {
      const roll = next();
      if (roll < 0.02) text += String.fromCharCode(0xd800 + Math.floor(next() * 0x800));
      else if (roll < 0.5) text += String.fromCharCode(32 + Math.floor(next() * 95));
      else if (roll < 0.8) text += String.fromCharCode(Math.floor(next() * 0xd800));
      else text += String.fromCodePoint(0x10000 + Math.floor(next() * 0x100000));
    }
    const hash = hashText(text);
    assert.equal(hash, slowHash(text), `round ${round}: ${JSON.stringify(text)}`);
    seen.add(hash);
  }
  assert.ok(seen.size > 2900, `only ${seen.size} different hashes`);
});

// ------------------------------------------------------------------------------------------------ dates

test('isDay takes real days and nothing else', () => {
  for (const day of ['2026-03-31', '2024-02-29', '2000-02-29', '0001-01-01', '9999-12-31', '1970-01-01']) {
    assert.equal(isDay(day), true, day);
  }
  const bad: unknown[] = [
    '2025-02-29', '1900-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '2026-01-00', '2026-1-5', '26-01-05', '2026/01/05',
    '2026-01-05 ', ' 2026-01-05', '2026-01-05T00:00:00', '0000-01-01', '', 'today', null, undefined, 20260105, new Date(0),
  ];
  for (const value of bad) assert.equal(isDay(value), false, String(value));
});

test('addDays crosses month ends, year ends and leap days', () => {
  assert.equal(addDays('2026-03-31', 1), '2026-04-01');
  assert.equal(addDays('2025-12-31', 1), '2026-01-01');
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addDays('2024-02-28', 2), '2024-03-01');
  assert.equal(addDays('2025-02-28', 1), '2025-03-01');
  assert.equal(addDays('1900-02-28', 1), '1900-03-01');
  assert.equal(addDays('2000-02-28', 1), '2000-02-29');
  assert.equal(addDays('2026-01-01', -1), '2025-12-31');
  assert.equal(addDays('2026-03-31', 0), '2026-03-31');
  assert.equal(addDays('2025-01-01', 365), '2026-01-01');
  assert.equal(addDays('2024-01-01', 365), '2024-12-31');
  assert.equal(addDays('1970-01-01', -1), '1969-12-31');
});

test('diffDays counts from the first day to the second', () => {
  assert.equal(diffDays('2026-03-01', '2026-03-31'), 30);
  assert.equal(diffDays('2026-03-31', '2026-03-01'), -30);
  assert.equal(diffDays('2026-03-31', '2026-03-31'), 0);
  assert.equal(diffDays('2024-01-01', '2025-01-01'), 366);
  assert.equal(diffDays('2025-01-01', '2026-01-01'), 365);
  assert.equal(diffDays('1970-01-01', '2026-03-31'), 20543);
});

test('weekday is 0 on Monday and 6 on Sunday', () => {
  assert.equal(weekday('2026-03-30'), 0);
  assert.equal(weekday('2026-03-31'), 1);
  assert.equal(weekday('2026-04-05'), 6);
  assert.equal(weekday('1970-01-01'), 3);
  assert.equal(weekday('2000-01-01'), 5);
  assert.equal(weekday('2024-02-29'), 3);
  assert.equal(weekday('1969-12-28'), 6);
});

test('startOf and endOf for each grain', () => {
  const cases: [string, Grain, string, string][] = [
    ['2026-03-18', 'day', '2026-03-18', '2026-03-18'],
    ['2026-03-18', 'week', '2026-03-16', '2026-03-22'],
    ['2026-03-16', 'week', '2026-03-16', '2026-03-22'],
    ['2026-03-22', 'week', '2026-03-16', '2026-03-22'],
    ['2026-01-01', 'week', '2025-12-29', '2026-01-04'],
    ['2026-03-18', 'month', '2026-03-01', '2026-03-31'],
    ['2024-02-10', 'month', '2024-02-01', '2024-02-29'],
    ['2025-02-10', 'month', '2025-02-01', '2025-02-28'],
    ['2026-02-14', 'quarter', '2026-01-01', '2026-03-31'],
    ['2026-05-18', 'quarter', '2026-04-01', '2026-06-30'],
    ['2026-09-30', 'quarter', '2026-07-01', '2026-09-30'],
    ['2026-10-01', 'quarter', '2026-10-01', '2026-12-31'],
    ['2024-02-29', 'year', '2024-01-01', '2024-12-31'],
  ];
  for (const [day, grain, start, end] of cases) {
    assert.equal(startOf(day, grain), start, `startOf ${day} ${grain}`);
    assert.equal(endOf(day, grain), end, `endOf ${day} ${grain}`);
  }
});

test('addPeriods keeps the day of the month, or the month end when the month is short', () => {
  assert.equal(addPeriods('2026-03-18', 'day', 20), '2026-04-07');
  assert.equal(addPeriods('2026-03-18', 'week', 2), '2026-04-01');
  assert.equal(addPeriods('2026-03-18', 'week', -1), '2026-03-11');
  assert.equal(addPeriods('2026-03-01', 'month', 1), '2026-04-01');
  assert.equal(addPeriods('2026-01-01', 'month', -1), '2025-12-01');
  assert.equal(addPeriods('2024-01-31', 'month', 1), '2024-02-29');
  assert.equal(addPeriods('2025-01-31', 'month', 1), '2025-02-28');
  assert.equal(addPeriods('2026-03-31', 'month', -1), '2026-02-28');
  assert.equal(addPeriods('2026-01-31', 'month', 13), '2027-02-28');
  assert.equal(addPeriods('2026-01-01', 'quarter', 1), '2026-04-01');
  assert.equal(addPeriods('2026-01-01', 'quarter', -1), '2025-10-01');
  assert.equal(addPeriods('2025-11-30', 'quarter', 1), '2026-02-28');
  assert.equal(addPeriods('2024-02-29', 'year', 1), '2025-02-28');
  assert.equal(addPeriods('2024-02-29', 'year', 4), '2028-02-29');
  assert.equal(addPeriods('2026-03-31', 'year', -1), '2025-03-31');
  assert.equal(addPeriods('2026-03-31', 'month', 0), '2026-03-31');
});

test('the date helpers refuse what is not a day, a whole number or a grain', () => {
  assert.throws(() => addDays('2025-02-29', 1), /Not a day \(YYYY-MM-DD\): "2025-02-29"/);
  assert.throws(() => diffDays('2026-01-01', 'soon'), /Not a day/);
  assert.throws(() => weekday('2026-1-1'), /Not a day/);
  assert.throws(() => startOf('', 'month'), /Not a day/);
  assert.throws(() => addDays('2026-01-01', 1.5), /whole number/);
  assert.throws(() => addPeriods('2026-01-01', 'month', NaN), /whole number/);
  assert.throws(() => startOf('2026-01-01', 'fortnight' as Grain), /Not a grain/);
  assert.throws(() => addDays('9999-12-31', 1), /outside 0001-01-01 to 9999-12-31/);
  assert.throws(() => addPeriods('0001-01-15', 'month', -1), /outside 0001 to 9999/);
});

// A calendar built the slow way: one day at a time, with nothing but the lengths of the months.
interface SlowDay {
  text: string;
  year: number;
  month: number;
  day: number;
  /** 0 = Monday. */
  weekday: number;
}

function slowCalendar(fromYear: number, toYear: number, firstWeekday: number): SlowDay[] {
  const days: SlowDay[] = [];
  let weekdayNow = firstWeekday;
  for (let year = fromYear; year <= toYear; year++) {
    const leap = year % 400 === 0 || (year % 4 === 0 && year % 100 !== 0);
    const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    for (let month = 1; month <= 12; month++) {
      for (let day = 1; day <= lengths[month - 1]; day++) {
        const text = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        days.push({ text, year, month, day, weekday: weekdayNow });
        weekdayNow = (weekdayNow + 1) % 7;
      }
    }
  }
  return days;
}

function startsPeriod(d: SlowDay, grain: Grain): boolean {
  if (grain === 'day') return true;
  if (grain === 'week') return d.weekday === 0;
  if (grain === 'month') return d.day === 1;
  if (grain === 'quarter') return d.day === 1 && (d.month === 1 || d.month === 4 || d.month === 7 || d.month === 10);
  return d.day === 1 && d.month === 1;
}

// 1 January 1890 was a Wednesday.
const CALENDAR = slowCalendar(1890, 2110, 2);

test('property: date arithmetic agrees with a day-by-day walk from 1890 to 2110', () => {
  const index = new Map(CALENDAR.map((d, i) => [d.text, i]));
  // 221 years of 365 days and 53 leap days (1900 and 2100 have none); 80 years and 19 leap days before 1970.
  assert.equal(CALENDAR.length, 80718);
  assert.equal(index.get('1970-01-01'), 29219);

  // For every day and grain, where its period starts and ends, found by walking.
  const starts = GRAINS.map(() => new Array<number>(CALENDAR.length).fill(-1));
  const ends = GRAINS.map(() => new Array<number>(CALENDAR.length).fill(-1));
  GRAINS.forEach((grain, g) => {
    let start = -1;
    for (let i = 0; i < CALENDAR.length; i++) {
      if (startsPeriod(CALENDAR[i], grain)) start = i;
      starts[g][i] = start;
    }
    let end = -1;
    for (let i = CALENDAR.length - 1; i >= 0; i--) {
      if (i + 1 < CALENDAR.length && startsPeriod(CALENDAR[i + 1], grain)) end = i;
      ends[g][i] = end;
    }
  });

  let checked = 0;
  for (let i = 0; i < CALENDAR.length; i++) {
    const d = CALENDAR[i];
    assert.equal(isDay(d.text), true, d.text);
    assert.equal(weekday(d.text), d.weekday, `weekday ${d.text}`);
    assert.equal(diffDays('1970-01-01', d.text), i - 29219, `diffDays to ${d.text}`);
    if (i > 0) {
      assert.equal(addDays(CALENDAR[i - 1].text, 1), d.text, `the day after ${CALENDAR[i - 1].text}`);
      assert.equal(addDays(d.text, -1), CALENDAR[i - 1].text, `the day before ${d.text}`);
    }
    GRAINS.forEach((grain, g) => {
      // The first and last periods of the calendar are cut off, so they are left out.
      if (starts[g][i] >= 0) assert.equal(startOf(d.text, grain), CALENDAR[starts[g][i]].text, `startOf ${d.text} ${grain}`);
      if (ends[g][i] >= 0) assert.equal(endOf(d.text, grain), CALENDAR[ends[g][i]].text, `endOf ${d.text} ${grain}`);
    });
    checked++;
  }
  assert.equal(checked, CALENDAR.length);

  // Jumps of any size between random days, and whole periods on from random days.
  const next = rng(1890);
  const stepDays: Record<Grain, number> = { day: 1, week: 7, month: 0, quarter: 0, year: 0 };
  const stepMonths: Record<Grain, number> = { day: 0, week: 0, month: 1, quarter: 3, year: 12 };
  for (let round = 0; round < 20000; round++) {
    const a = Math.floor(next() * CALENDAR.length);
    const b = Math.floor(next() * CALENDAR.length);
    assert.equal(diffDays(CALENDAR[a].text, CALENDAR[b].text), b - a);
    assert.equal(addDays(CALENDAR[a].text, b - a), CALENDAR[b].text);

    const from = CALENDAR[a];
    const grain = GRAINS[Math.floor(next() * GRAINS.length)];
    const n = Math.floor(next() * 61) - 30;
    let expected: string | undefined;
    if (stepDays[grain] > 0) {
      expected = CALENDAR[a + n * stepDays[grain]]?.text;
    } else {
      // Step the month one at a time, then find that month's day by walking back from its last day.
      let year = from.year;
      let month = from.month;
      for (let s = 0; s < Math.abs(n) * stepMonths[grain]; s++) {
        month += n > 0 ? 1 : -1;
        if (month === 13) [year, month] = [year + 1, 1];
        if (month === 0) [year, month] = [year - 1, 12];
      }
      const first = index.get(`${year}-${String(month).padStart(2, '0')}-01`);
      if (first !== undefined && ends[2][first] >= 0) {
        let at = ends[2][first];
        while (CALENDAR[at].day > from.day) at--;
        expected = CALENDAR[at].text;
      }
    }
    if (expected !== undefined) assert.equal(addPeriods(from.text, grain, n), expected, `${from.text} + ${n} ${grain}`);
  }
});

test('property: day counts agree with the JS Date for any year from 0001 to 9999', () => {
  const next = rng(1);
  for (let round = 0; round < 20000; round++) {
    const year = 1 + Math.floor(next() * 9999);
    const month = 1 + Math.floor(next() * 12);
    const day = 1 + Math.floor(next() * 31);
    const text = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    const real = date.getUTCMonth() === month - 1;
    assert.equal(isDay(text), real, text);
    if (!real) continue;
    const number = date.getTime() / 86400000;
    assert.equal(diffDays('1970-01-01', text), number, text);
    assert.equal(addDays('1970-01-01', number), text);
    assert.equal(weekday(text), (date.getUTCDay() + 6) % 7, text);
  }
});

// ------------------------------------------------------------------------------------------------ SQL

test('quoteName double-quotes a checked name, with one dot allowed', () => {
  assert.equal(quoteName('revenue'), '"revenue"');
  assert.equal(quoteName('core.dim_fund'), '"core"."dim_fund"');
  assert.equal(quoteName('raw.crm__deals'), '"raw"."crm__deals"');
  assert.equal(quoteName('_seq'), '"_seq"');
  assert.equal(quoteName('Q4_2025'), '"Q4_2025"');
});

test('quoteName refuses anything that could break out of the quotes', () => {
  const bad = [
    '', ' ', 'a b', 'a"b', "a'b", 'a-b', '1a', 'a.b.c', 'a.', '.a', 'a..b', 'a;drop table x', 'a--', 'a/*', 'naïve', 'a\nb', 'core.dim fund', '"a"',
  ];
  for (const name of bad) assert.throws(() => quoteName(name), /Not a usable name/, JSON.stringify(name));
  assert.throws(() => quoteName(undefined as unknown as string), /Not a usable name/);
  assert.throws(() => quoteName('drop table x'), /"drop table x"/);
});

test('quoteValue writes each kind of value as a SQL literal', () => {
  assert.equal(quoteValue(null), 'null');
  assert.equal(quoteValue(true), 'true');
  assert.equal(quoteValue(false), 'false');
  assert.equal(quoteValue(42), '42');
  assert.equal(quoteValue(-1.5), '-1.5');
  assert.equal(quoteValue(0), '0');
  assert.equal(quoteValue(-0), '0');
  assert.equal(quoteValue(1e21), '1e+21');
  assert.equal(quoteValue('plain'), "'plain'");
  assert.equal(quoteValue("it's"), "'it''s'");
  assert.equal(quoteValue("'; drop table x; --"), "'''; drop table x; --'");
  assert.equal(quoteValue(''), "''");
  assert.equal(quoteValue('2026-03-31'), "'2026-03-31'");
  assert.equal(quoteValue('back\\slash "double"'), "'back\\slash \"double\"'");
});

test('quoteValue refuses what has no SQL literal', () => {
  assert.throws(() => quoteValue(NaN), /Cannot write NaN/);
  assert.throws(() => quoteValue(-Infinity), /Cannot write -Infinity/);
  assert.throws(() => quoteValue('a\0b'), /NUL/);
  assert.throws(() => quoteValue(undefined as unknown as Value), /Cannot write a undefined/);
  assert.throws(() => quoteValue({} as unknown as Value), /Cannot write a object/);
});

test('property: a quoted string always ends where it should', () => {
  // Read the literal back the way a SQL scanner does: '' is a quote, a lone ' ends the string.
  const next = rng(5);
  for (let round = 0; round < 5000; round++) {
    const text = (awkwardText(next) + (next() < 0.5 ? "'" : '') + awkwardText(next) + (next() < 0.3 ? "''" : '')).replace(/\0/g, '');
    const literal = quoteValue(text);
    assert.equal(literal[0], "'");
    let i = 1;
    let read = '';
    for (;;) {
      assert.ok(i < literal.length, `the string never closed: ${literal}`);
      if (literal[i] !== "'") {
        read += literal[i++];
      } else if (literal[i + 1] === "'") {
        read += "'";
        i += 2;
      } else {
        break;
      }
    }
    assert.equal(i, literal.length - 1, `text after the closing quote: ${literal}`);
    assert.equal(read, text);
  }
});

// ------------------------------------------------------------------------------------------------ random

// mulberry32 written with BigInt, so none of the 32-bit tricks are shared with the real one.
function slowRng(seed: number): () => number {
  const mask = 0xffffffffn;
  let state = BigInt(seed >>> 0);
  return () => {
    state = (state + 0x6d2b79f5n) & mask;
    let t = state;
    t = ((t ^ (t >> 15n)) * (t | 1n)) & mask;
    t = (t ^ ((t + (((t ^ (t >> 7n)) * (t | 61n)) & mask)) & mask)) & mask;
    return Number((t ^ (t >> 14n)) & mask) / 4294967296;
  };
}

test('rng gives the same numbers for the same seed and different ones for another', () => {
  const a = rng(42);
  const b = rng(42);
  const c = rng(43);
  const first = Array.from({ length: 20 }, () => a());
  assert.deepEqual(Array.from({ length: 20 }, () => b()), first);
  assert.notDeepEqual(Array.from({ length: 20 }, () => c()), first);
  assert.equal(new Set(first).size, 20);
});

test('property: rng agrees with a BigInt mulberry32 and stays in 0 <= x < 1', () => {
  const seeds = [0, 1, 42, 20260331, 0x7fffffff, 0xffffffff, -1, 2 ** 32 + 5];
  const pick = rng(11);
  for (let i = 0; i < 40; i++) seeds.push(Math.floor(pick() * 2 ** 32));
  for (const seed of seeds) {
    const fast = rng(seed);
    const slow = slowRng(seed);
    for (let i = 0; i < 500; i++) {
      const x = fast();
      assert.ok(x >= 0 && x < 1, `seed ${seed} gave ${x}`);
      assert.equal(x, slow(), `seed ${seed}, draw ${i}`);
    }
  }
});

test('rng spreads its numbers evenly enough to make data from', () => {
  const next = rng(2026);
  const buckets = new Array<number>(10).fill(0);
  let sum = 0;
  const draws = 100000;
  for (let i = 0; i < draws; i++) {
    const x = next();
    buckets[Math.floor(x * 10)]++;
    sum += x;
  }
  assert.ok(Math.abs(sum / draws - 0.5) < 0.005, `mean ${sum / draws}`);
  for (const count of buckets) assert.ok(Math.abs(count - draws / 10) < 500, `a bucket holds ${count}`);
});

test('rng refuses a seed that is not a number', () => {
  assert.throws(() => rng(NaN), /seed must be a number/);
});

// What an Engine adapter must return, written down as cases. The Node adapter (engine-node.ts) and the
// website's adapter over DuckDB-Wasm are both run against this list, so the same SQL gives the same values
// in a terminal and in a browser.
//
// A case stands alone: it makes any table it needs under a name starting conf_, so the cases can share one
// engine and run in any order. None needs an extension.
//
// The rules the cases pin down, beyond the SQL itself:
//  - whole numbers of every width, HUGEINT included, come back as a JS number
//  - DECIMAL and DOUBLE come back as a JS number; a DECIMAL is the nearest double to its exact value
//  - DATE is 'YYYY-MM-DD'; TIMESTAMP is 'YYYY-MM-DD HH:MM:SS' with any fraction of a second dropped
//  - a column's type is DuckDB's own name for it, and is reported even when there are no rows
//  - when two columns share a name, the second is "name:1", the third "name:2"
//  - a list, struct or map in a result is an error, and so is a whole number too large for a JS number

import type { Column, Engine, Result, Row } from './types.ts';

export interface ConformanceCase {
  name: string;
  /** Files to hand to putFile before anything runs. */
  files?: { path: string; text: string }[];
  /** Statements to run with exec before the query. */
  setup?: string;
  sql: string;
  /** The exact rows, in order. */
  expect: Result['rows'];
  /** The exact columns, where the case pins them down. */
  columns?: Column[];
}

/** A query the adapter must refuse, with what its message has to say. */
export interface ConformanceError {
  name: string;
  setup?: string;
  sql: string;
  message: RegExp;
}

const PEOPLE_CSV = [
  'id,name,amount,joined,seen_at,active,score',
  '1,Ada,1250.50,2025-01-15,2025-01-15 09:30:00,true,0.5',
  '2,"Smith, John",-20.00,2024-02-29,2024-02-29 23:59:59,false,1.25',
  '3,"She said ""hi""",,,,,',
  '4,"two\nlines",0.10,2026-03-31,2026-03-31 00:00:00,true,-3',
  '',
].join('\n');

const NOTES_CSV = 'code,note\na,\nb,""\nc,Zoë\n';

const SALES_SETUP = `
create or replace table conf_sales (region varchar, day date, units bigint, amount decimal(18,2));
insert into conf_sales values
  ('North', date '2026-01-05', 3, 30.10),
  ('North', date '2026-01-20', 1, 9.95),
  ('North', date '2026-02-03', 4, 41.00),
  ('South', date '2026-01-07', 2, 19.90),
  ('South', date '2026-02-11', 5, 50.05),
  ('South', date '2026-02-11', 1, -10.00)`;

export const CONFORMANCE: ConformanceCase[] = [
  // ---------------------------------------------------------------------------------------------- whole numbers
  {
    name: 'signed integers of every width, at their lowest',
    sql: `select (-128)::tinyint as t, (-32768)::smallint as s, (-2147483648)::integer as i, (-9007199254740991)::bigint as b`,
    expect: [{ t: -128, s: -32768, i: -2147483648, b: -9007199254740991 }],
    columns: [
      { name: 't', type: 'TINYINT' },
      { name: 's', type: 'SMALLINT' },
      { name: 'i', type: 'INTEGER' },
      { name: 'b', type: 'BIGINT' },
    ],
  },
  {
    name: 'signed integers of every width, at their highest',
    sql: `select 127::tinyint as t, 32767::smallint as s, 2147483647::integer as i, 9007199254740991::bigint as b`,
    expect: [{ t: 127, s: 32767, i: 2147483647, b: 9007199254740991 }],
  },
  {
    name: 'unsigned integers of every width',
    sql: `select 255::utinyint as t, 65535::usmallint as s, 4294967295::uinteger as i, 9007199254740991::ubigint as b`,
    expect: [{ t: 255, s: 65535, i: 4294967295, b: 9007199254740991 }],
    columns: [
      { name: 't', type: 'UTINYINT' },
      { name: 's', type: 'USMALLINT' },
      { name: 'i', type: 'UINTEGER' },
      { name: 'b', type: 'UBIGINT' },
    ],
  },
  {
    name: 'HUGEINT as a number, negative and large',
    sql: `select 42::hugeint as small, (-9007199254740991)::hugeint as low, 9007199254740991::hugeint as high, 7::uhugeint as unsigned`,
    expect: [{ small: 42, low: -9007199254740991, high: 9007199254740991, unsigned: 7 }],
    columns: [
      { name: 'small', type: 'HUGEINT' },
      { name: 'low', type: 'HUGEINT' },
      { name: 'high', type: 'HUGEINT' },
      { name: 'unsigned', type: 'UHUGEINT' },
    ],
  },
  {
    name: 'sum of BIGINT widens to HUGEINT and is still a number',
    setup: SALES_SETUP,
    sql: `select sum(units) as units, sum(units * 1000000000) as scaled from conf_sales`,
    expect: [{ units: 16, scaled: 16000000000 }],
    columns: [
      { name: 'units', type: 'HUGEINT' },
      { name: 'scaled', type: 'HUGEINT' },
    ],
  },
  {
    name: 'count(*), count of a column and count distinct are BIGINT',
    sql: `select count(*) as n, count(x) as filled, count(distinct x) as different from (values (1), (1), (2), (null)) as t(x)`,
    expect: [{ n: 4, filled: 3, different: 2 }],
    columns: [
      { name: 'n', type: 'BIGINT' },
      { name: 'filled', type: 'BIGINT' },
      { name: 'different', type: 'BIGINT' },
    ],
  },
  {
    name: 'dividing whole numbers: / gives a DOUBLE, // stays whole',
    sql: `select 7 / 2 as halves, 7 // 2 as floored, 7 % 2 as rest`,
    expect: [{ halves: 3.5, floored: 3, rest: 1 }],
    columns: [
      { name: 'halves', type: 'DOUBLE' },
      { name: 'floored', type: 'INTEGER' },
      { name: 'rest', type: 'INTEGER' },
    ],
  },

  // ---------------------------------------------------------------------------------------------- decimals and doubles
  {
    name: 'DECIMAL(18,2): pennies, a negative, zero and a large amount',
    sql: `select 0.10::decimal(18,2) as dime, (-0.01)::decimal(18,2) as owed, 0::decimal(18,2) as nothing, 123456789012345.67::decimal(18,2) as large`,
    expect: [{ dime: 0.1, owed: -0.01, nothing: 0, large: 123456789012345.67 }],
    columns: [
      { name: 'dime', type: 'DECIMAL(18,2)' },
      { name: 'owed', type: 'DECIMAL(18,2)' },
      { name: 'nothing', type: 'DECIMAL(18,2)' },
      { name: 'large', type: 'DECIMAL(18,2)' },
    ],
  },
  {
    name: 'sum of DECIMAL(18,2) is exact and widens to DECIMAL(38,2)',
    setup: SALES_SETUP,
    sql: `select sum(amount) as total, sum(amount) filter (where region = 'South') as south from conf_sales`,
    expect: [{ total: 141, south: 59.95 }],
    columns: [
      { name: 'total', type: 'DECIMAL(38,2)' },
      { name: 'south', type: 'DECIMAL(38,2)' },
    ],
  },
  {
    name: 'adding DECIMALs does not pick up binary noise',
    sql: `select 0.10::decimal(18,2) + 0.20::decimal(18,2) as exact, 0.1::double + 0.2::double as noisy`,
    expect: [{ exact: 0.3, noisy: 0.30000000000000004 }],
  },
  {
    name: 'a cast to DECIMAL(18,2) rounds halves away from zero',
    sql: `select cast(0.125 as decimal(18,2)) as up, cast(-0.125 as decimal(18,2)) as down, cast(2.675 as decimal(18,2)) as half, round(1234.5678::decimal(18,4), 2) as rounded`,
    expect: [{ up: 0.13, down: -0.13, half: 2.68, rounded: 1234.57 }],
  },
  {
    name: 'DECIMALs of other sizes',
    sql: `select 1.23456::decimal(10,5) as fine, 12345678901234567890.5::decimal(38,1) as wide, 5::decimal(4,0) as whole`,
    expect: [{ fine: 1.23456, wide: Number('12345678901234567890.5'), whole: 5 }],
    columns: [
      { name: 'fine', type: 'DECIMAL(10,5)' },
      { name: 'wide', type: 'DECIMAL(38,1)' },
      { name: 'whole', type: 'DECIMAL(4,0)' },
    ],
  },
  {
    name: 'DECIMAL arithmetic: times a count, and a ratio as a DOUBLE',
    sql: `select 19.99::decimal(18,2) * 3 as line_total, 1::decimal(18,2) / 4::decimal(18,2) as share, 10.00::decimal(18,2) / 4 as each`,
    expect: [{ line_total: 59.97, share: 0.25, each: 2.5 }],
  },
  {
    name: 'DOUBLE: small, large, negative and a third',
    sql: `select 0.5::double as half, 1e300::double as large, (-2.5)::double as negative, 1::double / 3 as third`,
    expect: [{ half: 0.5, large: 1e300, negative: -2.5, third: 0.3333333333333333 }],
    columns: [
      { name: 'half', type: 'DOUBLE' },
      { name: 'large', type: 'DOUBLE' },
      { name: 'negative', type: 'DOUBLE' },
      { name: 'third', type: 'DOUBLE' },
    ],
  },
  {
    name: 'FLOAT widens to the double nearest its 32-bit value',
    sql: `select 0.5::float as exact, 0.1::float as inexact`,
    expect: [{ exact: 0.5, inexact: 0.10000000149011612 }],
    columns: [
      { name: 'exact', type: 'FLOAT' },
      { name: 'inexact', type: 'FLOAT' },
    ],
  },
  {
    name: 'avg() is a DOUBLE, over whole numbers and over DECIMALs',
    sql: `select avg(n) as of_ints, avg(d) as of_decimals from (values (1, 10.00::decimal(18,2)), (2, 20.00), (4, 40.00)) as t(n, d)`,
    expect: [{ of_ints: 7 / 3, of_decimals: 70 / 3 }],
    columns: [
      { name: 'of_ints', type: 'DOUBLE' },
      { name: 'of_decimals', type: 'DOUBLE' },
    ],
  },
  {
    name: 'aggregates over no rows: sums are null, a count is 0',
    setup: SALES_SETUP,
    sql: `select sum(units) as units, sum(amount) as amount, avg(amount) as mean, count(*) as n, min(day) as first from conf_sales where region = 'West'`,
    expect: [{ units: null, amount: null, mean: null, n: 0, first: null }],
    columns: [
      { name: 'units', type: 'HUGEINT' },
      { name: 'amount', type: 'DECIMAL(38,2)' },
      { name: 'mean', type: 'DOUBLE' },
      { name: 'n', type: 'BIGINT' },
      { name: 'first', type: 'DATE' },
    ],
  },

  // ---------------------------------------------------------------------------------------------- dates and timestamps
  {
    name: 'DATE: a literal, a cast from a string, a leap day',
    sql: `select date '2026-03-31' as literal, '2024-02-29'::date as leap, cast('2025-12-31' as date) as year_end, date '1969-07-20' as before_1970`,
    expect: [{ literal: '2026-03-31', leap: '2024-02-29', year_end: '2025-12-31', before_1970: '1969-07-20' }],
    columns: [
      { name: 'literal', type: 'DATE' },
      { name: 'leap', type: 'DATE' },
      { name: 'year_end', type: 'DATE' },
      { name: 'before_1970', type: 'DATE' },
    ],
  },
  {
    name: 'DATE arithmetic: plus days is a DATE, a difference is a whole number',
    sql: `select date '2024-02-28' + 2 as later, date '2024-03-01' - date '2024-02-01' as days_between, date_diff('day', date '2025-12-31', date '2026-03-31') as elapsed, last_day(date '2024-02-10') as month_end`,
    expect: [{ later: '2024-03-01', days_between: 29, elapsed: 90, month_end: '2024-02-29' }],
    columns: [
      { name: 'later', type: 'DATE' },
      { name: 'days_between', type: 'BIGINT' },
      { name: 'elapsed', type: 'BIGINT' },
      { name: 'month_end', type: 'DATE' },
    ],
  },
  {
    name: 'date_trunc of a DATE is a TIMESTAMP at midnight; weeks start on Monday',
    sql: `select date_trunc('week', date '2026-03-18') as week, date_trunc('month', date '2026-03-18') as month, date_trunc('quarter', date '2026-05-18') as quarter, date_trunc('year', date '2026-03-18') as year`,
    expect: [{ week: '2026-03-16 00:00:00', month: '2026-03-01 00:00:00', quarter: '2026-04-01 00:00:00', year: '2026-01-01 00:00:00' }],
    columns: [
      { name: 'week', type: 'TIMESTAMP' },
      { name: 'month', type: 'TIMESTAMP' },
      { name: 'quarter', type: 'TIMESTAMP' },
      { name: 'year', type: 'TIMESTAMP' },
    ],
  },
  {
    name: 'date_trunc cast back to a DATE',
    sql: `select date_trunc('month', date '2024-02-29')::date as month, date_trunc('quarter', timestamp '2025-11-30 18:45:10')::date as quarter`,
    expect: [{ month: '2024-02-01', quarter: '2025-10-01' }],
    columns: [
      { name: 'month', type: 'DATE' },
      { name: 'quarter', type: 'DATE' },
    ],
  },
  {
    name: 'a month added to the 31st lands on the month end, as a TIMESTAMP',
    sql: `select date '2024-01-31' + interval 1 month as leap_feb, (date '2025-01-31' + interval 1 month)::date as plain_feb`,
    expect: [{ leap_feb: '2024-02-29 00:00:00', plain_feb: '2025-02-28' }],
    columns: [
      { name: 'leap_feb', type: 'TIMESTAMP' },
      { name: 'plain_feb', type: 'DATE' },
    ],
  },
  {
    name: 'TIMESTAMP: zero seconds, midnight, the last second of a day, before 1970',
    sql: `select timestamp '2026-03-31 09:30:00' as zero_seconds, timestamp '2026-01-01 00:00:00' as midnight, timestamp '2024-02-29 23:59:59' as last_second, timestamp '1969-12-31 23:59:59' as before_1970`,
    expect: [
      {
        zero_seconds: '2026-03-31 09:30:00',
        midnight: '2026-01-01 00:00:00',
        last_second: '2024-02-29 23:59:59',
        before_1970: '1969-12-31 23:59:59',
      },
    ],
    columns: [
      { name: 'zero_seconds', type: 'TIMESTAMP' },
      { name: 'midnight', type: 'TIMESTAMP' },
      { name: 'last_second', type: 'TIMESTAMP' },
      { name: 'before_1970', type: 'TIMESTAMP' },
    ],
  },
  {
    name: 'TIMESTAMP: a fraction of a second is dropped, not rounded',
    sql: `select timestamp '2026-03-31 09:30:15.999' as late, timestamp '1969-12-31 23:59:59.5' as before_1970`,
    expect: [{ late: '2026-03-31 09:30:15', before_1970: '1969-12-31 23:59:59' }],
  },
  {
    name: 'TIMESTAMP from a DATE and from a string',
    sql: `select cast(date '2026-03-31' as timestamp) as from_date, '2026-03-31 17:05:09'::timestamp as from_text, cast(timestamp '2026-03-31 17:05:09' as date) as back_to_date`,
    expect: [{ from_date: '2026-03-31 00:00:00', from_text: '2026-03-31 17:05:09', back_to_date: '2026-03-31' }],
  },
  {
    name: 'parts of a date are BIGINT; strftime is text',
    sql: `select year(date '2026-03-31') as y, quarter(date '2026-03-31') as q, month(date '2026-03-31') as m, isodow(date '2026-03-31') as weekday, strftime(date '2026-03-31', '%Y-%m') as label`,
    expect: [{ y: 2026, q: 1, m: 3, weekday: 2, label: '2026-03' }],
    columns: [
      { name: 'y', type: 'BIGINT' },
      { name: 'q', type: 'BIGINT' },
      { name: 'm', type: 'BIGINT' },
      { name: 'weekday', type: 'BIGINT' },
      { name: 'label', type: 'VARCHAR' },
    ],
  },
  {
    name: 'generate_series over dates gives TIMESTAMPs, across a leap day',
    sql: `select d as at, d::date as day from generate_series(date '2024-02-27', date '2024-03-01', interval 1 day) as t(d) order by d`,
    expect: [
      { at: '2024-02-27 00:00:00', day: '2024-02-27' },
      { at: '2024-02-28 00:00:00', day: '2024-02-28' },
      { at: '2024-02-29 00:00:00', day: '2024-02-29' },
      { at: '2024-03-01 00:00:00', day: '2024-03-01' },
    ],
    columns: [
      { name: 'at', type: 'TIMESTAMP' },
      { name: 'day', type: 'DATE' },
    ],
  },
  {
    name: 'generate_series over months and over whole numbers',
    sql: `select i, (date '2025-11-01' + to_months(i::integer))::date as month from generate_series(0, 3) as t(i) order by i`,
    expect: [
      { i: 0, month: '2025-11-01' },
      { i: 1, month: '2025-12-01' },
      { i: 2, month: '2026-01-01' },
      { i: 3, month: '2026-02-01' },
    ],
    columns: [
      { name: 'i', type: 'BIGINT' },
      { name: 'month', type: 'DATE' },
    ],
  },

  // ---------------------------------------------------------------------------------------------- booleans, text, nulls
  {
    name: 'BOOLEAN: literals and comparisons',
    sql: `select true as yes, false as no, 2 > 1 as bigger, 'a' = 'b' as same, null::boolean is null as missing`,
    expect: [{ yes: true, no: false, bigger: true, same: false, missing: true }],
    columns: [
      { name: 'yes', type: 'BOOLEAN' },
      { name: 'no', type: 'BOOLEAN' },
      { name: 'bigger', type: 'BOOLEAN' },
      { name: 'same', type: 'BOOLEAN' },
      { name: 'missing', type: 'BOOLEAN' },
    ],
  },
  {
    name: 'VARCHAR: quotes, a comma, a line break and an empty string',
    sql: `select 'it''s' as single, 'say "hi"' as double, 'a,b' as comma, 'one' || chr(10) || 'two' as lines, '' as empty, '  padded ' as spaces`,
    expect: [{ single: "it's", double: 'say "hi"', comma: 'a,b', lines: 'one\ntwo', empty: '', spaces: '  padded ' }],
    columns: [
      { name: 'single', type: 'VARCHAR' },
      { name: 'double', type: 'VARCHAR' },
      { name: 'comma', type: 'VARCHAR' },
      { name: 'lines', type: 'VARCHAR' },
      { name: 'empty', type: 'VARCHAR' },
      { name: 'spaces', type: 'VARCHAR' },
    ],
  },
  {
    name: 'VARCHAR: text outside ASCII, and its length in characters',
    sql: `select 'Zoë Müller' as accents, '東京' as kanji, 'Ελλάδα' as greek, '𝄞' as beyond_16_bits, length('naïve café') as chars, upper('zoë') as shouted`,
    expect: [{ accents: 'Zoë Müller', kanji: '東京', greek: 'Ελλάδα', beyond_16_bits: '\u{1D11E}', chars: 10, shouted: 'ZOË' }],
  },
  {
    name: 'NULL in every type, with the type still reported',
    sql: `select cast(null as bigint) as b, cast(null as hugeint) as h, cast(null as decimal(18,2)) as d, cast(null as double) as f, cast(null as date) as day, cast(null as timestamp) as at, cast(null as boolean) as flag, cast(null as varchar) as s`,
    expect: [{ b: null, h: null, d: null, f: null, day: null, at: null, flag: null, s: null }],
    columns: [
      { name: 'b', type: 'BIGINT' },
      { name: 'h', type: 'HUGEINT' },
      { name: 'd', type: 'DECIMAL(18,2)' },
      { name: 'f', type: 'DOUBLE' },
      { name: 'day', type: 'DATE' },
      { name: 'at', type: 'TIMESTAMP' },
      { name: 'flag', type: 'BOOLEAN' },
      { name: 's', type: 'VARCHAR' },
    ],
  },
  {
    name: 'a bare null, coalesce and nullif',
    sql: `select null as nothing, coalesce(null, 'fallback') as filled, nullif('same', 'same') as emptied, coalesce(cast(null as decimal(18,2)), 0) as zeroed`,
    expect: [{ nothing: null, filled: 'fallback', emptied: null, zeroed: 0 }],
  },
  {
    name: 'NULLs mixed with values down a column of each type',
    sql: `select * from (values (1, 1.50::decimal(18,2), date '2026-01-01', true, 'a'), (2, null, null, null, null), (null, 2.25, date '2026-01-03', false, 'c')) as t(n, amount, day, flag, s) order by s nulls last`,
    expect: [
      { n: 1, amount: 1.5, day: '2026-01-01', flag: true, s: 'a' },
      { n: null, amount: 2.25, day: '2026-01-03', flag: false, s: 'c' },
      { n: 2, amount: null, day: null, flag: null, s: null },
    ],
  },
  {
    name: 'NULLs sort last, going up and going down',
    sql: `select x, row_number() over (order by x desc) as from_top from (values (2), (null), (1)) as t(x) order by x`,
    expect: [
      { x: 1, from_top: 2 },
      { x: 2, from_top: 1 },
      { x: null, from_top: 3 },
    ],
  },
  {
    name: 'text sorts by code point: capitals before lower case',
    sql: `select s from (values ('b'), ('A'), ('a'), ('B'), ('é'), ('10'), ('9')) as t(s) order by s`,
    expect: [{ s: '10' }, { s: '9' }, { s: 'A' }, { s: 'B' }, { s: 'a' }, { s: 'b' }, { s: 'é' }],
  },

  // ---------------------------------------------------------------------------------------------- empty results and names
  {
    name: 'no rows: the columns and their types are still reported',
    sql: `select 1::bigint as id, 'x' as name, date '2026-01-01' as day, 1.00::decimal(18,2) as amount where false`,
    expect: [],
    columns: [
      { name: 'id', type: 'BIGINT' },
      { name: 'name', type: 'VARCHAR' },
      { name: 'day', type: 'DATE' },
      { name: 'amount', type: 'DECIMAL(18,2)' },
    ],
  },
  {
    name: 'an empty table: every column type by name',
    setup: `create or replace table conf_empty (id bigint, name varchar, amount decimal(18,2), ratio double, day date, seen_at timestamp, ok boolean)`,
    sql: `select * from conf_empty order by id`,
    expect: [],
    columns: [
      { name: 'id', type: 'BIGINT' },
      { name: 'name', type: 'VARCHAR' },
      { name: 'amount', type: 'DECIMAL(18,2)' },
      { name: 'ratio', type: 'DOUBLE' },
      { name: 'day', type: 'DATE' },
      { name: 'seen_at', type: 'TIMESTAMP' },
      { name: 'ok', type: 'BOOLEAN' },
    ],
  },
  {
    name: 'two columns with one name: the second is renamed',
    sql: `select 1 as a, 2 as a, 3 as b, 4 as a`,
    expect: [{ a: 1, 'a:1': 2, b: 3, 'a:2': 4 }],
    columns: [
      { name: 'a', type: 'INTEGER' },
      { name: 'a:1', type: 'INTEGER' },
      { name: 'b', type: 'INTEGER' },
      { name: 'a:2', type: 'INTEGER' },
    ],
  },
  {
    name: 'column names keep their case and may hold spaces',
    sql: `select 1 as "Total Revenue", 2 as lower_case, 3 as "MixedCase"`,
    expect: [{ 'Total Revenue': 1, lower_case: 2, MixedCase: 3 }],
  },

  // ---------------------------------------------------------------------------------------------- files
  {
    name: 'putFile then read_csv with a header and explicit types',
    files: [{ path: 'conformance/people.csv', text: PEOPLE_CSV }],
    sql: `select *
from read_csv('conformance/people.csv', header = true, columns = {'id': 'BIGINT', 'name': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'joined': 'DATE', 'seen_at': 'TIMESTAMP', 'active': 'BOOLEAN', 'score': 'DOUBLE'})
order by id`,
    expect: [
      { id: 1, name: 'Ada', amount: 1250.5, joined: '2025-01-15', seen_at: '2025-01-15 09:30:00', active: true, score: 0.5 },
      { id: 2, name: 'Smith, John', amount: -20, joined: '2024-02-29', seen_at: '2024-02-29 23:59:59', active: false, score: 1.25 },
      { id: 3, name: 'She said "hi"', amount: null, joined: null, seen_at: null, active: null, score: null },
      { id: 4, name: 'two\nlines', amount: 0.1, joined: '2026-03-31', seen_at: '2026-03-31 00:00:00', active: true, score: -3 },
    ],
    columns: [
      { name: 'id', type: 'BIGINT' },
      { name: 'name', type: 'VARCHAR' },
      { name: 'amount', type: 'DECIMAL(18,2)' },
      { name: 'joined', type: 'DATE' },
      { name: 'seen_at', type: 'TIMESTAMP' },
      { name: 'active', type: 'BOOLEAN' },
      { name: 'score', type: 'DOUBLE' },
    ],
  },
  {
    name: 'read_csv straight into an aggregate',
    files: [{ path: 'conformance/people.csv', text: PEOPLE_CSV }],
    sql: `select count(*) as people, sum(amount) as amount, max(joined) as latest
from read_csv('conformance/people.csv', header = true, columns = {'id': 'BIGINT', 'name': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'joined': 'DATE', 'seen_at': 'TIMESTAMP', 'active': 'BOOLEAN', 'score': 'DOUBLE'})`,
    expect: [{ people: 4, amount: 1230.6, latest: '2026-03-31' }],
  },
  {
    name: 'read_csv: an empty field is NULL, and so is "" unless told otherwise',
    files: [{ path: 'conformance/notes.csv', text: NOTES_CSV }],
    sql: `select a.code, a.note as by_default, b.note as kept_apart
from read_csv('conformance/notes.csv', header = true, columns = {'code': 'VARCHAR', 'note': 'VARCHAR'}) as a
join read_csv('conformance/notes.csv', header = true, columns = {'code': 'VARCHAR', 'note': 'VARCHAR'}, allow_quoted_nulls = false) as b on a.code = b.code
order by a.code`,
    expect: [
      { code: 'a', by_default: null, kept_apart: null },
      { code: 'b', by_default: null, kept_apart: '' },
      { code: 'c', by_default: 'Zoë', kept_apart: 'Zoë' },
    ],
  },
  {
    name: 'two files in different folders, joined',
    files: [
      { path: 'conformance/crm/owners.csv', text: 'code,owner\na,Ada\nb,Ben\n' },
      { path: 'conformance/notes.csv', text: NOTES_CSV },
    ],
    sql: `select n.code, o.owner
from read_csv('conformance/notes.csv', header = true, columns = {'code': 'VARCHAR', 'note': 'VARCHAR'}) as n
left join read_csv('conformance/crm/owners.csv', header = true, columns = {'code': 'VARCHAR', 'owner': 'VARCHAR'}) as o on o.code = n.code
order by n.code`,
    expect: [
      { code: 'a', owner: 'Ada' },
      { code: 'b', owner: 'Ben' },
      { code: 'c', owner: null },
    ],
  },

  // ---------------------------------------------------------------------------------------------- the SQL the models lean on
  {
    name: 'group by with sums, a count and a ratio',
    setup: SALES_SETUP,
    sql: `select region, count(*) as lines, sum(units) as units, sum(amount) as amount, sum(amount) / sum(units) as per_unit
from conf_sales
group by region
order by region`,
    expect: [
      { region: 'North', lines: 3, units: 8, amount: 81.05, per_unit: 10.13125 },
      { region: 'South', lines: 3, units: 8, amount: 59.95, per_unit: 7.49375 },
    ],
  },
  {
    name: 'group by month with date_trunc',
    setup: SALES_SETUP,
    sql: `select date_trunc('month', day)::date as month, sum(amount) as amount
from conf_sales
group by 1
order by 1`,
    expect: [
      { month: '2026-01-01', amount: 59.95 },
      { month: '2026-02-01', amount: 81.05 },
    ],
  },
  {
    name: 'window functions: a running total, row_number, lag and rank',
    setup: SALES_SETUP,
    sql: `select region, day, amount,
  sum(amount) over (partition by region order by day, amount) as running,
  row_number() over (partition by region order by day, amount) as line,
  lag(amount) over (partition by region order by day, amount) as before,
  rank() over (order by units desc) as units_rank
from conf_sales
order by region, day, amount`,
    expect: [
      { region: 'North', day: '2026-01-05', amount: 30.1, running: 30.1, line: 1, before: null, units_rank: 3 },
      { region: 'North', day: '2026-01-20', amount: 9.95, running: 40.05, line: 2, before: 30.1, units_rank: 5 },
      { region: 'North', day: '2026-02-03', amount: 41, running: 81.05, line: 3, before: 9.95, units_rank: 2 },
      { region: 'South', day: '2026-01-07', amount: 19.9, running: 19.9, line: 1, before: null, units_rank: 4 },
      { region: 'South', day: '2026-02-11', amount: -10, running: 9.9, line: 2, before: 19.9, units_rank: 5 },
      { region: 'South', day: '2026-02-11', amount: 50.05, running: 59.95, line: 3, before: -10, units_rank: 1 },
    ],
    columns: [
      { name: 'region', type: 'VARCHAR' },
      { name: 'day', type: 'DATE' },
      { name: 'amount', type: 'DECIMAL(18,2)' },
      { name: 'running', type: 'DECIMAL(38,2)' },
      { name: 'line', type: 'BIGINT' },
      { name: 'before', type: 'DECIMAL(18,2)' },
      { name: 'units_rank', type: 'BIGINT' },
    ],
  },
  {
    name: 'QUALIFY keeps the latest row for each key',
    setup: SALES_SETUP,
    sql: `select region, day, amount
from conf_sales
qualify row_number() over (partition by region order by day desc, amount desc) = 1
order by region`,
    expect: [
      { region: 'North', day: '2026-02-03', amount: 41 },
      { region: 'South', day: '2026-02-11', amount: 50.05 },
    ],
  },
  {
    name: 'a CTE, a join and a share of the total',
    setup: SALES_SETUP,
    sql: `with totals as (
  select region, sum(amount) as amount
  from conf_sales
  group by region
),
names as (
  select * from (values ('North', 'Northern'), ('South', 'Southern'), ('West', 'Western')) as t(region, label)
)
select n.label, t.amount, t.amount / sum(t.amount) over () as share
from names as n
left join totals as t on t.region = n.region
order by n.label`,
    expect: [
      { label: 'Northern', amount: 81.05, share: 81.05 / 141 },
      { label: 'Southern', amount: 59.95, share: 59.95 / 141 },
      { label: 'Western', amount: null, share: null },
    ],
  },
  {
    name: 'INSERT ... ON CONFLICT updates the row with the same key',
    setup: `create or replace table conf_upsert (id bigint primary key, name varchar, amount decimal(18,2));
insert into conf_upsert values (1, 'first', 10.00), (2, 'second', 20.00);
insert into conf_upsert values (2, 'second again', 25.50), (3, 'third', 30.00)
  on conflict (id) do update set name = excluded.name, amount = excluded.amount`,
    sql: `select id, name, amount from conf_upsert order by id`,
    expect: [
      { id: 1, name: 'first', amount: 10 },
      { id: 2, name: 'second again', amount: 25.5 },
      { id: 3, name: 'third', amount: 30 },
    ],
  },
  {
    name: 'MERGE updates what matches and inserts what does not',
    setup: `create or replace table conf_target (id bigint, name varchar);
insert into conf_target values (1, 'one'), (2, 'two');
create or replace table conf_incoming (id bigint, name varchar);
insert into conf_incoming values (2, 'two, changed'), (3, 'three');
merge into conf_target as t
using conf_incoming as s on t.id = s.id
when matched then update set name = s.name
when not matched then insert (id, name) values (s.id, s.name)`,
    sql: `select id, name from conf_target order by id`,
    expect: [
      { id: 1, name: 'one' },
      { id: 2, name: 'two, changed' },
      { id: 3, name: 'three' },
    ],
  },
  {
    name: 'a view over a table in another schema',
    setup: `create schema if not exists conf_raw;
create or replace table conf_raw.readings (key varchar, _seq bigint, value bigint);
insert into conf_raw.readings values ('a', 1, 10), ('a', 2, 11), ('b', 3, 20);
create or replace view conf_latest as
  select key, value from conf_raw.readings qualify row_number() over (partition by key order by _seq desc) = 1`,
    sql: `select key, value from conf_latest order by key`,
    expect: [
      { key: 'a', value: 11 },
      { key: 'b', value: 20 },
    ],
  },
  {
    name: 'CREATE OR REPLACE TABLE ... AS reports its types on the next query',
    setup: `create or replace table conf_built as
  select 1::bigint as id, 12.50::decimal(18,2) as amount, date '2026-03-31' as day, 'x' as label;
create or replace table conf_built as
  select id, amount * 2 as doubled, day, label from conf_built`,
    sql: `select * from conf_built`,
    expect: [{ id: 1, doubled: 25, day: '2026-03-31', label: 'x' }],
  },
  {
    name: 'case, in, between and like',
    sql: `select x,
  case when x between 2 and 3 then 'middle' when x in (1, 4) then 'edge' else 'out' end as place,
  x::varchar like '1%' as starts_with_one
from (values (1), (2), (4), (10)) as t(x)
order by x`,
    expect: [
      { x: 1, place: 'edge', starts_with_one: true },
      { x: 2, place: 'middle', starts_with_one: false },
      { x: 4, place: 'edge', starts_with_one: false },
      { x: 10, place: 'out', starts_with_one: true },
    ],
  },
];

export const CONFORMANCE_ERRORS: ConformanceError[] = [
  {
    name: 'a BIGINT outside the safe integer range',
    sql: `select 9007199254740993::bigint as too_big`,
    message: /too_big[\s\S]*too large/i,
  },
  {
    name: 'a HUGEINT sum outside the safe integer range',
    sql: `select sum(x) as total from (values (9007199254740991::bigint), (9007199254740991)) as t(x)`,
    message: /total[\s\S]*too large/i,
  },
  {
    name: 'a list column',
    sql: `select [1, 2, 3] as items`,
    message: /items[\s\S]*(unnest|cast)/i,
  },
  {
    name: 'a struct column',
    sql: `select {'a': 1, 'b': 'two'} as pair`,
    message: /pair[\s\S]*(unnest|cast)/i,
  },
  {
    name: 'a map column',
    sql: `select map {'a': 1} as lookup`,
    message: /lookup[\s\S]*(unnest|cast)/i,
  },
  {
    name: 'SQL that does not parse',
    sql: `selct 1`,
    message: /syntax error/i,
  },
  {
    name: 'a table that is not there',
    sql: `select * from conf_no_such_table`,
    message: /conf_no_such_table/,
  },
];

// ------------------------------------------------------------------------------------------------ running them

export interface ConformanceOutcome {
  name: string;
  passed: boolean;
  /** Empty when it passed; otherwise what differed. */
  detail: string;
}

/**
 * Runs every case against an engine and says which passed. It uses nothing but the Engine itself, so the
 * same check runs under Node and in a browser. The engine is left with the conf_ tables in it.
 */
export async function checkConformance(engine: Engine): Promise<ConformanceOutcome[]> {
  const outcomes: ConformanceOutcome[] = [];
  for (const test of CONFORMANCE) {
    let detail = '';
    try {
      for (const file of test.files ?? []) await engine.putFile(file.path, file.text);
      if (test.setup) await engine.exec(test.setup);
      detail = compareResult(await engine.query(test.sql), test);
    } catch (error) {
      detail = `threw: ${error instanceof Error ? error.message : String(error)}`;
    }
    try {
      for (const file of test.files ?? []) await engine.dropFile(file.path);
    } catch (error) {
      detail = detail || `dropFile threw: ${error instanceof Error ? error.message : String(error)}`;
    }
    outcomes.push({ name: test.name, passed: detail === '', detail });
  }
  for (const test of CONFORMANCE_ERRORS) {
    let detail = '';
    try {
      if (test.setup) await engine.exec(test.setup);
      await engine.query(test.sql);
      detail = 'returned rows where it should have thrown';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!test.message.test(message)) detail = `threw, but the message does not match ${test.message}: ${message}`;
    }
    outcomes.push({ name: `refuses ${test.name}`, passed: detail === '', detail });
  }
  return outcomes;
}

/** What differs between a result and what a case expects, or '' when nothing does. */
export function compareResult(result: Result, test: Pick<ConformanceCase, 'expect' | 'columns'>): string {
  if (test.columns) {
    const want = test.columns.map((c) => `${c.name} ${c.type}`).join(', ');
    const got = result.columns.map((c) => `${c.name} ${c.type}`).join(', ');
    if (want !== got) return `columns are [${got}], expected [${want}]`;
  }
  if (result.rows.length !== test.expect.length) return `${result.rows.length} rows, expected ${test.expect.length}`;
  for (let r = 0; r < test.expect.length; r++) {
    const problem = compareRow(result.rows[r], test.expect[r]);
    if (problem) return `row ${r + 1}: ${problem}`;
  }
  return '';
}

function compareRow(got: Row, want: Row): string {
  const gotKeys = Object.keys(got);
  const wantKeys = Object.keys(want);
  if (gotKeys.join('|') !== wantKeys.join('|')) return `columns are [${gotKeys.join(', ')}], expected [${wantKeys.join(', ')}]`;
  for (const key of wantKeys) {
    if (!Object.is(got[key], want[key])) return `${key} is ${show(got[key])}, expected ${show(want[key])}`;
  }
  return '';
}

function show(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : `${String(value)} (${value === null ? 'null' : typeof value})`;
}

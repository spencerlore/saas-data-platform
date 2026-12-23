// The Engine over DuckDB's Node binding. This is the only file in platform/ that touches Node or the binding;
// the website has its own adapter over DuckDB compiled to WebAssembly. Both must pass platform/conformance.ts.

import { DuckDBInstance, DuckDBTypeId } from '@duckdb/node-api';
import type {
  DuckDBConnection,
  DuckDBDateValue,
  DuckDBDecimalValue,
  DuckDBTimestampMillisecondsValue,
  DuckDBTimestampNanosecondsValue,
  DuckDBTimestampSecondsValue,
  DuckDBTimestampValue,
  DuckDBType,
  DuckDBValue,
} from '@duckdb/node-api';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { addDays, quoteValue } from './text.ts';
import type { Column, Engine, Result, Row, Value } from './types.ts';

export interface NodeEngineOptions {
  /**
   * Where putFile writes, and where read_csv looks for a relative path. Left out, a temporary directory is
   * made and removed again on close. A directory given here is the caller's: close leaves it alone.
   */
  workDir?: string;
  /** A database file. Left out, the database lives in memory. */
  path?: string;
}

export async function openNodeEngine(options: NodeEngineOptions = {}): Promise<Engine> {
  const ownsWorkDir = options.workDir === undefined;
  const workDir = options.workDir === undefined ? await mkdtemp(join(tmpdir(), 'data-platform-')) : resolve(options.workDir);
  if (workDir.includes(',')) {
    // DuckDB reads file_search_path as a comma-separated list.
    throw new Error(`The work directory cannot have a comma in its path: ${workDir}`);
  }

  let instance: DuckDBInstance | undefined;
  let connection: DuckDBConnection;
  try {
    await mkdir(workDir, { recursive: true });
    if (options.path !== undefined && options.path !== ':memory:') await mkdir(dirname(resolve(options.path)), { recursive: true });
    instance = await DuckDBInstance.create(options.path ?? ':memory:');
    connection = await instance.connect();
    await connection.run(
      [
        // Relative paths in read_csv resolve against the work directory.
        `set file_search_path = ${quoteValue(workDir)}`,
        // One thread, like the browser build, so a sum of doubles adds up in the same order on every run.
        'set threads = 1',
        // Never fetch or load an extension behind the caller's back.
        'set autoinstall_known_extensions = false',
        'set autoload_known_extensions = false',
        // A cast between a timestamp with a zone and one without should not depend on this machine's zone.
        "set TimeZone = 'UTC'",
      ].join(';\n'),
    );
  } catch (error) {
    instance?.closeSync();
    if (ownsWorkDir) await rm(workDir, { recursive: true, force: true });
    throw error;
  }
  const database = instance;

  let closed = false;
  // One statement at a time, in the order the calls were made.
  let tail: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(() => {
      if (closed) throw new Error('The engine is closed.');
      return work();
    });
    tail = run.catch(() => undefined);
    return run;
  };

  const fileAt = (path: string): string => {
    const pieces = typeof path === 'string' ? path.split('/') : [''];
    if (/[\\:]/.test(String(path)) || pieces.some((p) => p === '' || p === '.' || p === '..')) {
      throw new Error(`Not a usable file path: ${JSON.stringify(path)}. A path is relative, with forward slashes, no colon and no "." or ".." parts.`);
    }
    return join(workDir, ...pieces);
  };

  return {
    // If any statement does not parse, none of them runs. If one fails while running, the ones before it
    // have already happened: there is no transaction unless the SQL opens one.
    exec(sql) {
      return inTurn(async () => {
        await connection.run(sql);
      });
    },

    query(sql) {
      return inTurn(async () => {
        if (typeof sql !== 'string' || sql.trim() === '') throw new Error('There is no statement to run.');
        let statements;
        try {
          statements = await connection.extractStatements(sql);
        } catch (error) {
          const message = (error instanceof Error ? error.message : String(error)).replace(/^Failed to extract statements:\s*/, '');
          // A comment on its own parses to nothing, and the binding reports that with a message of its own.
          throw new Error(message === '' || message === 'Error in native callback' ? 'There is no statement to run.' : message);
        }
        if (statements.count !== 1) {
          throw new Error(`query takes one statement and this is ${statements.count}. Use exec for several.`);
        }
        const prepared = await statements.prepare(0);
        try {
          const reader = await prepared.runAndReadAll();
          return toResult(reader.columnNames(), reader.columnTypes(), reader.getColumns());
        } finally {
          prepared.destroySync();
        }
      });
    },

    putFile(path, text) {
      return inTurn(async () => {
        const file = fileAt(path);
        // DuckDB tries a relative path against the current directory before it tries the work directory.
        // A file there with the same path would be read in place of this one, so that is an error here.
        const shadow = resolve(path);
        if (shadow !== file && (await exists(shadow))) {
          throw new Error(
            `Cannot put ${path}: ${shadow} exists, and DuckDB would read that file instead. Move it, or run from another directory.`,
          );
        }
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text, 'utf8');
      });
    },

    dropFile(path) {
      return inTurn(async () => {
        await rm(fileAt(path), { force: true });
      });
    },

    close() {
      const done = tail.then(async () => {
        if (closed) return;
        closed = true;
        connection.closeSync();
        database.closeSync();
        if (ownsWorkDir) await rm(workDir, { recursive: true, force: true });
      });
      tail = done.catch(() => undefined);
      return done;
    },
  };
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------------------------------------ values
//
// One limit comes from the binding and is not mended here: it drops a byte order mark (U+FEFF) from the very
// start of a VARCHAR value. Inside DuckDB the character is still there.

const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const FIRST_DAY = -719162; // 0001-01-01, in days since 1970-01-01
const LAST_DAY = 2932896; // 9999-12-31

type Convert = (value: DuckDBValue, column: string) => Value;

function toResult(names: string[], types: DuckDBType[], data: DuckDBValue[][]): Result {
  const columns: Column[] = uniqueNames(names).map((name, c) => ({ name, type: types[c].toString() }));
  const converted: Value[][] = columns.map((column, c) => {
    const convert = converterFor(types[c], column.name);
    // With no rows the binding hands back no columns at all.
    return (data[c] ?? []).map((value) => (value === null ? null : convert(value, column.name)));
  });
  const count = converted.length > 0 ? converted[0].length : 0;
  const rows: Row[] = [];
  for (let r = 0; r < count; r++) {
    const row: Row = {};
    for (let c = 0; c < columns.length; c++) row[columns[c].name] = converted[c][r];
    rows.push(row);
  }
  return { columns, rows };
}

// A row is keyed by column name, so two columns cannot share one. The second "a" becomes "a:1", the third
// "a:2": the names DuckDB itself gives when it has to tell them apart.
function uniqueNames(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    return count === 0 ? name : `${name}:${count}`;
  });
}

function converterFor(type: DuckDBType, column: string): Convert {
  switch (type.typeId) {
    case DuckDBTypeId.BOOLEAN:
    case DuckDBTypeId.VARCHAR:
    case DuckDBTypeId.FLOAT:
    case DuckDBTypeId.DOUBLE:
      return (value) => value as boolean | string | number;
    case DuckDBTypeId.TINYINT:
    case DuckDBTypeId.SMALLINT:
    case DuckDBTypeId.INTEGER:
    case DuckDBTypeId.BIGINT:
    case DuckDBTypeId.HUGEINT:
    case DuckDBTypeId.UTINYINT:
    case DuckDBTypeId.USMALLINT:
    case DuckDBTypeId.UINTEGER:
    case DuckDBTypeId.UBIGINT:
    case DuckDBTypeId.UHUGEINT:
      return (value, name) => wholeNumber(value as number | bigint, name);
    case DuckDBTypeId.DECIMAL:
      // Through the decimal's text, so the number is the nearest double to what DuckDB holds.
      return (value) => Number((value as DuckDBDecimalValue).toString());
    case DuckDBTypeId.DATE:
      return (value, name) => dayText((value as DuckDBDateValue).days, name);
    // Fractions of a second are dropped, not rounded.
    case DuckDBTypeId.TIMESTAMP:
      return (value, name) => stampText(floorDiv((value as DuckDBTimestampValue).micros, 1_000_000n), name);
    case DuckDBTypeId.TIMESTAMP_S:
      return (value, name) => stampText((value as DuckDBTimestampSecondsValue).seconds, name);
    case DuckDBTypeId.TIMESTAMP_MS:
      return (value, name) => stampText(floorDiv((value as DuckDBTimestampMillisecondsValue).millis, 1_000n), name);
    case DuckDBTypeId.TIMESTAMP_NS:
      return (value, name) => stampText(floorDiv((value as DuckDBTimestampNanosecondsValue).nanos, 1_000_000_000n), name);
    case DuckDBTypeId.LIST:
    case DuckDBTypeId.ARRAY:
    case DuckDBTypeId.STRUCT:
    case DuckDBTypeId.MAP:
    case DuckDBTypeId.UNION:
      throw new Error(`Column "${column}" is ${type.toString()}. A result cannot hold a list, struct or map: unnest it or cast it in the SQL.`);
    default:
      throw new Error(
        `Column "${column}" is ${type.toString()}, which a result cannot hold. Cast it in the SQL, to VARCHAR if nothing else fits.`,
      );
  }
}

function wholeNumber(value: number | bigint, column: string): number {
  if (typeof value === 'number') return value;
  if (value > SAFE || value < -SAFE) {
    throw new Error(`Column "${column}" holds ${value}, which is too large for a JS number. Cast it to DOUBLE or VARCHAR in the SQL.`);
  }
  return Number(value);
}

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b < 0n ? q - 1n : q;
}

function dayText(days: number, column: string): string {
  if (days < FIRST_DAY || days > LAST_DAY) {
    throw new Error(`Column "${column}" holds a date outside 0001-01-01 to 9999-12-31. Filter it out or cast it to VARCHAR in the SQL.`);
  }
  return addDays('1970-01-01', days);
}

function stampText(seconds: bigint, column: string): string {
  const days = floorDiv(seconds, 86_400n);
  const rest = Number(seconds - days * 86_400n);
  const two = (n: number) => String(n).padStart(2, '0');
  const day = dayText(Number(days), column);
  return `${day} ${two(Math.floor(rest / 3600))}:${two(Math.floor(rest / 60) % 60)}:${two(rest % 60)}`;
}

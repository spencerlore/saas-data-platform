// Loads source files into the warehouse, one day at a time.
//
// A file is read as text with read_csv and checked against its contract in SQL. Good rows go to the raw
// table, bad rows to ops.rejected_rows, and what happened to the file goes to ops.load_log. Nothing is ever
// updated or deleted in raw: the src views work out what each source table looks like now.

import { hashText, isDay, parseCsv, quoteName, quoteValue } from './text.ts';
import type { ColumnType, ContractColumn, Engine, LandingFile, LoadRecord, Project, SourceContract } from './types.ts';

/** Columns the loader adds to every raw table. A contract cannot use these names. */
export const RESERVED_COLUMNS: string[] = ['_file', '_day', '_row', '_seq'];

const BOOKKEEPING: { name: string; type: string; description: string }[] = [
  { name: '_file', type: 'VARCHAR', description: 'The file the row came in.' },
  { name: '_day', type: 'DATE', description: 'The day the file was loaded.' },
  { name: '_row', type: 'BIGINT', description: 'The row within the file. 1 is the first row under the header.' },
  { name: '_seq', type: 'BIGINT', description: 'Load order within this table. A later row has a higher number.' },
];

export interface OpsTable {
  name: string;
  description: string;
  columns: { name: string; type: string; description: string }[];
}

/** The tables the platform keeps about its own work. prepareWarehouse makes them. */
export const OPS: OpsTable[] = [
  {
    name: 'ops.load_log',
    description: 'One row per file each time it arrives: loaded, skipped or quarantined, and why.',
    columns: [
      { name: 'seq', type: 'BIGINT', description: 'Order the files were handled in.' },
      { name: 'file', type: 'VARCHAR', description: 'The path the file arrived at.' },
      { name: 'source', type: 'VARCHAR', description: 'The source system.' },
      { name: 'table_name', type: 'VARCHAR', description: 'The table within the source.' },
      { name: 'day', type: 'DATE', description: 'The day of the load.' },
      { name: 'status', type: 'VARCHAR', description: 'loaded, skipped or quarantined.' },
      { name: 'reason', type: 'VARCHAR', description: 'Why it was skipped or quarantined, or notes on a load.' },
      { name: 'rows_read', type: 'BIGINT', description: 'Rows in the file.' },
      { name: 'rows_loaded', type: 'BIGINT', description: 'Rows that went into the raw table.' },
      { name: 'rows_rejected', type: 'BIGINT', description: 'Rows that broke the contract.' },
      { name: 'hash', type: 'VARCHAR', description: "A hash of the file's text." },
    ],
  },
  {
    name: 'ops.rejected_rows',
    description: 'Rows that broke their contract and were kept out of the raw tables.',
    columns: [
      { name: 'file', type: 'VARCHAR', description: 'The file the row came in.' },
      { name: 'source', type: 'VARCHAR', description: 'The source system.' },
      { name: 'table_name', type: 'VARCHAR', description: 'The table within the source.' },
      { name: 'day', type: 'DATE', description: 'The day of the load.' },
      { name: 'hash', type: 'VARCHAR', description: "A hash of the file's text." },
      { name: 'file_row', type: 'BIGINT', description: 'The row within the file. 1 is the first row under the header.' },
      { name: 'reason', type: 'VARCHAR', description: 'Everything wrong with the row.' },
      { name: 'row_text', type: 'VARCHAR', description: "The row's values as they arrived, in contract order." },
    ],
  },
  {
    name: 'ops.run_log',
    description: 'One row per step of each daily run.',
    columns: [
      { name: 'day', type: 'DATE', description: 'The day of the run.' },
      { name: 'seq', type: 'BIGINT', description: 'Order of the step within the run.' },
      { name: 'step', type: 'VARCHAR', description: 'What ran: a file, a model, a test, an alert or a digest.' },
      { name: 'kind', type: 'VARCHAR', description: 'load, model, test, alert or digest.' },
      { name: 'status', type: 'VARCHAR', description: 'ok, warning, failed or skipped.' },
      { name: 'rows', type: 'BIGINT', description: 'Rows the step handled, where that means something.' },
      { name: 'ms', type: 'DOUBLE', description: 'How long it took, in milliseconds.' },
      { name: 'detail', type: 'VARCHAR', description: 'A line about the outcome.' },
    ],
  },
  {
    name: 'ops.test_results',
    description: 'The outcome of every model test, each time the tests run.',
    columns: [
      { name: 'run', type: 'BIGINT', description: 'Which run of the tests. The highest number is the latest.' },
      { name: 'seq', type: 'BIGINT', description: 'Order of the test within the run.' },
      { name: 'day', type: 'DATE', description: 'The day of the run, when it was given.' },
      { name: 'model', type: 'VARCHAR', description: 'The model tested.' },
      { name: 'name', type: 'VARCHAR', description: 'The test.' },
      { name: 'passed', type: 'BOOLEAN', description: 'True when no row broke the rule.' },
      { name: 'failures', type: 'BIGINT', description: 'How many rows the test query returned.' },
      { name: 'error', type: 'VARCHAR', description: "DuckDB's message, when the test query could not run." },
      { name: 'sql', type: 'VARCHAR', description: 'The query that finds the failing rows.' },
    ],
  },
  {
    name: 'ops.alerts',
    description: 'Alerts raised by the daily run.',
    columns: [
      { name: 'day', type: 'DATE', description: 'The day it was raised.' },
      { name: 'rule', type: 'VARCHAR', description: 'The id of the rule in automation/alerts.json.' },
      { name: 'severity', type: 'VARCHAR', description: 'info, warning or problem.' },
      { name: 'title', type: 'VARCHAR', description: 'The headline.' },
      { name: 'text', type: 'VARCHAR', description: 'What happened, in a sentence or two.' },
      { name: 'notify', type: 'VARCHAR', description: 'The id of the person it is for.' },
      { name: 'period', type: 'VARCHAR', description: 'What it was raised for: a period, a source, a check or a file. A rule fires once for each.' },
    ],
  },
];

export const OPS_TABLES: string[] = OPS.map((t) => t.name);

/** raw.<source>__<table>: every row ever loaded for a source table. */
export function rawTable(contract: { source: string; table: string }): string {
  return `raw.${contract.source}__${contract.table}`;
}

/** src.<source>__<table>: the source table as it stands now. */
export function srcView(contract: { source: string; table: string }): string {
  return `src.${contract.source}__${contract.table}`;
}

/** The columns a row must fill: those marked required, and the key. */
export function mustFill(contract: SourceContract, column: ContractColumn): boolean {
  return column.required === true || contract.key.includes(column.name);
}

/** What the raw tables' extra columns mean, for the catalogue. */
export function bookkeepingColumns(): { name: string; type: string; description: string }[] {
  return BOOKKEEPING.map((c) => ({ ...c }));
}

const COLUMN_TYPES: ColumnType[] = ['VARCHAR', 'BIGINT', 'DOUBLE', 'DECIMAL(18,2)', 'DATE', 'TIMESTAMP', 'BOOLEAN'];

function checkContract(contract: SourceContract): void {
  const file = `sources/contracts/${contract.source}.${contract.table}.json`;
  for (const column of contract.columns) {
    if (!COLUMN_TYPES.includes(column.type)) throw new Error(`${file}: the column "${column.name}" has the type ${JSON.stringify(column.type)}, which is not one I load.`);
    if (RESERVED_COLUMNS.includes(column.name)) throw new Error(`${file}: the loader adds a column called "${column.name}" itself.`);
  }
  for (const key of contract.key) {
    if (!contract.columns.some((c) => c.name === key)) throw new Error(`${file}: the key column "${key}" is not one of the columns.`);
  }
  if (contract.key.length === 0) throw new Error(`${file}: the contract has no key.`);
}

/** The view that turns a raw table's history into the table as it stands now, by the contract's mode. */
function srcViewSql(contract: SourceContract): string {
  const raw = quoteName(rawTable(contract));
  const key = contract.key.map(quoteName).join(', ');
  const lines = [`create or replace view ${quoteName(srcView(contract))} as`, 'select *', `from ${raw}`];
  if (contract.mode === 'upsert') {
    // The latest row for each key.
    lines.push(`qualify row_number() over (partition by ${key} order by "_seq" desc) = 1`);
  } else if (contract.mode === 'append') {
    // A row is only ever new, so one that arrives again changes nothing: the first stands.
    lines.push(`qualify row_number() over (partition by ${key} order by "_seq") = 1`);
  } else {
    // Each file is the whole table, so only the latest day's rows count. If a key came twice that day
    // (two files, or twice in one), the later row stands.
    lines.push(`where "_day" = (select max("_day") from ${raw})`);
    lines.push(`qualify row_number() over (partition by ${key} order by "_seq" desc) = 1`);
  }
  return lines.join('\n');
}

/**
 * Makes the schemas, a typed raw table and a src view for each contract, and the ops tables.
 * Safe to call again: tables that exist are left as they are.
 */
export async function prepareWarehouse(engine: Engine, project: Project): Promise<void> {
  const statements: string[] = ['raw', 'src', 'staging', 'core', 'mart', 'ops'].map((schema) => `create schema if not exists ${quoteName(schema)}`);
  for (const contract of project.contracts) {
    checkContract(contract);
    const columns = [...contract.columns.map((c) => ({ name: c.name, type: c.type as string })), ...BOOKKEEPING];
    statements.push(
      `create table if not exists ${quoteName(rawTable(contract))} (\n${columns.map((c) => `  ${quoteName(c.name)} ${c.type}`).join(',\n')}\n)`,
    );
    statements.push(srcViewSql(contract));
  }
  for (const table of OPS) {
    statements.push(`create table if not exists ${quoteName(table.name)} (\n${table.columns.map((c) => `  ${quoteName(c.name)} ${c.type}`).join(',\n')}\n)`);
  }
  await engine.exec(statements.join(';\n'));
}

/**
 * Loads one day's files and returns what happened to each, in the order they were handled: by source, table
 * and path, whatever order they were given in.
 *
 * A file is known by its text. One whose text has already been loaded for the same table is skipped, so
 * calling this twice with the same files changes nothing in raw the second time. The one exception is a
 * snapshot table: there a file is skipped only if it matches the snapshot that stands, or was already loaded
 * on the same day, because a table can go back to exactly how it looked before.
 */
export async function loadFiles(engine: Engine, project: Project, files: LandingFile[], day: string): Promise<LoadRecord[]> {
  if (!isDay(day)) throw new Error(`The load day ${JSON.stringify(day)} is not a day written YYYY-MM-DD.`);
  const ordered = [...files].sort((a, b) => compare(a.source, b.source) || compare(a.table, b.table) || compare(a.path, b.path));
  const records: LoadRecord[] = [];
  for (const file of ordered) {
    const record = await loadOne(engine, project, file, day);
    await engine.exec(
      [
        'insert into ops.load_log (seq, file, source, table_name, day, status, reason, rows_read, rows_loaded, rows_rejected, hash)',
        'select',
        `  coalesce(max(seq), 0) + 1, ${quoteValue(record.file)}, ${quoteValue(record.source)}, ${quoteValue(record.table)}, ${dayValue(day)},`,
        `  ${quoteValue(record.status)}, ${quoteValue(record.reason)}, ${record.rowsRead}, ${record.rowsLoaded}, ${record.rowsRejected}, ${quoteValue(record.hash)}`,
        'from ops.load_log',
      ].join('\n'),
    );
    records.push(record);
  }
  return records;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function dayValue(day: string): string {
  return `cast(${quoteValue(day)} as date)`;
}

/** The first record of a CSV text: its header, whatever line breaks sit inside quotes. */
function headerOf(text: string): string[] {
  let end = text.length;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) {
      end = i;
      break;
    }
  }
  return parseCsv(`${text.slice(0, end)}\n`).columns.map((name) => name.trim());
}

/** In words, for a reason a person will read. */
const TYPE_WORDS: Record<ColumnType, string> = {
  VARCHAR: 'text',
  BIGINT: 'a whole number',
  DOUBLE: 'a number',
  'DECIMAL(18,2)': 'an amount',
  DATE: 'a date',
  TIMESTAMP: 'a date and time',
  BOOLEAN: 'true or false',
};

/** SQL that is true when the text in v can be stored as the type. Numbers and dates the engine cannot hand back are refused too. */
function fits(v: string, type: ColumnType): string {
  switch (type) {
    case 'VARCHAR':
      return 'true';
    case 'BIGINT':
      // try_cast would round 1.5 to 2. A whole number column takes whole numbers only.
      return `try_cast(${v} as bigint) between -9007199254740991 and 9007199254740991 and try_cast(${v} as double) = try_cast(${v} as bigint)`;
    case 'DOUBLE':
      return `isfinite(try_cast(${v} as double))`;
    case 'DECIMAL(18,2)':
      return `try_cast(${v} as decimal(18,2)) is not null`;
    case 'DATE':
      return `isfinite(try_cast(${v} as date)) and year(try_cast(${v} as date)) between 1 and 9999`;
    case 'TIMESTAMP':
      return `isfinite(try_cast(${v} as timestamp)) and year(try_cast(${v} as timestamp)) between 1 and 9999`;
    case 'BOOLEAN':
      return `try_cast(${v} as boolean) is not null`;
  }
}

/** One CASE per rule a column can break. Each gives the reason as text, or NULL when the row is fine. */
function rowChecks(contract: SourceContract, present: Set<string>): string[] {
  const checks: string[] = [];
  for (const column of contract.columns) {
    if (!present.has(column.name)) continue;
    const v = quoteName(column.name);
    if (mustFill(contract, column)) checks.push(`case when ${v} is null then ${quoteValue(`${column.name} is empty`)} end`);
    if (column.type !== 'VARCHAR') {
      checks.push(
        `case when ${v} is not null and not coalesce(${fits(v, column.type)}, false) then ${quoteValue(`${column.name} is not ${TYPE_WORDS[column.type]}: `)} || left(${v}, 40) end`,
      );
    }
    if (column.accepted !== undefined) {
      checks.push(
        `case when ${v} is not null and ${v} not in (${column.accepted.map(quoteValue).join(', ')}) then ${quoteValue(`${column.name} is not an accepted value: `)} || left(${v}, 40) end`,
      );
    }
  }
  return checks;
}

const INCOMING = 'load_incoming';

async function loadOne(engine: Engine, project: Project, file: LandingFile, day: string): Promise<LoadRecord> {
  const record: LoadRecord = {
    file: file.path,
    source: file.source,
    table: file.table,
    day,
    status: 'quarantined',
    reason: '',
    rowsRead: 0,
    rowsLoaded: 0,
    rowsRejected: 0,
    hash: hashText(file.text),
  };
  const quarantined = (reason: string): LoadRecord => ({ ...record, status: 'quarantined', reason });

  const contract = project.contracts.find((c) => c.source === file.source && c.table === file.table);
  if (contract === undefined) return quarantined('no contract for this table');
  checkContract(contract);

  // Has this text been loaded for this table before?
  const sameTable = `source = ${quoteValue(file.source)} and table_name = ${quoteValue(file.table)} and status = 'loaded'`;
  const seen = await engine.query(
    [
      'select',
      '  count(*) as times,',
      `  count(*) filter (where day = ${dayValue(day)}) as same_day,`,
      `  coalesce(max(seq) = (select max(seq) from ops.load_log where ${sameTable}), false) as stands`,
      'from ops.load_log',
      `where ${sameTable}`,
      `  and hash = ${quoteValue(record.hash)}`,
    ].join('\n'),
  );
  const before = seen.rows[0];
  const again = contract.mode === 'snapshot' ? Number(before.same_day) > 0 || before.stands === true : Number(before.times) > 0;
  if (again) return { ...record, status: 'skipped', reason: 'same file already loaded' };

  // The header decides whether the file can be read at all.
  if (file.text.trim() === '') return quarantined('the file is empty');
  let header: string[];
  try {
    header = headerOf(file.text);
  } catch (error) {
    return quarantined(`not a readable CSV: ${oneLine(error)}`);
  }
  if (header.length === 0) return quarantined('the file has no header row');

  const position = new Map<string, number>();
  const twice: string[] = [];
  const unknown: string[] = [];
  header.forEach((name, i) => {
    if (!contract.columns.some((c) => c.name === name)) {
      if (!unknown.includes(name)) unknown.push(name);
    } else if (position.has(name)) {
      if (!twice.includes(name)) twice.push(name);
    } else {
      position.set(name, i);
    }
  });
  if (twice.length > 0) return quarantined(`column appears twice in the header: ${twice.join(', ')}`);

  const missing = contract.columns.filter((c) => !position.has(c.name));
  const missingRequired = missing.filter((c) => mustFill(contract, c));
  if (missingRequired.length > 0) {
    const extra = unknown.length > 0 ? ` (the file has ${unknown.length === 1 ? 'a column' : 'columns'} the contract does not know: ${unknown.join(', ')})` : '';
    return quarantined(`required column missing: ${missingRequired.map((c) => c.name).join(', ')}${extra}`);
  }
  const notes: string[] = [
    ...unknown.map((name) => `new column ignored: ${name}`),
    ...missing.map((c) => `optional column missing, loaded as null: ${c.name}`),
  ];

  // Read every field as text, number the rows, and work out what is wrong with each one, all in SQL.
  // The columns are named by position (c0, c1, ...) so nothing from the file's header reaches the SQL.
  // An empty field is NULL, whatever the type.
  const present = new Set(position.keys());
  const fields = contract.columns.map((c) =>
    position.has(c.name) ? `nullif(${quoteName(`c${position.get(c.name)}`)}, '') as ${quoteName(c.name)}` : `cast(null as varchar) as ${quoteName(c.name)}`,
  );
  const checks = rowChecks(contract, present);
  const read = [
    `create or replace temp table ${INCOMING} as`,
    'with file_rows as (',
    '  select',
    '    row_number() over () as "_row",',
    `    ${fields.join(',\n    ')}`,
    '  from read_csv(',
    `    ${quoteValue(file.path)},`,
    "    header = true, all_varchar = true, auto_detect = false, delim = ',', quote = '\"', escape = '\"', parallel = false,",
    `    columns = {${header.map((_, i) => `'c${i}': 'VARCHAR'`).join(', ')}}`,
    '  )',
    ')',
    'select',
    '  *,',
    `  concat_ws('; ',\n    ${checks.join(',\n    ')}\n  ) as "_reason"`,
    'from file_rows',
  ].join('\n');

  await engine.putFile(file.path, file.text);
  try {
    try {
      await engine.exec(read);
    } catch (error) {
      return quarantined(`the file could not be read: ${oneLine(error)}`);
    }
    const counted = await engine.query(
      [
        'select',
        '  count(*) as rows_read,',
        `  count(*) filter (where "_reason" <> '') as rows_rejected,`,
        `  min("_row") filter (where "_reason" <> '') as first_row,`,
        `  arg_min("_reason", "_row") filter (where "_reason" <> '') as first_reason`,
        `from ${INCOMING}`,
      ].join('\n'),
    );
    const rowsRead = Number(counted.rows[0].rows_read);
    const rowsRejected = Number(counted.rows[0].rows_rejected);
    // More than a fifth of the rows bad says the file is wrong, not the rows.
    const tooMany = rowsRejected * 5 > rowsRead;

    const text = contract.columns.map((c) => `coalesce(${quoteName(c.name)}, '')`).join(', ');
    const raw = quoteName(rawTable(contract));
    const writes: string[] = [
      // A quarantined file can arrive again unchanged. Its rejected rows are listed once.
      `delete from ops.rejected_rows where file = ${quoteValue(file.path)} and hash = ${quoteValue(record.hash)}`,
      [
        'insert into ops.rejected_rows (file, source, table_name, day, hash, file_row, reason, row_text)',
        `select ${quoteValue(file.path)}, ${quoteValue(file.source)}, ${quoteValue(file.table)}, ${dayValue(day)}, ${quoteValue(record.hash)}, "_row", "_reason", concat_ws(',', ${text})`,
        `from ${INCOMING}`,
        `where "_reason" <> ''`,
      ].join('\n'),
    ];
    if (!tooMany) {
      writes.push(
        [
          `insert into ${raw} (${[...contract.columns.map((c) => quoteName(c.name)), '"_file"', '"_day"', '"_row"', '"_seq"'].join(', ')})`,
          'select',
          ...contract.columns.map((c) => `  cast(${quoteName(c.name)} as ${c.type}),`),
          `  ${quoteValue(file.path)},`,
          `  ${dayValue(day)},`,
          '  "_row",',
          `  (select coalesce(max("_seq"), 0) from ${raw}) + row_number() over (order by "_row")`,
          `from ${INCOMING}`,
          `where "_reason" = ''`,
          'order by "_row"',
        ].join('\n'),
      );
    }
    // All of a file's rows land together or not at all.
    try {
      await engine.exec(`begin transaction;\n${writes.join(';\n')};\ncommit;`);
    } catch (error) {
      try {
        await engine.exec('rollback');
      } catch {
        // Nothing was open to roll back.
      }
      throw error;
    }

    if (tooMany) {
      const first = `row ${counted.rows[0].first_row}: ${counted.rows[0].first_reason}`;
      return {
        ...record,
        status: 'quarantined',
        reason: `${rowsRejected} of ${rowsRead} rows rejected, which is more than a fifth. First, ${first}`,
        rowsRead,
        rowsRejected,
      };
    }
    if (rowsRejected > 0) notes.push(`${rowsRejected} ${rowsRejected === 1 ? 'row' : 'rows'} rejected`);
    return { ...record, status: 'loaded', reason: notes.join('; '), rowsRead, rowsLoaded: rowsRead - rowsRejected, rowsRejected };
  } finally {
    await engine.exec(`drop table if exists ${INCOMING}`);
    await engine.dropFile(file.path);
  }
}

function oneLine(error: unknown): string {
  // DuckDB follows a CSV error with advice on reader options, which is no use to whoever sent the file.
  const whole = error instanceof Error ? error.message : String(error);
  const message = whole.split('Possible fixes:')[0].replace(/\s+/g, ' ').trim();
  return message.length > 240 ? `${message.slice(0, 237)}...` : message;
}

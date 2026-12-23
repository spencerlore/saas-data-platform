// Things that go wrong with a delivery, applied to a day's files before they are loaded.
//
// Nothing here touches the warehouse. Each fault is a plain change to the list of files, so the loader meets
// it the way it would meet the real thing.

import { hashText, parseCsv, rng, toCsv } from './text.ts';
import type { ContractColumn, Fault, LandingFile, Project } from './types.ts';

/**
 * Returns a new list with each fault applied, in the order given, to every file of the table it names.
 * A fault for a table with no file that day, or for a column the file does not have, changes nothing.
 *
 *  - duplicate: the file arrives a second time under another path, with the same text.
 *  - missing: the file does not arrive.
 *  - rename_column: the header calls the column something else. The data is the same.
 *  - drop_column: the column is gone from the header and from every row.
 *  - bad_values: that share of the rows (at least one) get a value in the column that cannot be loaded.
 *    Which rows is settled by a seed taken from the file's hash, so the same file always breaks the same way.
 */
export function applyFaults(files: LandingFile[], faults: Fault[], project: Project): LandingFile[] {
  let out: LandingFile[] = files.map((file) => ({ ...file }));
  for (const fault of faults) {
    const hit = (file: LandingFile): boolean => file.source === fault.source && file.table === fault.table;
    switch (fault.kind) {
      case 'missing':
        out = out.filter((file) => !hit(file));
        break;
      case 'duplicate': {
        const taken = new Set(out.map((file) => file.path));
        out = out.flatMap((file) => {
          if (!hit(file)) return [file];
          const copy = { ...file, path: copyPath(file.path, taken) };
          taken.add(copy.path);
          return [file, copy];
        });
        break;
      }
      case 'rename_column':
        out = out.map((file) => (hit(file) ? edit(file, (table) => renameColumn(table, fault.column, fault.to)) : file));
        break;
      case 'drop_column':
        out = out.map((file) => (hit(file) ? edit(file, (table) => dropColumn(table, fault.column)) : file));
        break;
      case 'bad_values': {
        if (typeof fault.share !== 'number' || !(fault.share >= 0 && fault.share <= 1)) {
          throw new Error(`A bad_values fault needs a share between 0 and 1, and this one has ${JSON.stringify(fault.share)}.`);
        }
        const contract = project.contracts.find((c) => c.source === fault.source && c.table === fault.table);
        const column = contract?.columns.find((c) => c.name === fault.column);
        const value = unusable(column);
        out = out.map((file) => (hit(file) ? edit(file, (table) => spoil(table, fault.column, fault.share, value, file.text)) : file));
        break;
      }
    }
  }
  return out;
}

interface Table {
  columns: string[];
  rows: string[][];
}

/** landing/a/b/2026-04-01.csv becomes landing/a/b/2026-04-01-copy.csv, or -copy2 and so on if that is taken. */
function copyPath(path: string, taken: Set<string>): string {
  const dot = path.lastIndexOf('.');
  const stem = dot > path.lastIndexOf('/') ? path.slice(0, dot) : path;
  const ending = dot > path.lastIndexOf('/') ? path.slice(dot) : '';
  for (let n = 1; ; n++) {
    const candidate = `${stem}-copy${n === 1 ? '' : n}${ending}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Parses the file, changes it, and writes it back. An unchanged table gives back the file as it was. */
function edit(file: LandingFile, change: (table: Table) => Table | undefined): LandingFile {
  const parsed = parseCsv(file.text);
  const changed = change(parsed);
  if (changed === undefined) return file;
  try {
    // An empty field and an empty quoted field read the same once parsed. Both are written back as empty.
    return { ...file, text: toCsv(changed.columns, changed.rows.map((row) => row.map((v) => (v === '' ? null : v)))) };
  } catch (error) {
    throw new Error(`${file.path}: cannot apply a fault to this file. ${error instanceof Error ? error.message : String(error)}`);
  }
}

function renameColumn(table: Table, column: string, to: string): Table | undefined {
  const at = table.columns.indexOf(column);
  if (at === -1) return undefined;
  return { columns: table.columns.map((name, i) => (i === at ? to : name)), rows: table.rows };
}

function dropColumn(table: Table, column: string): Table | undefined {
  const at = table.columns.indexOf(column);
  if (at === -1) return undefined;
  if (table.columns.length === 1) throw new Error(`"${column}" is the only column, so it cannot be dropped.`);
  return { columns: table.columns.filter((_, i) => i !== at), rows: table.rows.map((row) => row.filter((_, i) => i !== at)) };
}

function spoil(table: Table, column: string, share: number, value: string, text: string): Table | undefined {
  const at = table.columns.indexOf(column);
  const count = share === 0 ? 0 : Math.min(table.rows.length, Math.max(1, Math.round(share * table.rows.length)));
  if (at === -1 || count === 0) return undefined;
  // Pick the rows by shuffling just far enough.
  const random = rng(parseInt(hashText(text).slice(0, 8), 16));
  const order = table.rows.map((_, i) => i);
  for (let i = 0; i < count; i++) {
    const j = i + Math.floor(random() * (order.length - i));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const chosen = new Set(order.slice(0, count));
  return {
    columns: table.columns,
    rows: table.rows.map((row, r) => (chosen.has(r) ? row.map((v, c) => (c === at ? value : v)) : row)),
  };
}

/**
 * A value the loader will refuse for this column. Free text that may be empty has no such value: there the
 * field is blanked, and the row still loads.
 */
function unusable(column: ContractColumn | undefined): string {
  if (column === undefined) return '#N/A';
  switch (column.type) {
    case 'BIGINT':
    case 'DOUBLE':
    case 'DECIMAL(18,2)':
      return 'n/a';
    case 'DATE':
    case 'TIMESTAMP':
      return '00/00/0000';
    case 'BOOLEAN':
      return 'unknown';
    case 'VARCHAR': {
      if (column.accepted === undefined) return '';
      let value = '???';
      while (column.accepted.includes(value)) value += '?';
      return value;
    }
  }
}

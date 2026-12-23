// What is in the warehouse: every table with its columns and row count, and what the data looks like along
// each dimension. Both are read from the database, not from what the project files say should be there.

import { OPS, bookkeepingColumns, rawTable } from './ingest.ts';
import { quoteName, quoteValue } from './text.ts';
import type { CatalogTable, Engine, Profile, Project, SemanticModel } from './types.ts';

const LAYERS: CatalogTable['layer'][] = ['raw', 'staging', 'core', 'mart', 'ops'];

/** Quotes a name that came out of the database, whatever characters it holds. */
function quoted(schema: string, table: string): string {
  return `"${schema.replace(/"/g, '""')}"."${table.replace(/"/g, '""')}"`;
}

/**
 * Every table in raw, staging, core, mart and ops, in that order and then by name. Descriptions come from
 * the contract for a raw table and from the model's header for a model. A raw table carries its contract's
 * personal data flags.
 */
export async function catalog(engine: Engine, project: Project): Promise<CatalogTable[]> {
  const found = await engine.query(
    [
      'select c.table_schema, c.table_name, c.column_name, c.data_type',
      'from information_schema.columns as c',
      'join information_schema.tables as t',
      '  on t.table_schema = c.table_schema',
      ' and t.table_name = c.table_name',
      `where c.table_schema in (${LAYERS.map(quoteValue).join(', ')})`,
      "  and t.table_type = 'BASE TABLE'",
      'order by c.table_schema, c.table_name, c.ordinal_position',
    ].join('\n'),
  );

  const tables = new Map<string, CatalogTable>();
  const order: { schema: string; table: string; name: string }[] = [];
  for (const row of found.rows) {
    const schema = String(row.table_schema);
    const table = String(row.table_name);
    const name = `${schema}.${table}`;
    if (!tables.has(name)) {
      tables.set(name, { name, layer: schema as CatalogTable['layer'], description: '', rows: 0, columns: [] });
      order.push({ schema, table, name });
    }
    tables.get(name)?.columns.push({ name: String(row.column_name), type: String(row.data_type) });
  }

  if (order.length > 0) {
    const counts = await engine.query(
      `${order.map((t) => `select ${quoteValue(t.name)} as name, count(*) as n from ${quoted(t.schema, t.table)}`).join('\nunion all\n')}\norder by name`,
    );
    for (const row of counts.rows) {
      const table = tables.get(String(row.name));
      if (table !== undefined) table.rows = Number(row.n);
    }
  }

  // What the project files say about each table.
  for (const contract of project.contracts) {
    const table = tables.get(rawTable(contract));
    if (table === undefined) continue;
    table.description = `${contract.description} Every row loaded from the ${contract.system}.`;
    const known = new Map([...contract.columns, ...bookkeepingColumns()].map((c) => [c.name, c]));
    for (const column of table.columns) {
      const from = known.get(column.name);
      if (from === undefined) continue;
      if (from.description !== undefined) column.description = from.description;
      if ('pii' in from && from.pii === true) column.pii = true;
    }
  }
  for (const model of project.models) {
    const table = tables.get(model.name);
    if (table !== undefined) table.description = model.description;
  }
  for (const ops of OPS) {
    const table = tables.get(ops.name);
    if (table === undefined) continue;
    table.description = ops.description;
    for (const column of table.columns) {
      const from = ops.columns.find((c) => c.name === column.name);
      if (from !== undefined) column.description = from.description;
    }
  }

  return [...tables.values()].sort((a, b) => LAYERS.indexOf(a.layer) - LAYERS.indexOf(b.layer) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The most values listed for one dimension. The distinct count is always the true count. */
export const PROFILE_LIMIT = 200;

/**
 * For each dimension: how many distinct values it has and what they are, as text, in the order to show them
 * (by the dimension's sortBy column when it has one; otherwise words alphabetically, numbers by size and
 * false before true). NULL is not a value. For each fact, keyed by its name: the first and last day of its
 * time column. A fact with no rows has no entry.
 */
export async function profileData(engine: Engine, model: SemanticModel): Promise<Profile> {
  const profile: Profile = { dimensions: {}, time: {} };

  for (const dimension of model.dimensions) {
    const fact = model.facts.find((f) => f.name === dimension.table);
    const table = quoteName(fact === undefined ? dimension.table : fact.table);
    const column = `d.${quoteName(dimension.column)}`;
    const order =
      dimension.sortBy !== undefined
        ? `min(d.${quoteName(dimension.sortBy)}), value`
        : dimension.kind === 'category'
          ? 'lower(value), value'
          : `${column}`;
    const result = await engine.query(
      [
        'select',
        `  cast(${column} as varchar) as value,`,
        '  count(*) over () as distinct_values',
        `from ${table} as d`,
        `where ${column} is not null`,
        `group by ${column}`,
        `order by ${order}`,
        `limit ${PROFILE_LIMIT}`,
      ].join('\n'),
    );
    profile.dimensions[dimension.name] = {
      distinct: result.rows.length === 0 ? 0 : Number(result.rows[0].distinct_values),
      values: result.rows.map((row) => String(row.value)),
    };
  }

  if (model.facts.length > 0) {
    const spans = await engine.query(
      `${model.facts
        .map((fact) =>
          [
            `select ${quoteValue(fact.name)} as fact, cast(min(f.${quoteName(fact.time)}) as date) as first_day, cast(max(f.${quoteName(fact.time)}) as date) as last_day`,
            `from ${quoteName(fact.table)} as f`,
          ].join('\n'),
        )
        .join('\nunion all\n')}\norder by fact`,
    );
    for (const row of spans.rows) {
      if (row.first_day !== null && row.last_day !== null) {
        profile.time[String(row.fact)] = { min: String(row.first_day), max: String(row.last_day) };
      }
    }
  }
  return profile;
}

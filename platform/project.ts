// Reads a project's files into a Project and checks them against each other.
//
// Every problem is collected before anything is thrown, so one run shows the whole list. Each problem starts
// with the file it was found in.

import { OPS_TABLES, RESERVED_COLUMNS } from './ingest.ts';
import { buildOrder, testName } from './models.ts';
import { isDay } from './text.ts';
import type {
  AlertRule,
  BusinessQuestion,
  ColumnType,
  DigestRule,
  DimensionDef,
  EvalCase,
  FactDef,
  Files,
  GlossaryTerm,
  KnowledgeDoc,
  Layer,
  MeasureDef,
  ModelDef,
  ModelTest,
  Person,
  Project,
  ProjectInfo,
  SemanticModel,
  SourceContract,
} from './types.ts';

export class ProjectError extends Error {
  problems: string[];

  constructor(problems: string[]) {
    const count = problems.length === 1 ? '1 problem' : `${problems.length} problems`;
    super(`The project has ${count}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ProjectError';
    this.problems = problems;
  }
}

const COLUMN_TYPES: ColumnType[] = ['VARCHAR', 'BIGINT', 'DOUBLE', 'DECIMAL(18,2)', 'DATE', 'TIMESTAMP', 'BOOLEAN'];
const CADENCES = ['daily', 'weekly', 'monthly', 'quarterly', 'on change'];
const MODES = ['append', 'upsert', 'snapshot'];
const LAYERS: Layer[] = ['staging', 'core', 'mart'];
const GRAINS = ['day', 'week', 'month', 'quarter', 'year'];
const FORMATS = ['currency', 'number', 'integer', 'percent', 'multiple', 'days'];
const AGGREGATES = ['sum', 'count', 'count_distinct', 'avg', 'min', 'max'];
const ANSWER_KINDS = ['result', 'drivers', 'definition', 'lineage', 'clarify', 'decline'];
const HEADER_KEYS = ['model', 'description', 'grain', 'depends'];

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Source and table names become raw.<source>__<table>, so neither may hold a double underscore. */
const SOURCE_NAME = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

type Json = Record<string, unknown>;

/** Collects problems, and reads fields off parsed JSON without trusting any of it. */
class Checker {
  problems: string[] = [];

  add(file: string, message: string): void {
    this.problems.push(`${file}: ${message}`);
  }

  /** A string field. Missing or empty is a problem unless optional. */
  text(file: string, where: string, object: Json, key: string, optional = false): string | undefined {
    const value = object[key];
    if (value === undefined || value === null) {
      if (!optional) this.add(file, `${where} has no "${key}".`);
      return undefined;
    }
    if (typeof value !== 'string' || value.trim() === '') {
      this.add(file, `${where}: "${key}" must be text that is not empty.`);
      return undefined;
    }
    return value;
  }

  /** A string field that must be one of a few words. */
  oneOf(file: string, where: string, object: Json, key: string, allowed: readonly string[], optional = false): string | undefined {
    const value = object[key];
    if ((value === undefined || value === null) && optional) return undefined;
    if (typeof value !== 'string' || !allowed.includes(value)) {
      this.add(file, `${where}: "${key}" is ${show(value)}. It must be one of: ${allowed.join(', ')}.`);
      return undefined;
    }
    return value;
  }

  /** A field holding a list of strings. */
  list(file: string, where: string, object: Json, key: string, optional = false): string[] | undefined {
    const value = object[key];
    if (value === undefined || value === null) {
      if (!optional) this.add(file, `${where} has no "${key}".`);
      return undefined;
    }
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v === '')) {
      this.add(file, `${where}: "${key}" must be a list of text values.`);
      return undefined;
    }
    return value as string[];
  }

  /** A name that goes into SQL. */
  name(file: string, where: string, object: Json, key: string, optional = false): string | undefined {
    const value = this.text(file, where, object, key, optional);
    if (value === undefined) return undefined;
    if (!NAME.test(value)) {
      this.add(file, `${where}: "${key}" is ${show(value)}. A name is letters, digits and underscores, and does not start with a digit.`);
      return undefined;
    }
    return value;
  }
}

function show(value: unknown): string {
  if (value === undefined) return 'missing';
  const text = JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Line ends as \n and no byte order mark, so a file reads the same wherever it was saved. */
function clean(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function duplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) twice.add(value);
    seen.add(value);
  }
  return [...twice];
}

export function loadProject(input: Files): Project {
  const check = new Checker();
  const files: Files = {};
  for (const path of Object.keys(input).sort()) files[path] = clean(input[path]);
  const paths = Object.keys(files);

  // Parses a JSON file. A missing optional file gives undefined and no problem.
  const json = (path: string, required: boolean): unknown => {
    if (files[path] === undefined) {
      if (required) check.add(path, 'the file is missing.');
      return undefined;
    }
    try {
      return JSON.parse(files[path]) as unknown;
    } catch (error) {
      check.add(path, `not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  // A JSON file that is a list of objects, each with a unique "id".
  const items = (path: string): { item: Json; where: string; id: string | undefined }[] => {
    const parsed = json(path, false);
    if (parsed === undefined) return [];
    if (!Array.isArray(parsed)) {
      check.add(path, 'must be a list.');
      return [];
    }
    const out: { item: Json; where: string; id: string | undefined }[] = [];
    parsed.forEach((item: unknown, i) => {
      if (!isObject(item)) {
        check.add(path, `item ${i + 1} is not an object.`);
        return;
      }
      const id = check.text(path, `item ${i + 1}`, item, 'id');
      out.push({ item, where: id === undefined ? `item ${i + 1}` : `"${id}"`, id });
    });
    for (const id of duplicates(out.flatMap((o) => (o.id === undefined ? [] : [o.id])))) {
      check.add(path, `the id "${id}" is used more than once.`);
    }
    return out;
  };

  const info = readInfo(check, json('project.json', true));
  const { contracts, sourceTables, owners } = readContracts(check, paths, json);
  const { models, modelNames } = readModels(check, files, paths, sourceTables);
  const { tests, testSql } = readTests(check, files, paths, json, modelNames);
  const semanticJson = json('semantic/model.json', true);
  const semantic = readSemantic(check, semanticJson, modelNames);
  // With no readable model there is nothing to check names against, and every name would be reported.
  const measures = semanticJson === undefined ? undefined : new Set(semantic.measures.map((m) => m.name));
  const dimensions = semanticJson === undefined ? undefined : new Set(semantic.dimensions.map((d) => d.name));

  const unknownNames = (file: string, where: string, key: string, names: string[] | undefined, known: Set<string> | undefined, what: string): void => {
    if (names === undefined || known === undefined) return;
    for (const name of names) {
      if (!known.has(name)) check.add(file, `${where}: "${key}" names ${show(name)}, which is not a ${what} in semantic/model.json.`);
    }
  };

  // ---------------------------------------------------------------------------------------------- knowledge

  const PEOPLE = 'knowledge/people.json';
  const people: Person[] = [];
  for (const { item, where, id } of items(PEOPLE)) {
    const name = check.text(PEOPLE, where, item, 'name');
    const role = check.text(PEOPLE, where, item, 'role');
    const cares = check.text(PEOPLE, where, item, 'cares');
    if (id !== undefined && name !== undefined && role !== undefined && cares !== undefined) people.push({ id, name, role, cares });
  }
  const personIds = new Set(people.map((p) => p.id));
  const person = (file: string, where: string, object: Json, key: string, optional = false): string | undefined => {
    const id = check.text(file, where, object, key, optional);
    if (id !== undefined && !personIds.has(id)) check.add(file, `${where}: "${key}" names ${show(id)}, who is not in ${PEOPLE}.`);
    return id;
  };

  for (const { path, owner } of owners) {
    if (!personIds.has(owner)) check.add(path, `"owner" names ${show(owner)}, who is not in ${PEOPLE}.`);
  }

  const docs: KnowledgeDoc[] = [];
  for (const path of paths) {
    if (path.startsWith('knowledge/') && path.endsWith('.md')) {
      const doc = readDoc(check, path, files[path]);
      if (doc !== undefined) docs.push(doc);
    }
  }
  const docIds = new Set(docs.map((d) => d.id));
  const docRef = (file: string, where: string, object: Json, key: string): string | undefined => {
    const id = check.text(file, where, object, key, true);
    if (id !== undefined && !docIds.has(id)) check.add(file, `${where}: "${key}" names ${show(id)}, and there is no knowledge/${id}.md.`);
    return id;
  };

  const GLOSSARY = 'knowledge/glossary.json';
  const glossary: GlossaryTerm[] = [];
  for (const { item, where, id } of items(GLOSSARY)) {
    const before = check.problems.length;
    check.text(GLOSSARY, where, item, 'term');
    check.text(GLOSSARY, where, item, 'definition');
    check.list(GLOSSARY, where, item, 'aliases', true);
    person(GLOSSARY, where, item, 'owner', true);
    docRef(GLOSSARY, where, item, 'source');
    const measure = check.text(GLOSSARY, where, item, 'measure', true);
    unknownNames(GLOSSARY, where, 'measure', measure === undefined ? undefined : [measure], measures, 'measure');
    if (id !== undefined && check.problems.length === before) glossary.push(item as unknown as GlossaryTerm);
  }
  for (const term of duplicates(glossary.map((g) => g.term.toLowerCase()))) {
    check.add(GLOSSARY, `the term "${term}" is defined more than once.`);
  }

  const QUESTIONS = 'knowledge/questions.json';
  const questions: BusinessQuestion[] = [];
  for (const { item, where, id } of items(QUESTIONS)) {
    const before = check.problems.length;
    check.text(QUESTIONS, where, item, 'question');
    person(QUESTIONS, where, item, 'askedBy');
    docRef(QUESTIONS, where, item, 'source');
    const named = check.list(QUESTIONS, where, item, 'measures');
    const by = check.list(QUESTIONS, where, item, 'dimensions', true);
    check.oneOf(QUESTIONS, where, item, 'grain', GRAINS, true);
    const status = check.oneOf(QUESTIONS, where, item, 'status', ['answered', 'open']);
    check.text(QUESTIONS, where, item, 'note', true);
    const priority = item.priority;
    if (priority !== 1 && priority !== 2 && priority !== 3) check.add(QUESTIONS, `${where}: "priority" is ${show(priority)}. It must be 1, 2 or 3.`);
    unknownNames(QUESTIONS, where, 'measures', named, measures, 'measure');
    unknownNames(QUESTIONS, where, 'dimensions', by, dimensions, 'dimension');
    if (status === 'answered' && named !== undefined && named.length === 0) {
      check.add(QUESTIONS, `${where} is marked answered but names no measure.`);
    }
    if (id !== undefined && check.problems.length === before) questions.push(item as unknown as BusinessQuestion);
  }

  // ---------------------------------------------------------------------------------------------- automation and evals

  const ALERTS = 'automation/alerts.json';
  const alerts: AlertRule[] = [];
  for (const { item, where, id } of items(ALERTS)) {
    const before = check.problems.length;
    const kind = check.oneOf(ALERTS, where, item, 'kind', ['change', 'threshold', 'freshness', 'tests', 'loads']);
    check.text(ALERTS, where, item, 'title');
    person(ALERTS, where, item, 'notify');
    if (kind === 'change' || kind === 'threshold') {
      const measure = check.text(ALERTS, where, item, 'measure');
      unknownNames(ALERTS, where, 'measure', measure === undefined ? undefined : [measure], measures, 'measure');
      check.oneOf(ALERTS, where, item, 'grain', GRAINS, kind === 'threshold');
    }
    if (kind === 'change') {
      if (typeof item.threshold !== 'number' || !Number.isFinite(item.threshold)) {
        check.add(ALERTS, `${where}: "threshold" must be a number, e.g. -0.1 for a fall of more than 10%.`);
      }
      unknownNames(ALERTS, where, 'by', check.list(ALERTS, where, item, 'by', true), dimensions, 'dimension');
    }
    if (kind === 'threshold') {
      check.oneOf(ALERTS, where, item, 'op', ['<', '>']);
      if (typeof item.value !== 'number' || !Number.isFinite(item.value)) check.add(ALERTS, `${where}: "value" must be a number.`);
    }
    if (id !== undefined && check.problems.length === before) alerts.push(item as unknown as AlertRule);
  }

  const DIGESTS = 'automation/digest.json';
  const digests: DigestRule[] = [];
  for (const { item, where, id } of items(DIGESTS)) {
    const before = check.problems.length;
    person(DIGESTS, where, item, 'to');
    check.text(DIGESTS, where, item, 'title');
    check.oneOf(DIGESTS, where, item, 'every', ['week', 'month']);
    const named = check.list(DIGESTS, where, item, 'measures');
    if (named !== undefined && named.length === 0) check.add(DIGESTS, `${where} names no measure.`);
    unknownNames(DIGESTS, where, 'measures', named, measures, 'measure');
    unknownNames(DIGESTS, where, 'by', check.list(DIGESTS, where, item, 'by', true), dimensions, 'dimension');
    if (id !== undefined && check.problems.length === before) digests.push(item as unknown as DigestRule);
  }

  const EVALS = 'agent/eval.json';
  const evals: EvalCase[] = [];
  for (const { item, where, id } of items(EVALS)) {
    const before = check.problems.length;
    check.text(EVALS, where, item, 'question');
    check.oneOf(EVALS, where, item, 'expect', ANSWER_KINDS);
    check.text(EVALS, where, item, 'trustedSql', true);
    if (item.query !== undefined) {
      if (!isObject(item.query)) {
        check.add(EVALS, `${where}: "query" must be an object.`);
      } else {
        const query = item.query;
        unknownNames(EVALS, where, 'query.measures', check.list(EVALS, `${where} query`, query, 'measures'), measures, 'measure');
        unknownNames(EVALS, where, 'query.dimensions', check.list(EVALS, `${where} query`, query, 'dimensions', true), dimensions, 'dimension');
        if (Array.isArray(query.filters)) {
          const filtered = query.filters.flatMap((f: unknown) => (isObject(f) && typeof f.dimension === 'string' ? [f.dimension] : []));
          unknownNames(EVALS, where, 'query.filters', filtered, dimensions, 'dimension');
        }
      }
    }
    if (id !== undefined && check.problems.length === before) evals.push(item as unknown as EvalCase);
  }

  // Two things with the same name and the same fault give the same sentence. Once is enough.
  if (check.problems.length > 0 || info === undefined) throw new ProjectError([...new Set(check.problems)]);

  return {
    info,
    knowledge: { people, docs, glossary, questions },
    contracts,
    models,
    tests,
    testSql,
    semantic,
    alerts,
    digests,
    evals,
  };
}

// ------------------------------------------------------------------------------------------------ project.json

function readInfo(check: Checker, parsed: unknown): ProjectInfo | undefined {
  const FILE = 'project.json';
  if (parsed === undefined) return undefined;
  if (!isObject(parsed)) {
    check.add(FILE, 'must be an object.');
    return undefined;
  }
  const before = check.problems.length;
  const name = check.text(FILE, 'the project', parsed, 'name');
  if (name !== undefined && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
    check.add(FILE, `"name" is ${show(name)}. It is the repo name: lower-case words joined by hyphens.`);
  }
  check.text(FILE, 'the project', parsed, 'title');
  check.text(FILE, 'the project', parsed, 'currency');
  if (!isObject(parsed.company)) {
    check.add(FILE, 'the project has no "company".');
  } else {
    for (const key of ['name', 'kind', 'blurb']) check.text(FILE, 'company', parsed.company, key);
  }
  if (typeof parsed.seed !== 'number' || !Number.isInteger(parsed.seed)) check.add(FILE, `"seed" is ${show(parsed.seed)}. It must be a whole number.`);
  if (!isObject(parsed.calendar)) {
    check.add(FILE, 'the project has no "calendar".');
  } else {
    const calendar = parsed.calendar;
    const days = ['start', 'today', 'end'].map((key) => {
      if (!isDay(calendar[key])) {
        check.add(FILE, `calendar: "${key}" is ${show(calendar[key])}. It must be a day written YYYY-MM-DD.`);
        return undefined;
      }
      return calendar[key] as string;
    });
    const [start, today, end] = days;
    if (start !== undefined && today !== undefined && end !== undefined && !(start <= today && today <= end)) {
      check.add(FILE, `calendar: the days must run start, today, end, and they are ${start}, ${today}, ${end}.`);
    }
  }
  return check.problems.length === before ? (parsed as unknown as ProjectInfo) : undefined;
}

// ------------------------------------------------------------------------------------------------ contracts

function readContracts(
  check: Checker,
  paths: string[],
  json: (path: string, required: boolean) => unknown,
): { contracts: SourceContract[]; sourceTables: Set<string>; owners: { path: string; owner: string }[] } {
  const contracts: SourceContract[] = [];
  // Every source table some contract file is about, even one with problems, so that a broken contract is
  // reported once and not again by each model that reads its table.
  const sourceTables = new Set<string>();
  const owners: { path: string; owner: string }[] = [];
  for (const path of paths) {
    if (!path.startsWith('sources/contracts/') || !path.endsWith('.json')) continue;
    sourceTables.add(path.slice('sources/contracts/'.length, -'.json'.length).replace('.', '__'));
    const parsed = json(path, true);
    if (parsed === undefined) continue;
    if (!isObject(parsed)) {
      check.add(path, 'must be an object.');
      continue;
    }
    const before = check.problems.length;
    const where = 'the contract';
    const source = check.text(path, where, parsed, 'source');
    const table = check.text(path, where, parsed, 'table');
    for (const [key, value] of [['source', source], ['table', table]] as const) {
      if (value !== undefined && !SOURCE_NAME.test(value)) {
        check.add(path, `"${key}" is ${show(value)}. It must be lower-case letters, digits and single underscores, starting with a letter.`);
      }
    }
    if (source !== undefined && table !== undefined) sourceTables.add(`${source}__${table}`);
    if (source !== undefined && table !== undefined && path !== `sources/contracts/${source}.${table}.json`) {
      check.add(path, `the contract is for ${source}.${table}, so the file should be sources/contracts/${source}.${table}.json.`);
    }
    check.text(path, where, parsed, 'system');
    check.text(path, where, parsed, 'description');
    const owner = check.text(path, where, parsed, 'owner', true);
    if (owner !== undefined) owners.push({ path, owner });
    check.oneOf(path, where, parsed, 'cadence', CADENCES);
    check.oneOf(path, where, parsed, 'mode', MODES);
    if (parsed.staleAfterDays !== undefined && (typeof parsed.staleAfterDays !== 'number' || !(parsed.staleAfterDays > 0))) {
      check.add(path, `"staleAfterDays" is ${show(parsed.staleAfterDays)}. It must be a number above zero.`);
    }

    const names: string[] = [];
    if (!Array.isArray(parsed.columns) || parsed.columns.length === 0) {
      check.add(path, 'the contract has no "columns".');
    } else {
      parsed.columns.forEach((column: unknown, i: number) => {
        if (!isObject(column)) {
          check.add(path, `column ${i + 1} is not an object.`);
          return;
        }
        const name = check.name(path, `column ${i + 1}`, column, 'name');
        const label = name === undefined ? `column ${i + 1}` : `column "${name}"`;
        if (name !== undefined) {
          names.push(name);
          if (RESERVED_COLUMNS.includes(name)) check.add(path, `${label}: the loader adds a column of that name itself. Call it something else.`);
        }
        if (typeof column.type !== 'string' || !COLUMN_TYPES.includes(column.type as ColumnType)) {
          check.add(path, `${label}: the type ${show(column.type)} is not one I load. Use one of: ${COLUMN_TYPES.join(', ')}.`);
        }
        for (const flag of ['required', 'pii']) {
          if (column[flag] !== undefined && typeof column[flag] !== 'boolean') check.add(path, `${label}: "${flag}" must be true or false.`);
        }
        check.text(path, label, column, 'description', true);
        const accepted = check.list(path, label, column, 'accepted', true);
        if (accepted !== undefined && accepted.length === 0) check.add(path, `${label}: "accepted" is empty, so no value could load.`);
      });
      for (const name of duplicates(names)) check.add(path, `the column "${name}" is listed more than once.`);
    }
    const key = check.list(path, where, parsed, 'key');
    if (key !== undefined) {
      if (key.length === 0) check.add(path, 'the contract has an empty "key".');
      for (const column of key) {
        if (!names.includes(column)) check.add(path, `the key column "${column}" is not one of the columns.`);
      }
      for (const column of duplicates(key)) check.add(path, `the key column "${column}" is listed more than once.`);
    }
    if (check.problems.length === before) contracts.push(parsed as unknown as SourceContract);
  }
  return { contracts, sourceTables, owners };
}

// ------------------------------------------------------------------------------------------------ models

function readModels(
  check: Checker,
  files: Files,
  paths: string[],
  sourceTables: Set<string>,
): { models: ModelDef[]; modelNames: Set<string> } {
  const models: ModelDef[] = [];
  // Every model a file stands for, even one with problems, so a broken model is reported once.
  const modelNames = new Set<string>();
  for (const path of paths) {
    if (!path.startsWith('models/') || !path.endsWith('.sql')) continue;
    const parts = path.split('/');
    if (parts.length !== 3) {
      check.add(path, 'a model sits at models/<layer>/<name>.sql and a test at models/tests/<name>.sql.');
      continue;
    }
    if (parts[1] === 'tests') continue;
    if (!LAYERS.includes(parts[1] as Layer)) {
      check.add(path, `"${parts[1]}" is not a layer. The layers are ${LAYERS.join(', ')}.`);
      continue;
    }
    const layer = parts[1] as Layer;
    const expected = `${layer}.${parts[2].slice(0, -'.sql'.length)}`;
    modelNames.add(expected);
    const before = check.problems.length;

    // The header is the run of "-- key: value" lines at the top. Everything after it is the SELECT.
    const lines = files[path].split('\n');
    const header: Record<string, string> = {};
    let at = 0;
    while (at < lines.length && lines[at].trim() === '') at++;
    for (; at < lines.length; at++) {
      const match = /^--\s*([a-z]+)\s*:\s*(.*)$/.exec(lines[at]);
      if (match === null || !HEADER_KEYS.includes(match[1])) break;
      if (header[match[1]] !== undefined) check.add(path, `the header has "${match[1]}" twice.`);
      header[match[1]] = match[2].trim();
    }
    const sql = lines.slice(at).join('\n').trim().replace(/;\s*$/, '').trim();

    if (header.model === undefined) {
      check.add(path, `no "-- model:" header. The file should start with "-- model: ${expected}".`);
    } else if (header.model !== expected) {
      check.add(path, `the header says "-- model: ${header.model}" but a file here must be ${expected}.`);
    }
    if (!NAME.test(parts[2].slice(0, -'.sql'.length))) {
      check.add(path, 'the file name must be letters, digits and underscores, and not start with a digit.');
    }
    if (header.description === undefined || header.description === '') check.add(path, 'no "-- description:" header.');
    const body = stripSql(sql);
    if (body.trim() === '') {
      check.add(path, 'there is no SELECT under the header.');
    } else if (!/^\s*(select|with|from)\b/i.test(body)) {
      check.add(path, 'a model is one SELECT. This starts with something else.');
    } else if (body.includes(';')) {
      check.add(path, 'a model is one SELECT. This has more than one statement.');
    }
    const depends = header.depends === undefined || header.depends === '' ? [] : header.depends.split(',').map((d) => d.trim());
    for (const name of duplicates(depends)) check.add(path, `"-- depends:" lists ${name} twice.`);

    if (check.problems.length === before) {
      const model: ModelDef = { name: expected, layer, path, description: header.description, depends, sql };
      if (header.grain !== undefined && header.grain !== '') model.grain = header.grain;
      models.push(model);
    }
  }

  // Everything a model may read: other models, each source table raw and as it stands, and the ops tables.
  const readable = new Set<string>(modelNames);
  for (const table of sourceTables) {
    readable.add(`raw.${table}`);
    readable.add(`src.${table}`);
  }
  for (const table of OPS_TABLES) readable.add(table);

  for (const model of models) {
    for (const name of model.depends) {
      if (name === model.name) {
        check.add(model.path, 'the model depends on itself.');
      } else if (!readable.has(name)) {
        check.add(model.path, `depends on ${name}, which is ${describeMissing(name)}.`);
      }
    }
    // The build order comes from "depends", so it has to agree with what the SQL reads.
    const reads = tablesRead(model.sql, readable);
    for (const name of reads) {
      if (name !== model.name && !model.depends.includes(name)) {
        check.add(model.path, `the SQL reads ${name} but "-- depends:" does not list it.`);
      }
    }
    for (const name of model.depends) {
      if (readable.has(name) && name !== model.name && !reads.has(name)) {
        check.add(model.path, `"-- depends:" lists ${name} but the SQL does not read it.`);
      }
    }
  }

  let ordered = models;
  try {
    ordered = buildOrder(models);
  } catch (error) {
    // buildOrder names the cycle. The problem is filed under the first model in it.
    const message = error instanceof Error ? error.message : String(error);
    const first = /in a circle: (\S+) ->/.exec(message)?.[1];
    check.add(models.find((m) => m.name === first)?.path ?? 'models', message);
  }
  return { models: ordered, modelNames };
}

function describeMissing(name: string): string {
  const schema = name.split('.')[0];
  if (schema === 'raw' || schema === 'src') return 'not a source table with a contract';
  if (schema === 'ops') return 'not an ops table';
  return 'not a model';
}

/** SQL with its comments and quoted text blanked out, so words inside them are not taken for code. */
function stripSql(sql: string): string {
  return sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
}

/** The known tables a piece of SQL names as schema.table. */
function tablesRead(sql: string, known: Set<string>): Set<string> {
  const found = new Set<string>();
  const pattern = /(?<![\w."])"?(raw|src|staging|core|mart|ops)"?\s*\.\s*"?([A-Za-z_][A-Za-z0-9_]*)"?/g;
  for (const match of stripSql(sql).matchAll(pattern)) {
    const name = `${match[1]}.${match[2]}`;
    if (known.has(name)) found.add(name);
  }
  return found;
}

// ------------------------------------------------------------------------------------------------ model tests

function readTests(
  check: Checker,
  files: Files,
  paths: string[],
  json: (path: string, required: boolean) => unknown,
  modelNames: Set<string>,
): { tests: ModelTest[]; testSql: Record<string, string> } {
  const FILE = 'models/tests.json';
  const tests: ModelTest[] = [];
  const testSql: Record<string, string> = {};
  const parsed = json(FILE, false);
  if (parsed !== undefined && !Array.isArray(parsed)) check.add(FILE, 'must be a list.');
  const list: unknown[] = Array.isArray(parsed) ? parsed : [];

  list.forEach((item, i) => {
    const where = `test ${i + 1}`;
    if (!isObject(item)) {
      check.add(FILE, `${where} is not an object.`);
      return;
    }
    const before = check.problems.length;
    const model = check.text(FILE, where, item, 'model');
    if (model !== undefined && !modelNames.has(model)) check.add(FILE, `${where} is on ${show(model)}, which is not a model.`);
    const kind = check.oneOf(FILE, where, item, 'test', ['unique', 'not_null', 'relationship', 'accepted_values', 'sql']);
    const columns = (key: string): void => {
      const names = check.list(FILE, where, item, key);
      if (names === undefined) return;
      if (names.length === 0) check.add(FILE, `${where}: "${key}" is empty.`);
      for (const name of names) {
        if (!NAME.test(name)) check.add(FILE, `${where}: ${show(name)} is not a column name.`);
      }
    };
    if (kind === 'unique' || kind === 'not_null') columns('columns');
    if (kind === 'relationship') {
      check.name(FILE, where, item, 'column');
      check.name(FILE, where, item, 'toColumn');
      const to = check.text(FILE, where, item, 'to');
      if (to !== undefined && !modelNames.has(to)) check.add(FILE, `${where} points at ${show(to)}, which is not a model.`);
    }
    if (kind === 'accepted_values') {
      check.name(FILE, where, item, 'column');
      const values = check.list(FILE, where, item, 'values');
      if (values !== undefined && values.length === 0) check.add(FILE, `${where}: "values" is empty.`);
    }
    if (kind === 'sql') {
      check.text(FILE, where, item, 'name');
      const path = check.text(FILE, where, item, 'path');
      if (path !== undefined) {
        if (!/^models\/tests\/[^/]+\.sql$/.test(path)) {
          check.add(FILE, `${where}: the path ${show(path)} should be models/tests/<name>.sql.`);
        } else if (files[path] === undefined) {
          check.add(FILE, `${where}: there is no file ${path}.`);
        } else {
          const sql = files[path].trim().replace(/;\s*$/, '').trim();
          if (stripSql(sql).trim() === '') check.add(path, 'the test has no query in it.');
          else if (stripSql(sql).includes(';')) check.add(path, 'a test is one query. This has more than one statement.');
          testSql[path] = sql;
        }
      }
    }
    if (check.problems.length === before) tests.push(item as unknown as ModelTest);
  });

  for (const name of duplicates(tests.map((t) => `${t.model}: ${testName(t)}`))) {
    check.add(FILE, `the test ${name} is listed more than once.`);
  }
  for (const path of paths) {
    if (/^models\/tests\/[^/]+\.sql$/.test(path) && testSql[path] === undefined && !list.some((t) => isObject(t) && t.path === path)) {
      check.add(path, `no test in ${FILE} uses this file.`);
    }
  }
  return { tests, testSql };
}

// ------------------------------------------------------------------------------------------------ semantic model

function readSemantic(check: Checker, parsed: unknown, modelNames: Set<string>): SemanticModel {
  const FILE = 'semantic/model.json';
  const empty: SemanticModel = { facts: [], dimensions: [], measures: [] };
  if (parsed === undefined) return empty;
  if (!isObject(parsed)) {
    check.add(FILE, 'must be an object with "facts", "dimensions" and "measures".');
    return empty;
  }
  const section = (key: string): Json[] => {
    const value = parsed[key];
    if (!Array.isArray(value)) {
      check.add(FILE, `"${key}" must be a list.`);
      return [];
    }
    return value.filter((item: unknown, i: number): item is Json => {
      if (!isObject(item)) check.add(FILE, `${key}: item ${i + 1} is not an object.`);
      return isObject(item);
    });
  };
  const label = (kind: string, item: Json, i: number): string => (typeof item.name === 'string' ? `${kind} "${item.name}"` : `${kind} ${i + 1}`);

  // Facts.
  const facts: FactDef[] = [];
  section('facts').forEach((item, i) => {
    const where = label('fact', item, i);
    const before = check.problems.length;
    check.name(FILE, where, item, 'name');
    check.text(FILE, where, item, 'label');
    check.text(FILE, where, item, 'grain');
    check.name(FILE, where, item, 'time');
    check.text(FILE, where, item, 'description', true);
    const table = check.text(FILE, where, item, 'table');
    if (table !== undefined && !modelNames.has(table)) check.add(FILE, `${where}: the table ${show(table)} is not a model.`);
    if (!Array.isArray(item.joins)) {
      check.add(FILE, `${where} has no "joins". Use an empty list when it joins nothing.`);
    } else {
      const joined: string[] = [];
      item.joins.forEach((join: unknown, j: number) => {
        if (!isObject(join)) {
          check.add(FILE, `${where}: join ${j + 1} is not an object.`);
          return;
        }
        const to = check.text(FILE, `${where} join ${j + 1}`, join, 'table');
        check.text(FILE, `${where} join ${j + 1}`, join, 'on');
        if (to !== undefined) {
          joined.push(to);
          if (!modelNames.has(to)) check.add(FILE, `${where}: it joins ${show(to)}, which is not a model.`);
        }
      });
      for (const to of duplicates(joined)) check.add(FILE, `${where} joins ${to} more than once.`);
    }
    if (check.problems.length === before) facts.push(item as unknown as FactDef);
  });
  const allFactNames = section0Names(parsed.facts);
  for (const name of duplicates(allFactNames)) check.add(FILE, `the fact "${name}" is defined more than once.`);
  const factNames = new Set(allFactNames);
  const joinedTables = new Set<string>();
  for (const fact of Array.isArray(parsed.facts) ? parsed.facts : []) {
    for (const join of isObject(fact) && Array.isArray(fact.joins) ? fact.joins : []) {
      if (isObject(join) && typeof join.table === 'string') joinedTables.add(join.table);
    }
  }

  // Dimensions.
  const dimensions: DimensionDef[] = [];
  section('dimensions').forEach((item, i) => {
    const where = label('dimension', item, i);
    const before = check.problems.length;
    check.name(FILE, where, item, 'name');
    check.text(FILE, where, item, 'label');
    check.oneOf(FILE, where, item, 'kind', ['category', 'flag', 'number']);
    check.name(FILE, where, item, 'column');
    check.name(FILE, where, item, 'sortBy', true);
    check.text(FILE, where, item, 'description', true);
    check.list(FILE, where, item, 'synonyms', true);
    const table = check.text(FILE, where, item, 'table');
    if (table !== undefined && !factNames.has(table)) {
      if (!modelNames.has(table)) {
        check.add(FILE, `${where}: the table ${show(table)} is neither a model nor the name of a fact.`);
      } else if (!joinedTables.has(table)) {
        check.add(FILE, `${where}: no fact joins ${table}, so no measure could be split by it.`);
      }
    }
    if (check.problems.length === before) dimensions.push(item as unknown as DimensionDef);
  });

  // Measures.
  const allMeasureNames = section0Names(parsed.measures);
  const measureNames = new Set(allMeasureNames);
  const measures: MeasureDef[] = [];
  const uses = new Map<string, string[]>();
  section('measures').forEach((item, i) => {
    const where = label('measure', item, i);
    const before = check.problems.length;
    const name = check.name(FILE, where, item, 'name');
    check.text(FILE, where, item, 'label');
    check.text(FILE, where, item, 'description');
    check.oneOf(FILE, where, item, 'format', FORMATS);
    check.oneOf(FILE, where, item, 'good', ['up', 'down'], true);
    check.oneOf(FILE, where, item, 'sort', ['asc', 'desc'], true);
    check.list(FILE, where, item, 'synonyms', true);
    check.text(FILE, where, item, 'glossary', true);
    const type = check.oneOf(FILE, where, item, 'type', [...AGGREGATES, 'ratio', 'derived', 'xirr']);
    const fact = (): void => {
      const named = check.text(FILE, where, item, 'fact');
      if (named !== undefined && !factNames.has(named)) check.add(FILE, `${where}: the fact ${show(named)} is not defined.`);
    };
    const other = (key: string, optional = false): string | undefined => {
      const named = check.text(FILE, where, item, key, optional);
      if (named !== undefined && !measureNames.has(named)) check.add(FILE, `${where}: "${key}" names ${show(named)}, which is not a measure.`);
      return named;
    };
    const used: string[] = [];
    if (type !== undefined && AGGREGATES.includes(type)) {
      fact();
      check.text(FILE, where, item, 'expr');
      check.text(FILE, where, item, 'where', true);
      check.oneOf(FILE, where, item, 'time', ['additive', 'last', 'cumulative'], true);
    } else if (type === 'ratio') {
      for (const key of ['numerator', 'denominator']) {
        const named = other(key);
        if (named !== undefined) used.push(named);
      }
    } else if (type === 'derived') {
      const expr = check.text(FILE, where, item, 'expr');
      if (expr !== undefined) {
        const named = [...expr.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1].trim());
        if (named.length === 0) check.add(FILE, `${where}: the expression names no measure. Write each one in braces, e.g. {revenue}.`);
        for (const n of named) {
          if (!measureNames.has(n)) check.add(FILE, `${where}: the expression names {${n}}, which is not a measure.`);
          used.push(n);
        }
      }
    } else if (type === 'xirr') {
      fact();
      check.text(FILE, where, item, 'amount');
      check.name(FILE, where, item, 'date');
      check.text(FILE, where, item, 'where', true);
      const terminal = other('terminal', true);
      if (terminal !== undefined) used.push(terminal);
    }
    if (name !== undefined) uses.set(name, used);
    if (check.problems.length === before) measures.push(item as unknown as MeasureDef);
  });

  for (const name of duplicates(section0Names(parsed.dimensions))) check.add(FILE, `the dimension "${name}" is defined more than once.`);
  for (const name of duplicates(allMeasureNames)) check.add(FILE, `the measure "${name}" is defined more than once.`);
  const dimensionNames = new Set(section0Names(parsed.dimensions));
  for (const name of allMeasureNames) {
    if (dimensionNames.has(name)) check.add(FILE, `"${name}" is both a measure and a dimension. A result has one column per name.`);
  }
  for (const name of [...new Set([...allMeasureNames, ...dimensionNames])]) {
    if (name === 'period') check.add(FILE, '"period" is the name of the time column in a result, so nothing else can be called that.');
  }

  // A measure built from other measures must not lead back to itself.
  const state = new Map<string, 'open' | 'done'>();
  const reported = new Set<string>();
  const visit = (name: string, trail: string[]): void => {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'open') {
      const loop = [...trail.slice(trail.indexOf(name)), name];
      const key = [...loop.slice(0, -1)].sort().join(',');
      if (!reported.has(key)) check.add(FILE, `these measures are built from each other in a circle: ${loop.join(' -> ')}.`);
      reported.add(key);
      return;
    }
    state.set(name, 'open');
    for (const next of uses.get(name) ?? []) visit(next, [...trail, name]);
    state.set(name, 'done');
  };
  for (const name of [...uses.keys()].sort()) visit(name, []);

  return { facts, dimensions, measures };
}

/** The "name" of each object in a list, whatever else is wrong with it. */
function section0Names(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => (isObject(item) && typeof item.name === 'string' ? [item.name] : []));
}

// ------------------------------------------------------------------------------------------------ knowledge documents

function readDoc(check: Checker, path: string, text: string): KnowledgeDoc | undefined {
  const id = path.slice('knowledge/'.length, -'.md'.length);
  const kind: KnowledgeDoc['kind'] =
    id === 'brief' ? 'brief' : id.startsWith('interviews/') ? 'interview' : id === 'sources' ? 'sources' : id === 'decisions' ? 'decisions' : 'note';
  const before = check.problems.length;

  // Front matter: "key: value" lines between two --- lines at the very top.
  const meta: Record<string, string> = {};
  let lines = text.split('\n');
  if (lines[0].trim() === '---') {
    const close = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
    if (close === -1) {
      check.add(path, 'the front matter opens with --- and never closes.');
    } else {
      for (const line of lines.slice(1, close)) {
        if (line.trim() === '') continue;
        const match = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
        if (match === null) {
          check.add(path, `the front matter line ${show(line)} is not "key: value".`);
        } else if (meta[match[1]] !== undefined) {
          check.add(path, `the front matter has "${match[1]}" twice.`);
        } else {
          meta[match[1]] = match[2].trim();
        }
      }
      lines = lines.slice(close + 1);
    }
  }

  const body = lines.join('\n').trim();
  const bodyLines = body.split('\n');
  const titleAt = bodyLines.findIndex((line) => line.startsWith('# '));
  if (titleAt === -1) {
    check.add(path, 'no title. The file needs a line starting "# ".');
    return undefined;
  }
  const title = bodyLines[titleAt].slice(2).trim();
  if (title === '') check.add(path, 'the title is empty.');

  // What comes before the first "## " heading is a section under the title.
  const sections: { heading: string; text: string }[] = [];
  let heading = title;
  let held: string[] = [];
  const close = (): void => {
    const sectionText = held.join('\n').trim();
    if (sectionText !== '' || heading !== title) sections.push({ heading, text: sectionText });
  };
  for (const line of bodyLines.slice(titleAt + 1)) {
    if (line.startsWith('## ')) {
      close();
      heading = line.slice(3).trim();
      held = [];
    } else {
      held.push(line);
    }
  }
  close();

  return check.problems.length === before ? { id, kind, title, meta, body, sections } : undefined;
}

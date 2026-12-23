import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ProjectError, loadProject } from '../../platform/project.ts';
import { rng } from '../../platform/text.ts';
import type { Files } from '../../platform/types.ts';
import { fixtureFiles } from './fixture.ts';

// The test project as it is on disk, with or without the knowledge, agent and automation files other people
// add to it. These tests bring their own copies of those, so they do not depend on what is there.
function bare(): Files {
  const files = fixtureFiles();
  for (const path of Object.keys(files)) {
    if (path.startsWith('knowledge/') || path.startsWith('agent/') || path.startsWith('automation/')) delete files[path];
  }
  return files;
}

const BRIEF = `---
written: 2026-01-12
by: the engineer
---

# What the wholesaler wants

They want one place to see sales and stock.

## Who asked

The owner and the warehouse lead.

## What is out of scope

Supplier invoices.
`;

function full(): Files {
  return {
    ...bare(),
    'knowledge/people.json': JSON.stringify([
      { id: 'owner', name: 'Tavi Orlen', role: 'Owner', cares: 'Whether the month made money.' },
      { id: 'warehouse', name: 'Mika Dorn', role: 'Warehouse lead', cares: 'What is running low.' },
    ]),
    'knowledge/brief.md': BRIEF,
    'knowledge/interviews/owner.md': '# Talking to the owner\n\n## Revenue\n\nReturned lines do not count.\n',
    'knowledge/sources.md': '# Where the data comes from\n\nThree systems.\n',
    'knowledge/decisions.md': '# Decisions\n\n## Cost\n\nCurrent cost, not cost at the time.\n',
    'knowledge/stock-notes.md': '# Notes on stock\n',
    'knowledge/glossary.json': JSON.stringify([
      { id: 'revenue', term: 'Revenue', definition: 'Money from lines that were not returned.', aliases: ['sales'], owner: 'owner', source: 'interviews/owner', measure: 'revenue' },
      { id: 'stock-on-hand', term: 'Stock on hand', definition: 'Units in the warehouse at close.', owner: 'warehouse' },
    ]),
    'knowledge/questions.json': JSON.stringify([
      { id: 'q-revenue', question: 'How much did we sell each month?', askedBy: 'owner', source: 'interviews/owner', measures: ['revenue'], dimensions: ['segment'], grain: 'month', priority: 1, status: 'answered' },
      { id: 'q-supplier', question: 'Which supplier is slowest?', askedBy: 'warehouse', measures: [], priority: 3, status: 'open', note: 'No supplier data is collected.' },
    ]),
    'automation/alerts.json': JSON.stringify([
      { id: 'revenue-drop', kind: 'change', title: 'Revenue fell', measure: 'revenue', grain: 'week', threshold: -0.1, by: ['region'], notify: 'owner' },
      { id: 'low-stock', kind: 'threshold', title: 'Stock is low', measure: 'stock_on_hand', op: '<', value: 2000, notify: 'warehouse' },
      { id: 'late-files', kind: 'freshness', title: 'A file is late', notify: 'owner' },
    ]),
    'automation/digest.json': JSON.stringify([{ id: 'weekly', to: 'owner', title: 'The week', every: 'week', measures: ['revenue', 'orders'], by: ['category'] }]),
    'agent/eval.json': JSON.stringify([
      { id: 'e1', question: 'revenue by region', expect: 'result', query: { measures: ['revenue'], dimensions: ['region'] }, trustedSql: 'select 1' },
      { id: 'e2', question: 'what is the weather', expect: 'decline' },
    ]),
  };
}

function problemsOf(files: Files): string[] {
  try {
    loadProject(files);
  } catch (error) {
    assert.ok(error instanceof ProjectError, `expected a ProjectError, got ${String(error)}`);
    assert.ok(error instanceof Error);
    assert.equal(error.problems.length > 0, true);
    for (const problem of error.problems) assert.ok(error.message.includes(problem));
    return error.problems;
  }
  return [];
}

function editJson(files: Files, path: string, change: (value: any) => void): void {
  const value = JSON.parse(files[path]);
  change(value);
  files[path] = JSON.stringify(value);
}

function byName(list: any[], name: string): any {
  const found = list.find((item) => item.name === name || item.id === name);
  assert.ok(found, `nothing called ${name}`);
  return found;
}

// ------------------------------------------------------------------------------------------------ what loads

test('the test project loads, with its models in build order', () => {
  const project = loadProject(bare());
  assert.equal(project.info.name, 'test-wholesaler');
  assert.equal(project.info.calendar.today, '2026-03-31');
  assert.deepEqual(project.contracts.map((c) => `${c.source}.${c.table}`), ['bank.flows', 'shop.customers', 'shop.orders', 'shop.products', 'stock.levels']);
  assert.equal(project.models.length, 10);
  assert.equal(project.tests.length, 19);
  assert.equal(project.semantic.facts.length, 3);
  assert.equal(project.semantic.dimensions.length, 7);
  assert.equal(project.semantic.measures.length, 13);
  assert.deepEqual(Object.keys(project.testSql), ['models/tests/stock_has_every_day.sql']);
  assert.ok(project.testSql['models/tests/stock_has_every_day.sql'].includes('mart.fact_stock_daily'));

  const at = (name: string): number => project.models.findIndex((m) => m.name === name);
  for (const model of project.models) {
    for (const dependency of model.depends) {
      if (at(dependency) !== -1) assert.ok(at(dependency) < at(model.name), `${dependency} should come before ${model.name}`);
    }
  }
  const fact = project.models[at('core.fact_order_line')];
  assert.equal(fact.layer, 'core');
  assert.equal(fact.path, 'models/core/fact_order_line.sql');
  assert.equal(fact.grain, 'one row per order line');
  assert.deepEqual(fact.depends, ['staging.stg_orders', 'core.dim_customer', 'core.dim_product']);
  assert.ok(fact.sql.startsWith('select'), 'the header is not part of the SQL');
  assert.ok(!fact.sql.includes('-- model:'));
});

test('the test project as it is on disk loads, whatever optional files it has', () => {
  const project = loadProject(fixtureFiles());
  assert.equal(project.models.length, 10);
});

test('knowledge, agent and automation files are optional', () => {
  const project = loadProject(bare());
  assert.deepEqual(project.knowledge, { people: [], docs: [], glossary: [], questions: [] });
  assert.deepEqual(project.alerts, []);
  assert.deepEqual(project.digests, []);
  assert.deepEqual(project.evals, []);
});

test('knowledge, agent and automation files are read when they are there', () => {
  const project = loadProject(full());
  assert.deepEqual(project.knowledge.people.map((p) => p.id), ['owner', 'warehouse']);
  assert.deepEqual(project.knowledge.glossary.map((g) => g.id), ['revenue', 'stock-on-hand']);
  assert.equal(project.knowledge.glossary[0].measure, 'revenue');
  assert.deepEqual(project.knowledge.questions.map((q) => [q.id, q.status, q.priority]), [
    ['q-revenue', 'answered', 1],
    ['q-supplier', 'open', 3],
  ]);
  assert.deepEqual(project.alerts.map((a) => a.kind), ['change', 'threshold', 'freshness']);
  assert.deepEqual(project.digests.map((d) => d.to), ['owner']);
  assert.deepEqual(project.evals.map((e) => e.expect), ['result', 'decline']);
});

test("a document's kind comes from its path, its title from the first heading, and it splits into sections", () => {
  const docs = new Map(loadProject(full()).knowledge.docs.map((d) => [d.id, d]));
  assert.deepEqual([...docs.keys()].sort(), ['brief', 'decisions', 'interviews/owner', 'sources', 'stock-notes']);
  assert.equal(docs.get('brief')?.kind, 'brief');
  assert.equal(docs.get('interviews/owner')?.kind, 'interview');
  assert.equal(docs.get('sources')?.kind, 'sources');
  assert.equal(docs.get('decisions')?.kind, 'decisions');
  assert.equal(docs.get('stock-notes')?.kind, 'note');

  const brief = docs.get('brief');
  assert.ok(brief);
  assert.equal(brief.title, 'What the wholesaler wants');
  assert.deepEqual(brief.meta, { written: '2026-01-12', by: 'the engineer' });
  assert.ok(brief.body.startsWith('# What the wholesaler wants'));
  assert.ok(!brief.body.includes('written:'), 'front matter is not part of the body');
  assert.deepEqual(brief.sections, [
    { heading: 'What the wholesaler wants', text: 'They want one place to see sales and stock.' },
    { heading: 'Who asked', text: 'The owner and the warehouse lead.' },
    { heading: 'What is out of scope', text: 'Supplier invoices.' },
  ]);
  // No text before the first "## ": no section under the title.
  assert.deepEqual(docs.get('decisions')?.sections, [{ heading: 'Cost', text: 'Current cost, not cost at the time.' }]);
  assert.deepEqual(docs.get('stock-notes')?.sections, []);
  assert.deepEqual(docs.get('stock-notes')?.meta, {});
});

test('Windows line ends and a byte order mark change nothing', () => {
  const files = full();
  const windows: Files = {};
  for (const [path, text] of Object.entries(files)) windows[path] = `\uFEFF${text.replace(/\n/g, '\r\n')}`;
  assert.deepEqual(loadProject(windows), loadProject(files));
});

test('files the loader has no use for are left alone', () => {
  const files = { ...full(), 'README.md': '# Read me', 'sources/generate.ts': 'export {}', 'notes/todo.txt': 'x' };
  assert.deepEqual(loadProject(files), loadProject(full()));
});

test('the same files give the same project whatever order they are listed in', () => {
  const files = full();
  const reversed: Files = {};
  for (const path of Object.keys(files).reverse()) reversed[path] = files[path];
  assert.deepEqual(loadProject(reversed), loadProject(files));
});

// ------------------------------------------------------------------------------------------------ what does not

interface Mistake {
  name: string;
  /** Two mistakes with the same slot cannot be made together. */
  slot: string;
  make(files: Files): void;
  /** Text one of the problems must hold. It always starts with the file at fault. */
  expect: string;
  /** Left out of the random mixes: it stops other mistakes in the same file from being seen. */
  alone?: boolean;
}

const MODEL = 'semantic/model.json';
const replaceIn = (path: string, from: string, to: string) => (files: Files) => {
  assert.ok(files[path].includes(from), `${path} does not hold ${from}`);
  files[path] = files[path].replace(from, to);
};

const MISTAKES: Mistake[] = [
  // project.json
  { name: 'project.json is not JSON', slot: 'project', alone: true, make: (f) => void (f['project.json'] = '{ "name": '), expect: 'project.json: not valid JSON' },
  { name: 'project.json is missing', slot: 'project', alone: true, make: (f) => void delete f['project.json'], expect: 'project.json: the file is missing.' },
  { name: 'calendar days out of order', slot: 'project', make: (f) => editJson(f, 'project.json', (p) => (p.calendar.end = '2026-01-01')), expect: 'project.json: calendar: the days must run start, today, end' },
  { name: 'a calendar day that is not a day', slot: 'project', make: (f) => editJson(f, 'project.json', (p) => (p.calendar.start = '2025-02-30')), expect: 'project.json: calendar: "start" is "2025-02-30"' },
  { name: 'no company', slot: 'project-company', make: (f) => editJson(f, 'project.json', (p) => delete p.company), expect: 'project.json: the project has no "company".' },
  { name: 'seed is not a whole number', slot: 'project-seed', make: (f) => editJson(f, 'project.json', (p) => (p.seed = 1.5)), expect: 'project.json: "seed" is 1.5' },

  // contracts
  { name: 'a contract that is not JSON', slot: 'bank', alone: true, make: (f) => void (f['sources/contracts/bank.flows.json'] += '}'), expect: 'sources/contracts/bank.flows.json: not valid JSON' },
  { name: 'unknown column type', slot: 'orders-type', make: (f) => editJson(f, 'sources/contracts/shop.orders.json', (c) => (byName(c.columns, 'quantity').type = 'INT')), expect: 'sources/contracts/shop.orders.json: column "quantity": the type "INT" is not one I load' },
  { name: 'key column that is not a column', slot: 'orders-key', make: (f) => editJson(f, 'sources/contracts/shop.orders.json', (c) => c.key.push('line_no')), expect: 'sources/contracts/shop.orders.json: the key column "line_no" is not one of the columns.' },
  { name: 'column listed twice', slot: 'products-dup', make: (f) => editJson(f, 'sources/contracts/shop.products.json', (c) => c.columns.push({ name: 'category', type: 'VARCHAR' })), expect: 'sources/contracts/shop.products.json: the column "category" is listed more than once.' },
  { name: 'a column with a name the loader uses', slot: 'stock-reserved', make: (f) => editJson(f, 'sources/contracts/stock.levels.json', (c) => c.columns.push({ name: '_row', type: 'BIGINT' })), expect: 'sources/contracts/stock.levels.json: column "_row": the loader adds a column of that name itself' },
  { name: 'a column name that is not a name', slot: 'stock-name', make: (f) => editJson(f, 'sources/contracts/stock.levels.json', (c) => c.columns.push({ name: 'on hand"; drop table x; --', type: 'BIGINT' })), expect: '"name" is "on hand\\"; drop table x; --". A name is letters, digits and underscores' },
  { name: 'unknown mode', slot: 'customers-mode', make: (f) => editJson(f, 'sources/contracts/shop.customers.json', (c) => (c.mode = 'merge')), expect: 'sources/contracts/shop.customers.json: the contract: "mode" is "merge". It must be one of: append, upsert, snapshot.' },
  {
    name: 'contract in the wrong file',
    slot: 'bank-file',
    make: (f) => {
      f['sources/contracts/bank.payments.json'] = f['sources/contracts/bank.flows.json'];
      delete f['sources/contracts/bank.flows.json'];
    },
    expect: 'sources/contracts/bank.payments.json: the contract is for bank.flows, so the file should be sources/contracts/bank.flows.json.',
  },
  { name: 'contract owner nobody knows', slot: 'products-owner', make: (f) => editJson(f, 'sources/contracts/shop.products.json', (c) => (c.owner = 'nobody')), expect: 'sources/contracts/shop.products.json: "owner" names "nobody", who is not in knowledge/people.json.' },

  // models
  { name: 'model with no header', slot: 'dim_product', make: replaceIn('models/core/dim_product.sql', '-- model: core.dim_product\n', ''), expect: 'models/core/dim_product.sql: no "-- model:" header. The file should start with "-- model: core.dim_product".' },
  { name: 'model whose name does not match its folder', slot: 'stg_products', make: replaceIn('models/staging/stg_products.sql', '-- model: staging.stg_products', '-- model: core.stg_products'), expect: 'models/staging/stg_products.sql: the header says "-- model: core.stg_products" but a file here must be staging.stg_products.' },
  { name: 'model with no description', slot: 'stg_bank', make: (f) => void (f['models/staging/stg_bank_flows.sql'] = f['models/staging/stg_bank_flows.sql'].replace(/-- description:.*\n/, '')), expect: 'models/staging/stg_bank_flows.sql: no "-- description:" header.' },
  { name: 'dependency on a model that does not exist', slot: 'fact_cashflow', make: replaceIn('models/core/fact_cashflow.sql', '-- depends: staging.stg_bank_flows', '-- depends: staging.stg_bank_flows, staging.stg_ledger'), expect: 'models/core/fact_cashflow.sql: depends on staging.stg_ledger, which is not a model.' },
  { name: 'dependency on a source table with no contract', slot: 'stg_stock', make: replaceIn('models/staging/stg_stock_levels.sql', '-- depends: src.stock__levels', '-- depends: src.stock__levels, raw.stock__counts'), expect: 'models/staging/stg_stock_levels.sql: depends on raw.stock__counts, which is not a source table with a contract.' },
  { name: 'SQL reads a table the header does not list', slot: 'fact_order_line', make: replaceIn('models/core/fact_order_line.sql', '-- depends: staging.stg_orders, core.dim_customer, core.dim_product', '-- depends: staging.stg_orders, core.dim_customer'), expect: 'models/core/fact_order_line.sql: the SQL reads core.dim_product but "-- depends:" does not list it.' },
  { name: 'header lists a table the SQL does not read', slot: 'stg_orders', make: replaceIn('models/staging/stg_orders.sql', '-- depends: src.shop__orders', '-- depends: src.shop__orders, src.shop__products'), expect: 'models/staging/stg_orders.sql: "-- depends:" lists src.shop__products but the SQL does not read it.' },
  {
    name: 'a cycle',
    slot: 'stg_customers',
    make: (f) => {
      f['models/staging/stg_customers.sql'] = '-- model: staging.stg_customers\n-- description: x\n-- depends: core.dim_customer\nselect * from core.dim_customer\n';
    },
    expect: 'models/core/dim_customer.sql: These models depend on each other in a circle: core.dim_customer -> staging.stg_customers -> core.dim_customer.',
  },
  { name: 'a model that is two statements', slot: 'fact_stock', make: (f) => void (f['models/mart/fact_stock_daily.sql'] += ';\ndrop table core.dim_product'), expect: 'models/mart/fact_stock_daily.sql: a model is one SELECT. This has more than one statement.' },
  { name: 'a model in a folder that is not a layer', slot: 'new-layer', make: (f) => void (f['models/reports/x.sql'] = '-- model: reports.x\n-- description: x\nselect 1 as a\n'), expect: 'models/reports/x.sql: "reports" is not a layer.' },
  { name: 'a model that is not a SELECT', slot: 'new-model', make: (f) => void (f['models/mart/wipe.sql'] = '-- model: mart.wipe\n-- description: x\ndelete from core.dim_product\n'), expect: 'models/mart/wipe.sql: a model is one SELECT. This starts with something else.' },

  // model tests
  { name: 'tests.json is not JSON', slot: 'tests', alone: true, make: (f) => void (f['models/tests.json'] = '[{]'), expect: 'models/tests.json: not valid JSON' },
  { name: 'test on a model that does not exist', slot: 'tests-model', make: (f) => editJson(f, 'models/tests.json', (t) => t.push({ model: 'core.dim_supplier', test: 'unique', columns: ['supplier_key'] })), expect: ' is on "core.dim_supplier", which is not a model.' },
  { name: 'relationship to a model that does not exist', slot: 'tests-rel', make: (f) => editJson(f, 'models/tests.json', (t) => (t[10].to = 'core.dim_client')), expect: 'models/tests.json: test 11 points at "core.dim_client", which is not a model.' },
  { name: 'sql test with no file', slot: 'tests-sql', make: (f) => editJson(f, 'models/tests.json', (t) => t.push({ model: 'core.fact_cashflow', test: 'sql', name: 'flows_balance', path: 'models/tests/flows_balance.sql' })), expect: ': there is no file models/tests/flows_balance.sql.' },
  { name: 'test file nothing uses', slot: 'tests-unused', make: (f) => void (f['models/tests/forgotten.sql'] = 'select 1 where false'), expect: 'models/tests/forgotten.sql: no test in models/tests.json uses this file.' },
  { name: 'the same test twice', slot: 'tests-twice', make: (f) => editJson(f, 'models/tests.json', (t) => t.push({ model: 'core.fact_cashflow', test: 'unique', columns: ['flow_id'] })), expect: 'models/tests.json: the test core.fact_cashflow: unique(flow_id) is listed more than once.' },
  { name: 'unknown kind of test', slot: 'tests-kind', make: (f) => editJson(f, 'models/tests.json', (t) => (t[2].test = 'positive')), expect: 'models/tests.json: test 3: "test" is "positive".' },

  // semantic model
  { name: 'semantic model is not JSON', slot: 'model', alone: true, make: (f) => void (f[MODEL] = 'facts:'), expect: 'semantic/model.json: not valid JSON' },
  { name: 'semantic model is missing', slot: 'model', alone: true, make: (f) => void delete f[MODEL], expect: 'semantic/model.json: the file is missing.' },
  { name: 'fact on a table that is not a model', slot: 'm-fact-table', make: (f) => editJson(f, MODEL, (m) => (byName(m.facts, 'cashflow').table = 'core.fact_cash')), expect: 'semantic/model.json: fact "cashflow": the table "core.fact_cash" is not a model.' },
  { name: 'fact joining a table that is not a model', slot: 'm-fact-join', make: (f) => editJson(f, MODEL, (m) => byName(m.facts, 'stock').joins.push({ table: 'core.dim_shelf', on: 'f.shelf = d.shelf' })), expect: 'semantic/model.json: fact "stock": it joins "core.dim_shelf", which is not a model.' },
  { name: 'measure on a fact that does not exist', slot: 'm-measure-fact', make: (f) => editJson(f, MODEL, (m) => (byName(m.measures, 'units').fact = 'sales')), expect: 'semantic/model.json: measure "units": the fact "sales" is not defined.' },
  { name: 'ratio naming a measure that does not exist', slot: 'm-ratio', make: (f) => editJson(f, MODEL, (m) => (byName(m.measures, 'avg_order_value').denominator = 'baskets')), expect: 'semantic/model.json: measure "avg_order_value": "denominator" names "baskets", which is not a measure.' },
  { name: 'derived measure naming a measure that does not exist', slot: 'm-derived', make: (f) => editJson(f, MODEL, (m) => (byName(m.measures, 'gross_margin').expr = '{revenue} - {cogs}')), expect: 'semantic/model.json: measure "gross_margin": the expression names {cogs}, which is not a measure.' },
  { name: 'dimension on a table nothing knows', slot: 'm-dim-table', make: (f) => editJson(f, MODEL, (m) => (byName(m.dimensions, 'category').table = 'core.dim_range')), expect: 'semantic/model.json: dimension "category": the table "core.dim_range" is neither a model nor the name of a fact.' },
  { name: 'dimension on a model no fact joins', slot: 'm-dim-join', make: (f) => editJson(f, MODEL, (m) => m.dimensions.push({ name: 'memo', label: 'Memo', kind: 'category', table: 'staging.stg_bank_flows', column: 'memo' })), expect: 'semantic/model.json: dimension "memo": no fact joins staging.stg_bank_flows' },
  { name: 'two measures with one name', slot: 'm-measure-twice', make: (f) => editJson(f, MODEL, (m) => m.measures.push({ ...byName(m.measures, 'cost') })), expect: 'semantic/model.json: the measure "cost" is defined more than once.' },
  { name: 'two dimensions with one name', slot: 'm-dim-twice', make: (f) => editJson(f, MODEL, (m) => m.dimensions.push({ ...byName(m.dimensions, 'region') })), expect: 'semantic/model.json: the dimension "region" is defined more than once.' },
  { name: 'two facts with one name', slot: 'm-fact-twice', make: (f) => editJson(f, MODEL, (m) => m.facts.push({ ...byName(m.facts, 'stock') })), expect: 'semantic/model.json: the fact "stock" is defined more than once.' },
  { name: 'a measure and a dimension with one name', slot: 'm-both', make: (f) => editJson(f, MODEL, (m) => m.dimensions.push({ name: 'net_flow', label: 'x', kind: 'category', table: 'cashflow', column: 'account' })), expect: 'semantic/model.json: "net_flow" is both a measure and a dimension.' },
  { name: 'measures built from each other', slot: 'm-cycle', make: (f) => editJson(f, MODEL, (m) => (byName(m.measures, 'irr').terminal = 'irr')), expect: 'semantic/model.json: these measures are built from each other in a circle: irr -> irr.' },
  { name: 'unknown format', slot: 'm-format', make: (f) => editJson(f, MODEL, (m) => (byName(m.measures, 'customers').format = 'money')), expect: 'semantic/model.json: measure "customers": "format" is "money".' },
  { name: 'a list order that is not a direction', slot: 'm-sort', make: (f) => editJson(f, MODEL, (m) => (byName(m.measures, 'stock_on_hand').sort = 'lowest')), expect: 'semantic/model.json: measure "stock_on_hand": "sort" is "lowest". It must be one of: asc, desc.' },
  { name: 'measure name that is not a name', slot: 'm-name', make: (f) => editJson(f, MODEL, (m) => m.measures.push({ name: 'net flow', label: 'x', format: 'currency', description: 'x', type: 'sum', fact: 'cashflow', expr: 'f.amount' })), expect: 'semantic/model.json: measure "net flow": "name" is "net flow".' },

  // knowledge
  { name: 'two people with one id', slot: 'people', make: (f) => editJson(f, 'knowledge/people.json', (p) => p.push({ ...p[0] })), expect: 'knowledge/people.json: the id "owner" is used more than once.' },
  { name: 'glossary term naming a measure that does not exist', slot: 'glossary-measure', make: (f) => editJson(f, 'knowledge/glossary.json', (g) => (g[0].measure = 'sales')), expect: 'knowledge/glossary.json: "revenue": "measure" names "sales", which is not a measure in semantic/model.json.' },
  { name: 'glossary term from a document that does not exist', slot: 'glossary-source', make: (f) => editJson(f, 'knowledge/glossary.json', (g) => (g[1].source = 'interviews/cfo')), expect: 'knowledge/glossary.json: "stock-on-hand": "source" names "interviews/cfo", and there is no knowledge/interviews/cfo.md.' },
  { name: 'two glossary terms with one id', slot: 'glossary-twice', make: (f) => editJson(f, 'knowledge/glossary.json', (g) => g.push({ id: 'revenue', term: 'Turnover', definition: 'x' })), expect: 'knowledge/glossary.json: the id "revenue" is used more than once.' },
  { name: 'question naming a measure that does not exist', slot: 'q-measure', make: (f) => editJson(f, 'knowledge/questions.json', (q) => q[0].measures.push('profit')), expect: 'knowledge/questions.json: "q-revenue": "measures" names "profit", which is not a measure in semantic/model.json.' },
  { name: 'question naming a dimension that does not exist', slot: 'q-dimension', make: (f) => editJson(f, 'knowledge/questions.json', (q) => (q[0].dimensions = ['channel'])), expect: 'knowledge/questions.json: "q-revenue": "dimensions" names "channel", which is not a dimension in semantic/model.json.' },
  { name: 'question asked by nobody known', slot: 'q-person', make: (f) => editJson(f, 'knowledge/questions.json', (q) => (q[1].askedBy = 'cfo')), expect: 'knowledge/questions.json: "q-supplier": "askedBy" names "cfo", who is not in knowledge/people.json.' },
  { name: 'question with a priority of 4', slot: 'q-priority', make: (f) => editJson(f, 'knowledge/questions.json', (q) => (q[1].priority = 4)), expect: 'knowledge/questions.json: "q-supplier": "priority" is 4. It must be 1, 2 or 3.' },
  { name: 'document with no title', slot: 'doc-title', make: (f) => void (f['knowledge/stock-notes.md'] = 'Just some text.\n'), expect: 'knowledge/stock-notes.md: no title.' },
  { name: 'front matter that never closes', slot: 'doc-front', make: (f) => void (f['knowledge/sources.md'] = '---\nby: me\n\n# Sources\n'), expect: 'knowledge/sources.md: the front matter opens with --- and never closes.' },

  // automation and evals
  { name: 'alert on a measure that does not exist', slot: 'alert-measure', make: (f) => editJson(f, 'automation/alerts.json', (a) => (a[0].measure = 'sales')), expect: 'automation/alerts.json: "revenue-drop": "measure" names "sales", which is not a measure in semantic/model.json.' },
  { name: 'alert split by a dimension that does not exist', slot: 'alert-by', make: (f) => editJson(f, 'automation/alerts.json', (a) => a[0].by.push('channel')), expect: 'automation/alerts.json: "revenue-drop": "by" names "channel", which is not a dimension in semantic/model.json.' },
  { name: 'alert for nobody known', slot: 'alert-person', make: (f) => editJson(f, 'automation/alerts.json', (a) => (a[2].notify = 'cfo')), expect: 'automation/alerts.json: "late-files": "notify" names "cfo", who is not in knowledge/people.json.' },
  { name: 'two alerts with one id', slot: 'alert-twice', make: (f) => editJson(f, 'automation/alerts.json', (a) => a.push({ ...a[1] })), expect: 'automation/alerts.json: the id "low-stock" is used more than once.' },
  { name: 'digest of a measure that does not exist', slot: 'digest-measure', make: (f) => editJson(f, 'automation/digest.json', (d) => d[0].measures.push('profit')), expect: 'automation/digest.json: "weekly": "measures" names "profit", which is not a measure in semantic/model.json.' },
  { name: 'digest to nobody known', slot: 'digest-person', make: (f) => editJson(f, 'automation/digest.json', (d) => (d[0].to = 'board')), expect: 'automation/digest.json: "weekly": "to" names "board", who is not in knowledge/people.json.' },
  { name: 'digest by a dimension that does not exist', slot: 'digest-by', make: (f) => editJson(f, 'automation/digest.json', (d) => (d[0].by = ['channel'])), expect: 'automation/digest.json: "weekly": "by" names "channel", which is not a dimension in semantic/model.json.' },
  { name: 'eval whose query names a measure that does not exist', slot: 'eval', make: (f) => editJson(f, 'agent/eval.json', (e) => (e[0].query.measures = ['sales'])), expect: 'agent/eval.json: "e1": "query.measures" names "sales", which is not a measure in semantic/model.json.' },
];

for (const mistake of MISTAKES) {
  test(`problem reported: ${mistake.name}`, () => {
    const files = full();
    mistake.make(files);
    const problems = problemsOf(files);
    assert.ok(
      problems.some((p) => p.includes(mistake.expect)),
      `expected a problem holding:\n  ${mistake.expect}\ngot:\n  ${problems.join('\n  ')}`,
    );
  });
}

test('one mistake gives one problem, not a list of knock-on ones', () => {
  // Mistakes that change one name in one place. Anything that removes a model or a file may fairly set off more.
  const single = ['unknown column type', 'key column that is not a column', 'measure on a fact that does not exist', 'question naming a measure that does not exist', 'alert for nobody known', 'unknown format'];
  for (const name of single) {
    const mistake = MISTAKES.find((m) => m.name === name);
    assert.ok(mistake);
    const files = full();
    mistake.make(files);
    assert.equal(problemsOf(files).length, 1, name);
  }
});

test('a semantic model that cannot be read does not make every name in the project a problem', () => {
  const files = full();
  files[MODEL] = '{';
  assert.deepEqual(problemsOf(files).map((p) => p.split(':')[0]), ['semantic/model.json']);
});

test('the error message lists every problem', () => {
  const files = full();
  for (const name of ['unknown column type', 'a cycle', 'question asked by nobody known']) MISTAKES.find((m) => m.name === name)?.make(files);
  assert.throws(
    () => loadProject(files),
    (error: unknown) => {
      assert.ok(error instanceof ProjectError);
      assert.match(error.message, /^The project has \d+ problems:\n {2}- /);
      assert.equal(error.message.split('\n').length, error.problems.length + 1);
      return true;
    },
  );
});

test('headline: any mix of mistakes is reported in full, and each problem names a file of the project', () => {
  const random = rng(20260331);
  const pool = MISTAKES.filter((m) => m.alone !== true);
  for (let round = 0; round < 300; round++) {
    // Pick a random handful that can be made together.
    const wanted = 1 + Math.floor(random() * 8);
    const chosen: Mistake[] = [];
    const slots = new Set<string>();
    for (let tries = 0; tries < 40 && chosen.length < wanted; tries++) {
      const mistake = pool[Math.floor(random() * pool.length)];
      if (slots.has(mistake.slot)) continue;
      slots.add(mistake.slot);
      chosen.push(mistake);
    }
    const files = full();
    for (const mistake of chosen) mistake.make(files);
    const problems = problemsOf(files);
    const label = `round ${round}: ${chosen.map((m) => m.name).join(' + ')}`;

    for (const mistake of chosen) {
      assert.ok(problems.some((p) => p.includes(mistake.expect)), `${label}\nmissing: ${mistake.expect}\ngot:\n  ${problems.join('\n  ')}`);
    }
    assert.ok(problems.length >= chosen.length, label);
    assert.equal(new Set(problems).size, problems.length, `${label}: a problem is listed twice`);
    for (const problem of problems) {
      const file = problem.slice(0, problem.indexOf(': '));
      assert.ok(files[file] !== undefined, `${label}: "${problem}" does not start with a file`);
    }
  }
  // And with no mistakes at all, it loads.
  assert.equal(problemsOf(full()).length, 0);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { lineageOf } from '../../platform/lineage.ts';
import { loadProject } from '../../platform/project.ts';
import type { Lineage, Project } from '../../platform/types.ts';
import { fixtureFiles } from './fixture.ts';

const project: Project = loadProject(fixtureFiles());

function ids(lineage: Lineage, kind: string): string[] {
  return lineage.nodes
    .filter((n) => n.kind === kind)
    .map((n) => n.id)
    .sort();
}

/** Every node that leads to this one, following the edges backwards. */
function upstream(lineage: Lineage, id: string): Set<string> {
  const found = new Set<string>();
  const walk = (at: string): void => {
    for (const edge of lineage.edges) {
      if (edge.to !== at || found.has(edge.from)) continue;
      found.add(edge.from);
      walk(edge.from);
    }
  };
  walk(id);
  return found;
}

test('revenue goes back through its fact and the dimensions it reads to three source tables', () => {
  const lineage = lineageOf(project, 'revenue');
  assert.deepEqual(ids(lineage, 'measure'), ['measure:revenue']);
  assert.deepEqual(ids(lineage, 'model'), [
    'model:core.dim_customer',
    'model:core.dim_product',
    'model:core.fact_order_line',
    'model:staging.stg_customers',
    'model:staging.stg_orders',
    'model:staging.stg_products',
  ]);
  assert.deepEqual(ids(lineage, 'raw'), ['raw:shop.customers', 'raw:shop.orders', 'raw:shop.products']);
  assert.deepEqual(ids(lineage, 'source'), ["source:shop system's customer export", "source:shop system's order lines", "source:shop system's product list"]);

  // Everything on the data side leads to the measure.
  const behind = upstream(lineage, 'measure:revenue');
  for (const node of lineage.nodes) {
    if (node.id !== 'measure:revenue') assert.ok(behind.has(node.id), `${node.id} does not lead to the measure`);
  }
  const has = (from: string, to: string): boolean => lineage.edges.some((e) => e.from === from && e.to === to);
  assert.ok(has("source:shop system's order lines", 'raw:shop.orders'));
  assert.ok(has('raw:shop.orders', 'model:staging.stg_orders'));
  assert.ok(has('model:staging.stg_orders', 'model:core.fact_order_line'));
  assert.ok(has('model:core.dim_customer', 'model:core.fact_order_line'));
  assert.ok(has('model:core.fact_order_line', 'measure:revenue'));
  // dim_customer reads the raw table as well as the staging model.
  assert.ok(has('raw:shop.customers', 'model:core.dim_customer'));
  assert.ok(has('raw:shop.customers', 'model:staging.stg_customers'));
});

test('a measure reaches every source table its models depend on, and no others', () => {
  // Worked out here from the models' headers, not by the code under test.
  const expected = (measure: string): string[] => {
    const facts = new Set<string>();
    const collect = (name: string): void => {
      const def = project.semantic.measures.find((m) => m.name === name);
      if (def === undefined) return;
      if ('fact' in def) facts.add(project.semantic.facts.find((f) => f.name === def.fact)?.table ?? '');
      if (def.type === 'ratio') [def.numerator, def.denominator].forEach(collect);
      if (def.type === 'derived') [...def.expr.matchAll(/\{([^}]*)\}/g)].forEach((m) => collect(m[1].trim()));
    };
    collect(measure);
    const raws = new Set<string>();
    const seen = new Set<string>();
    const walk = (model: string): void => {
      if (seen.has(model)) return;
      seen.add(model);
      for (const d of project.models.find((m) => m.name === model)?.depends ?? []) {
        const m = /^(?:raw|src)\.([a-z0-9_]+?)__([a-z0-9_]+)$/.exec(d);
        if (m) raws.add(`raw:${m[1]}.${m[2]}`);
        else walk(d);
      }
    };
    for (const fact of facts) walk(fact);
    return [...raws].sort();
  };
  for (const measure of project.semantic.measures) {
    const lineage = lineageOf(project, measure.name);
    assert.deepEqual(ids(lineage, 'raw'), expected(measure.name), measure.name);
    assert.ok(ids(lineage, 'raw').length > 0, measure.name);
    // One source system for each raw table, and each raw table has one.
    for (const raw of ids(lineage, 'raw')) {
      assert.equal(lineage.edges.filter((e) => e.to === raw && e.from.startsWith('source:')).length, 1, `${measure.name} ${raw}`);
    }
  }
  assert.deepEqual(ids(lineageOf(project, 'net_flow'), 'raw'), ['raw:bank.flows']);
  assert.deepEqual(ids(lineageOf(project, 'irr'), 'raw'), ['raw:bank.flows']);
  assert.deepEqual(ids(lineageOf(project, 'stock_on_hand'), 'raw'), ['raw:shop.products', 'raw:stock.levels']);
});

test('a measure carries every question that uses it and the people who asked', () => {
  for (const measure of project.semantic.measures) {
    const lineage = lineageOf(project, measure.name);
    const asked = project.knowledge.questions.filter((q) => q.measures.includes(measure.name));
    assert.deepEqual(ids(lineage, 'question'), asked.map((q) => `question:${q.id}`).sort(), measure.name);
    assert.deepEqual(ids(lineage, 'person'), [...new Set(asked.map((q) => `person:${q.askedBy}`))].sort(), measure.name);
    for (const question of asked) {
      assert.ok(lineage.edges.some((e) => e.from === `question:${question.id}` && e.to === `measure:${measure.name}`));
      assert.ok(lineage.edges.some((e) => e.from === `person:${question.askedBy}` && e.to === `question:${question.id}`));
    }
  }
  const revenue = lineageOf(project, 'revenue');
  assert.deepEqual(ids(revenue, 'question'), ['question:biggest-customers', 'question:regions', 'question:revenue-by-segment', 'question:revenue-trend']);
  assert.deepEqual(ids(revenue, 'person'), ['person:owner']);
  assert.equal(revenue.nodes.find((n) => n.id === 'person:owner')?.label, 'Mara Ellison');
  // An open question says why it is open.
  const stock = lineageOf(project, 'stock_on_hand');
  assert.match(stock.nodes.find((n) => n.id === 'question:run-out')?.detail ?? '', /^Open\. .*lead times/);
});

test('the glossary term and the note that settled it sit behind the measure', () => {
  const revenue = lineageOf(project, 'revenue');
  assert.deepEqual(ids(revenue, 'term'), ['term:revenue']);
  assert.deepEqual(ids(revenue, 'doc'), ['doc:decisions']);
  assert.ok(revenue.edges.some((e) => e.from === 'doc:decisions' && e.to === 'term:revenue'));
  assert.ok(revenue.edges.some((e) => e.from === 'term:revenue' && e.to === 'measure:revenue'));
  const term = revenue.nodes.find((n) => n.id === 'term:revenue');
  assert.equal(term?.label, 'Revenue');
  assert.match(term?.detail ?? '', /not returned.*Owner: Tobias Renn\.$/);

  // A term that names the measure counts even when the measure does not name the term back.
  assert.deepEqual(ids(lineageOf(project, 'orders'), 'term'), ['term:order']);
  // No term, no document.
  const cost = lineageOf(project, 'cost');
  assert.deepEqual(ids(cost, 'term'), []);
  assert.deepEqual(ids(cost, 'doc'), []);
});

test('a ratio shows the measures it is built from, with their models and terms but not their questions', () => {
  const lineage = lineageOf(project, 'margin_pct');
  assert.deepEqual(ids(lineage, 'measure'), ['measure:cost', 'measure:gross_margin', 'measure:margin_pct', 'measure:revenue']);
  const has = (from: string, to: string): boolean => lineage.edges.some((e) => e.from === from && e.to === to);
  assert.ok(has('measure:gross_margin', 'measure:margin_pct'));
  assert.ok(has('measure:revenue', 'measure:margin_pct'));
  assert.ok(has('measure:revenue', 'measure:gross_margin'));
  assert.ok(has('measure:cost', 'measure:gross_margin'));
  assert.ok(has('model:core.fact_order_line', 'measure:cost'));
  assert.deepEqual(ids(lineage, 'term'), ['term:gross-margin', 'term:revenue']);
  assert.deepEqual(ids(lineage, 'question'), ['question:margin-by-range', 'question:margin-trend']);
  assert.match(lineage.nodes[0].detail ?? '', /Built as gross_margin divided by revenue\.$/);
});

test('ids are unique, every edge joins two nodes, and the same call gives the same answer', () => {
  for (const measure of project.semantic.measures) {
    const lineage = lineageOf(project, measure.name);
    assert.equal(lineage.nodes[0].id, `measure:${measure.name}`);
    const nodeIds = lineage.nodes.map((n) => n.id);
    assert.equal(new Set(nodeIds).size, nodeIds.length, measure.name);
    for (const node of lineage.nodes) {
      assert.ok(node.id.startsWith(`${node.kind}:`), node.id);
      assert.ok(node.label.length > 0, node.id);
    }
    const edgeKeys = lineage.edges.map((e) => `${e.from} -> ${e.to}`);
    assert.equal(new Set(edgeKeys).size, edgeKeys.length, measure.name);
    for (const edge of lineage.edges) {
      assert.ok(nodeIds.includes(edge.from) && nodeIds.includes(edge.to), `${measure.name}: ${edge.from} -> ${edge.to}`);
    }
    assert.deepEqual(lineageOf(project, measure.name), lineage);
  }
});

test('a measure the model does not have is refused by name', () => {
  assert.throws(() => lineageOf(project, 'profit'), /There is no measure called "profit"\./);
});

test('a source table names its owner when the contract has one', () => {
  const owned: Project = {
    ...project,
    contracts: project.contracts.map((c) => (c.source === 'bank' ? { ...c, owner: 'finance' } : c)),
  };
  const source = lineageOf(owned, 'net_flow').nodes.find((n) => n.kind === 'source');
  assert.equal(source?.id, 'source:bank statement download');
  assert.equal(source?.detail, 'Arrives daily, owned by Tobias Renn.');
});

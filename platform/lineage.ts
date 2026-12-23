// The path behind a measure, in both directions: down through the models to the source files it is built
// from, and back through the glossary and the questions to the people who asked for it.
//
// Everything here is read from the project's files. Nothing asks the warehouse.

import { rawTable, srcView } from './ingest.ts';
import type { Lineage, LineageNode, MeasureDef, Project, SourceContract } from './types.ts';

/** The measures a measure is worked out from, one level down. An aggregate has none. */
function partsOf(measure: MeasureDef): string[] {
  switch (measure.type) {
    case 'ratio':
      return [measure.numerator, measure.denominator];
    case 'derived':
      return [...measure.expr.matchAll(/\{([^}]*)\}/g)].map((m) => m[1].trim());
    case 'xirr':
      return measure.terminal === undefined ? [] : [measure.terminal];
    default:
      return [];
  }
}

function howBuilt(measure: MeasureDef): string {
  switch (measure.type) {
    case 'ratio':
      return `${measure.numerator} divided by ${measure.denominator}`;
    case 'derived':
      return measure.expr.replace(/[{}]/g, '');
    case 'xirr':
      return `rate of return over ${measure.amount.replace(/\bf\./g, '')} by ${measure.date}`;
    default: {
      const over = measure.expr === '*' ? 'rows' : measure.expr.replace(/\bf\./g, '');
      const where = measure.where === undefined ? '' : ` where ${measure.where.replace(/\bf\./g, '')}`;
      return `${measure.type.replace('_', ' ')} of ${over}${where}`;
    }
  }
}

/**
 * The lineage of one measure.
 *
 * Node ids: measure:<name>, model:<schema.table>, raw:<source>.<table>, source:<system>, term:<id>,
 * doc:<id>, question:<id>, person:<id>. Edges run from what is read to what is built from it: source to raw
 * to models to measure, document to term to measure, person to question to measure.
 *
 * The measure's own questions are listed. For the measures it is built from, only their models and their
 * glossary terms are followed, so a ratio does not drag in every question about its parts.
 */
export function lineageOf(project: Project, measure: string): Lineage {
  const model = project.semantic;
  const top = model.measures.find((m) => m.name === measure);
  if (top === undefined) throw new Error(`There is no measure called "${measure}".`);

  const nodes: LineageNode[] = [];
  const edges: { from: string; to: string }[] = [];
  const seen = new Set<string>();
  const add = (node: LineageNode): boolean => {
    if (seen.has(node.id)) return false;
    seen.add(node.id);
    nodes.push(node);
    return true;
  };
  const link = (from: string, to: string): void => {
    if (!edges.some((e) => e.from === from && e.to === to)) edges.push({ from, to });
  };

  const people = new Map(project.knowledge.people.map((p) => [p.id, p]));
  const personName = (id: string | undefined): string | undefined => (id === undefined ? undefined : people.get(id)?.name);

  // A name in a model's "depends" that is a raw table or its src view leads to the same contract.
  const contracts = new Map<string, SourceContract>();
  for (const contract of project.contracts) {
    contracts.set(rawTable(contract), contract);
    contracts.set(srcView(contract), contract);
  }
  const models = new Map(project.models.map((m) => [m.name, m]));

  const addRaw = (contract: SourceContract): string => {
    const id = `raw:${contract.source}.${contract.table}`;
    if (add({ id, kind: 'raw', label: rawTable(contract), detail: contract.description })) {
      const sourceId = `source:${contract.system}`;
      const owner = personName(contract.owner);
      const detail = [`Arrives ${contract.cadence}`, owner === undefined ? undefined : `owned by ${owner}`].filter((x) => x !== undefined).join(', ');
      add({ id: sourceId, kind: 'source', label: contract.system, detail: `${detail}.` });
      link(sourceId, id);
    }
    return id;
  };

  const addModel = (name: string): string => {
    const id = `model:${name}`;
    const def = models.get(name);
    if (!add({ id, kind: 'model', label: name, detail: def?.description })) return id;
    for (const dependency of def?.depends ?? []) {
      const contract = contracts.get(dependency);
      if (contract !== undefined) link(addRaw(contract), id);
      else if (models.has(dependency)) link(addModel(dependency), id);
    }
    return id;
  };

  const addTerms = (def: MeasureDef, measureId: string): void => {
    for (const term of project.knowledge.glossary) {
      if (term.id !== def.glossary && term.measure !== def.name) continue;
      const termId = `term:${term.id}`;
      const owner = personName(term.owner);
      add({ id: termId, kind: 'term', label: term.term, detail: owner === undefined ? term.definition : `${term.definition} Owner: ${owner}.` });
      link(termId, measureId);
      if (term.source === undefined) continue;
      const doc = project.knowledge.docs.find((d) => d.id === term.source);
      add({ id: `doc:${term.source}`, kind: 'doc', label: doc?.title ?? term.source, detail: `knowledge/${term.source}.md` });
      link(`doc:${term.source}`, termId);
    }
  };

  const addMeasure = (def: MeasureDef, trail: string[]): string => {
    const id = `measure:${def.name}`;
    if (!add({ id, kind: 'measure', label: def.label, detail: `${def.description} Built as ${howBuilt(def)}.` })) return id;
    if ('fact' in def) {
      const fact = model.facts.find((f) => f.name === def.fact);
      if (fact !== undefined) link(addModel(fact.table), id);
    }
    for (const name of partsOf(def)) {
      const part = model.measures.find((m) => m.name === name);
      if (part === undefined || trail.includes(name)) continue;
      link(addMeasure(part, [...trail, def.name]), id);
    }
    addTerms(def, id);
    return id;
  };

  const topId = addMeasure(top, []);

  for (const question of project.knowledge.questions) {
    if (!question.measures.includes(top.name)) continue;
    const questionId = `question:${question.id}`;
    const note = question.status === 'open' ? `Open. ${question.note ?? 'The data cannot answer it yet.'}` : 'Answered.';
    add({ id: questionId, kind: 'question', label: question.question, detail: note });
    link(questionId, topId);
    const person = people.get(question.askedBy);
    if (person === undefined) continue;
    add({ id: `person:${person.id}`, kind: 'person', label: person.name, detail: person.role });
    link(`person:${person.id}`, questionId);
  }

  return { nodes, edges };
}

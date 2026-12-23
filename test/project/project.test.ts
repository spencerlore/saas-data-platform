// The project's files agree with each other, the first export loads whole, and every model builds and
// passes its checks, at both sizes.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { project, start } from './start.ts';
import type { Started } from './start.ts';

test('the project files load and validate', () => {
  const loaded = project();
  assert.equal(loaded.info.name, 'saas-data-platform');
  assert.equal(loaded.info.company.name, 'Tarnbeck');
  assert.deepEqual(loaded.info.calendar, { start: '2024-01-01', today: '2026-10-28', end: '2026-11-30' });
  assert.equal(loaded.contracts.length, 9);
  assert.equal(loaded.semantic.measures.length, 25);
  assert.deepEqual(loaded.knowledge.people.map((p) => p.id), ['ceo', 'finance', 'sales', 'product', 'cs']);
  // One interview note per person, and the brief says straight away that none of it is real.
  for (const person of loaded.knowledge.people) assert.ok(loaded.knowledge.docs.some((d) => d.id === `interviews/${person.id}`), person.id);
  const brief = loaded.knowledge.docs.find((d) => d.id === 'brief');
  assert.match(brief?.sections[0]?.text ?? '', /made up/);
});

test('every source has an owner, and personal data is marked', () => {
  const loaded = project();
  for (const contract of loaded.contracts) assert.ok(loaded.knowledge.people.some((p) => p.id === contract.owner), `${contract.source}.${contract.table}`);
  const marked = loaded.contracts.flatMap((c) => c.columns.filter((col) => col.pii === true).map((col) => `${c.source}.${c.table}.${col.name}`));
  assert.deepEqual(marked.sort(), ['billing.customers.billing_email', 'support.tickets.requester_email']);
});

test('every model says what it is in a sentence, and every glossary term that names a measure names a real one', () => {
  const loaded = project();
  for (const model of loaded.models) {
    assert.match(model.description, /^[A-Z].*\.$/, model.name);
    assert.ok(model.grain !== undefined && model.grain !== '', `${model.name} has no grain`);
  }
  const measures = new Set(loaded.semantic.measures.map((m) => m.name));
  for (const term of loaded.knowledge.glossary) if (term.measure !== undefined) assert.ok(measures.has(term.measure), term.id);
  for (const measure of loaded.semantic.measures) {
    if (measure.glossary !== undefined) assert.ok(loaded.knowledge.glossary.some((t) => t.id === measure.glossary), `${measure.name} points at a term that is not there`);
  }
});

for (const scale of ['small', 'full'] as const) {
  describe(`the first load at ${scale}`, () => {
    let s: Started;
    before(async () => {
      s = await start(scale);
    });
    after(async () => {
      await s.close();
    });

    test('all nine files load, with nothing skipped, quarantined or rejected', () => {
      assert.equal(s.report.loads.length, 9);
      for (const load of s.report.loads) {
        assert.equal(load.status, 'loaded', load.file);
        assert.equal(load.rowsRejected, 0, load.file);
        assert.equal(load.reason, '', load.file);
        assert.ok(load.rowsLoaded > 0, load.file);
      }
    });

    test('every model builds and holds rows', () => {
      const built = s.report.steps.filter((step) => step.kind === 'model');
      assert.equal(built.length, s.project.models.length);
      for (const step of built) {
        assert.equal(step.status, 'ok', `${step.step}: ${step.detail}`);
        assert.ok((step.rows ?? 0) > 0, `${step.step} is empty`);
      }
    });

    test('every model test passes', () => {
      assert.equal(s.report.tests.length, s.project.tests.length);
      const failed = s.report.tests.filter((t) => !t.passed).map((t) => `${t.name} on ${t.model}`);
      assert.deepEqual(failed, []);
    });

    test('the models read today from the data: it is the day of the first export', async () => {
      const rows = await s.rows('select as_of from core.as_of');
      assert.equal(rows[0].as_of, '2026-10-28');
    });
  });
}

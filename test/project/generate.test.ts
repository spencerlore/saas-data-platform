// The source: the same seed gives the same files, byte for byte, and it uses nothing a browser lacks.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { addDays, hashText } from '../../platform/text.ts';
import type { LandingFile, Scale } from '../../platform/types.ts';
import { ROOT, createSource, project } from './start.ts';

const info = project().info;

function everyFile(scale: Scale): LandingFile[] {
  const world = createSource({ seed: info.seed, scale, info });
  const files = [...world.initial()];
  for (let day = addDays(info.calendar.today, 1); day <= info.calendar.end; day = addDays(day, 1)) files.push(...world.filesFor(day));
  return files;
}

for (const scale of ['small', 'full'] as const) {
  test(`two runs at ${scale} give identical files, the first export and every day after`, () => {
    const first = everyFile(scale);
    const second = everyFile(scale);
    assert.equal(first.length, second.length);
    assert.deepEqual(first.map((f) => f.path), second.map((f) => f.path));
    for (let i = 0; i < first.length; i++) assert.equal(hashText(first[i].text), hashText(second[i].text), first[i].path);
  });
}

test('a day can be asked for on its own and in any order', () => {
  const world = createSource({ seed: info.seed, scale: 'small', info });
  const late = world.filesFor('2026-11-20').map((f) => hashText(f.text));
  world.filesFor('2026-10-29');
  world.initial();
  assert.deepEqual(world.filesFor('2026-11-20').map((f) => hashText(f.text)), late);
});

test('another seed gives another history', () => {
  const one = createSource({ seed: info.seed, scale: 'small', info }).initial();
  const other = createSource({ seed: info.seed + 1, scale: 'small', info }).initial();
  assert.notEqual(hashText(one[0].text), hashText(other[0].text));
});

test('the first export is one file per source table, and there are no files outside the calendar', () => {
  const world = createSource({ seed: info.seed, scale: 'small', info });
  const tables = world.initial().map((f) => `${f.source}.${f.table}`).sort();
  assert.deepEqual(tables, project().contracts.map((c) => `${c.source}.${c.table}`).sort());
  for (const file of world.initial()) {
    assert.equal(file.day, info.calendar.today);
    assert.match(file.path, /^landing\/[a-z]+\/[a-z_]+\/history-to-2026-10-28\.csv$/);
  }
  assert.throws(() => world.filesFor(info.calendar.today));
  assert.throws(() => world.filesFor(addDays(info.calendar.end, 1)));
});

test('every day brings the usage export and the support desk, and no file is ever empty', () => {
  for (const scale of ['small', 'full'] as const) {
    const world = createSource({ seed: info.seed, scale, info });
    for (let day = addDays(info.calendar.today, 1); day <= info.calendar.end; day = addDays(day, 1)) {
      const files = world.filesFor(day);
      const tables = files.map((f) => `${f.source}.${f.table}`);
      assert.ok(tables.includes('product.usage_daily'), `${scale} ${day}`);
      assert.ok(tables.includes('support.tickets'), `${scale} ${day}`);
      for (const file of files) assert.ok(file.text.split('\n').length > 2, `${file.path} has no rows`);
    }
    // The day the delivery faults need a CRM file, there is one.
    assert.ok(world.filesFor('2026-10-30').some((f) => f.table === 'opportunities'), scale);
    // The matching tab arrives once more, on the day finance settles the hard cases.
    assert.ok(world.filesFor('2026-11-05').some((f) => f.table === 'customer_map'), scale);
  }
});

test('the generator uses only the shared text helpers: no Node, no clock, no Math.random', () => {
  const code = readFileSync(join(ROOT, 'sources', 'generate.ts'), 'utf8');
  const imports = [...code.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(imports, ['../platform/text.ts', '../platform/types.ts']);
  assert.doesNotMatch(code, /Math\.random|Date\.now|new Date|performance\.|process\.|require\(/);
  // Nothing that could round differently from one machine to the next.
  assert.doesNotMatch(code, /Math\.(sin|cos|tan|exp|log|pow|sqrt)/);
});

test('no customer is named after anything real: every name is syllables and a trade, or marked as a test account', () => {
  const world = createSource({ seed: info.seed, scale: 'small', info });
  const customers = world.initial().find((f) => f.table === 'customers') as LandingFile;
  const names = customers.text.split('\n').slice(1).filter((line) => line !== '').map((line) => line.split(',')[1].replace(/^"|"$/g, ''));
  const syllable = '(?:zu|vo|ka|ri|mel|tho|bri|quo|nax|fen|dor|yil|sha|pru|gex|lom|tav|ush|wem|cid|hob|jur|opt|ezz)';
  const made = new RegExp(`^${syllable}{2,3} [A-Z][a-z]+( (Inc|Ltd|GmbH|BV|SAS|AB|Pty|SA|Plant 2|Site B|North Works))?$`, 'i');
  const test = /^(QA|Demo) [A-Za-z]+ \d+$|^[A-Z][a-z]+ Assembly$/;
  for (const name of names) assert.ok(made.test(name) || test.test(name), name);
  // And every address is on a reserved domain that can never belong to anybody.
  const emails = customers.text.split('\n').slice(1).filter((line) => line !== '').map((line) => line.split(',')[2]);
  for (const email of emails) assert.match(email, /@[a-z0-9-]+\.example$/, email);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BM25_B, BM25_K1, TITLE_WEIGHT, knowledgeIndex, stem, tokenize, words } from '../../platform/knowledge.ts';
import { rng } from '../../platform/text.ts';
import type { Knowledge, KnowledgeDoc } from '../../platform/types.ts';
import { fixtureKnowledge } from './planner-fixture.ts';

const doc = (id: string, title: string, sections: [string, string][]): KnowledgeDoc => ({
  id,
  kind: 'note',
  title,
  meta: {},
  body: sections.map(([h, t]) => `## ${h}\n${t}`).join('\n\n'),
  sections: sections.map(([heading, text]) => ({ heading, text })),
});

const empty: Knowledge = { people: [], docs: [], glossary: [], questions: [] };

// ------------------------------------------------------------------------------------------------ words

test('stem trims plural endings and nothing else', () => {
  const pairs: [string, string][] = [
    ['regions', 'region'],
    ['region', 'region'],
    ['categories', 'category'],
    ['category', 'category'],
    ['boxes', 'box'],
    ['branches', 'branch'],
    ['addresses', 'address'],
    ['sales', 'sale'],
    ['prices', 'price'],
    ['status', 'status'],
    ['statuses', 'status'],
    ['analysis', 'analysis'],
    ['business', 'business'],
    ['returned', 'returned'],
    ['returns', 'return'],
    ['movies', 'movy'],
    ['movie', 'movy'],
    ['gas', 'gas'],
    ['is', 'is'],
    ['this', 'this'],
    ['2025', '2025'],
  ];
  for (const [word, want] of pairs) assert.equal(stem(word), want, word);
});

test('stem gives a singular and its plural the same form', () => {
  for (const word of ['region', 'customer', 'category', 'box', 'status', 'order', 'supplier', 'delivery', 'batch', 'loss', 'tax']) {
    const plural = word.endsWith('y') ? word.slice(0, -1) + 'ies' : /(s|x|ch|sh)$/.test(word) ? word + 'es' : word + 's';
    assert.equal(stem(plural), stem(word), `${plural} and ${word}`);
  }
});

test('words lower-cases, drops punctuation and spells out %', () => {
  assert.deepEqual(words('Margin % (by Region), please!'), ['margin', 'percent', 'by', 'region', 'please']);
  assert.deepEqual(words("the customer's orders"), ['the', 'customer', 'orders']);
  assert.deepEqual(words('Caf\u00e9 d\u00e9cor'), ['cafe', 'decor']);
  assert.deepEqual(words('year-to-date, 2.5L'), ['year', 'to', 'date', '2', '5l']);
  assert.deepEqual(words(''), []);
  assert.deepEqual(words(' ... !? '), []);
});

test('tokenize is words with plural endings trimmed', () => {
  assert.deepEqual(tokenize('Returns by Categories'), ['return', 'by', 'category']);
});

// ------------------------------------------------------------------------------------------------ search, small cases

test('an empty index and an empty question find nothing', () => {
  assert.deepEqual(knowledgeIndex(empty).search('revenue'), []);
  const index = knowledgeIndex(fixtureKnowledge());
  assert.deepEqual(index.search(''), []);
  assert.deepEqual(index.search('   ?!'), []);
  assert.deepEqual(index.search('what is the'), [], 'only words that are dropped from a question');
  assert.deepEqual(index.search('zebra'), [], 'a word nobody wrote down');
  assert.deepEqual(index.search('revenue', 0), []);
  assert.deepEqual(index.search('revenue', -1), []);
});

test('a glossary term is found by its name, by an alias and by a word of its definition', () => {
  const index = knowledgeIndex(fixtureKnowledge());
  assert.equal(index.search('stock on hand')[0].ref, 'term:stock-on-hand');
  assert.equal(index.search('takings')[0].ref, 'term:revenue');
  assert.equal(index.search('supplier lead time')[0].ref, 'term:lead-time');
  assert.equal(index.search('What is gross margin?')[0].ref, 'term:gross-margin');
  assert.ok(index.search('electricians').some((hit) => hit.ref === 'term:trade-customer'));
});

test('a hit carries a ref, a title, a snippet and a score, best first', () => {
  const index = knowledgeIndex(fixtureKnowledge());
  const hits = index.search('returned lines revenue', 20);
  assert.ok(hits.length > 3);
  for (const hit of hits) {
    assert.match(hit.ref, /^(term:[a-z-]+|doc:[a-z/]+#\d+)$/);
    assert.ok(hit.title.length > 0);
    assert.ok(hit.snippet.length > 0);
    assert.ok(hit.score > 0);
  }
  for (let i = 1; i < hits.length; i++) assert.ok(hits[i - 1].score >= hits[i].score, 'best first');
  assert.equal(hits[0].ref, 'doc:decisions#1', 'the decision about returned lines');
  assert.equal(hits[0].title, 'Decisions: Returned lines are left out of revenue');
});

test('a section of a note is titled with the note and its heading', () => {
  const index = knowledgeIndex(fixtureKnowledge());
  const hits = index.search('weekends bank statement');
  assert.equal(hits[0].ref, 'doc:sources#5');
  assert.equal(hits[0].title, 'Source inventory: bank.flows');
  // The text before the first heading is a section under the note's own title.
  const intro = index.search('five tables three systems')[0];
  assert.equal(intro.ref, 'doc:sources#0');
  assert.equal(intro.title, 'Source inventory');
});

test('plural and singular find each other, and case does not matter', () => {
  const index = knowledgeIndex(fixtureKnowledge());
  const one = index.search('RETURN').map((h) => h.ref);
  const many = index.search('returns').map((h) => h.ref);
  assert.deepEqual(one, many);
  assert.ok(one.includes('term:returns'));
});

test('the limit is respected and defaults to five', () => {
  const index = knowledgeIndex(fixtureKnowledge());
  assert.equal(index.search('the customer orders revenue stock').length, 5);
  assert.equal(index.search('customer orders revenue stock', 2).length, 2);
  assert.ok(index.search('customer orders revenue stock', 100).length > 5);
});

test('the snippet is cut around the words that matched', () => {
  const filler = 'Nothing of note happens in this sentence at all. '.repeat(8);
  const index = knowledgeIndex({
    ...empty,
    docs: [doc('long', 'Long note', [['Body', `${filler}The warehouse counts pallets every Friday. ${filler}`]])],
  });
  const [hit] = index.search('pallets');
  assert.match(hit.snippet, /pallets/);
  assert.ok(hit.snippet.startsWith('... '), 'cut at the front');
  assert.ok(hit.snippet.endsWith(' ...'), 'cut at the back');
  assert.ok(hit.snippet.length <= 180 + 8);
});

test('a short text is its own snippet, with the Markdown marks taken off', () => {
  const index = knowledgeIndex({
    ...empty,
    docs: [doc('n', 'Note', [['List', '- **First** point about `pallets`\n- Second point, see [the sheet](http://example.test/x)']])],
  });
  assert.equal(index.search('pallets')[0].snippet, 'First point about pallets Second point, see the sheet');
});

test('a term matched only by its name still shows its definition', () => {
  const index = knowledgeIndex({
    ...empty,
    glossary: [{ id: 'nav', term: 'NAV', definition: 'What the holdings are worth today.' }],
  });
  const [hit] = index.search('nav');
  assert.deepEqual({ ref: hit.ref, title: hit.title, snippet: hit.snippet }, { ref: 'term:nav', title: 'NAV', snippet: 'What the holdings are worth today.' });
});

test('a word in a title counts for more than the same word in passing', () => {
  const index = knowledgeIndex({
    ...empty,
    glossary: [
      { id: 'a', term: 'Pallet', definition: 'A wooden base that goods are stacked on for moving.' },
      { id: 'b', term: 'Forklift', definition: 'A truck that lifts a pallet of goods and carries it about.' },
    ],
  });
  assert.deepEqual(index.search('pallet').map((h) => h.ref), ['term:a', 'term:b']);
});

test('equal scores come back in the order they were indexed', () => {
  const same = 'Pallets are counted on Friday.';
  const knowledge: Knowledge = {
    ...empty,
    glossary: [
      { id: 'z', term: 'Count', definition: same },
      { id: 'a', term: 'Count', definition: same },
    ],
    docs: [doc('n2', 'Note', [['Count', same]]), doc('n1', 'Note', [['Count', same], ['Count', same]])],
  };
  const hits = knowledgeIndex(knowledge).search('pallets friday', 10);
  assert.deepEqual(hits.map((h) => h.ref), ['term:z', 'term:a', 'doc:n2#0', 'doc:n1#0', 'doc:n1#1']);
  assert.equal(new Set(hits.map((h) => h.score)).size, 1, 'all the same score');
  // And the same again on a second index built from the same knowledge.
  assert.deepEqual(knowledgeIndex(knowledge).search('pallets friday', 10), hits);
});

test('a note with no sections is indexed whole', () => {
  const bare: KnowledgeDoc = { id: 'bare', kind: 'note', title: 'Bare note', meta: {}, body: 'Pallets everywhere.', sections: [] };
  const [hit] = knowledgeIndex({ ...empty, docs: [bare] }).search('pallet');
  assert.deepEqual({ ref: hit.ref, title: hit.title }, { ref: 'doc:bare#0', title: 'Bare note' });
});

test('every question people asked finds the interview it came from', () => {
  const knowledge = fixtureKnowledge();
  const index = knowledgeIndex(knowledge);
  for (const q of knowledge.questions) {
    const refs = index.search(q.question, 3).map((h) => h.ref);
    assert.ok(
      refs.some((ref) => ref.startsWith(`doc:${q.source}#`)),
      `"${q.question}" should find ${q.source}, found ${refs.join(', ')}`,
    );
  }
});

// ------------------------------------------------------------------------------------------------ search, against a slow BM25

/** BM25 worked out the long way, straight from the formula, over entries given as lists of words. */
function slowSearch(entries: { ref: string; title: string[]; body: string[] }[], query: string[], limit: number): { ref: string; score: number }[] {
  const weighted = entries.map((e) => [...e.title, ...e.title, ...e.title, ...e.body]);
  assert.equal(TITLE_WEIGHT, 3);
  const total = weighted.reduce((sum, list) => sum + list.length, 0);
  const average = total / weighted.length;
  const out: { ref: string; score: number; at: number }[] = [];
  entries.forEach((entry, at) => {
    let score = 0;
    for (const word of new Set(query)) {
      const tf = weighted[at].filter((w) => w === word).length;
      if (tf === 0) continue;
      const df = weighted.filter((list) => list.includes(word)).length;
      const idf = Math.log(1 + (weighted.length - df + 0.5) / (df + 0.5));
      score += (idf * tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * weighted[at].length) / average));
    }
    score = Math.round(score * 10000) / 10000;
    if (score > 0) out.push({ ref: entry.ref, score, at });
  });
  out.sort((a, b) => b.score - a.score || a.at - b.at);
  return out.slice(0, limit).map(({ ref, score }) => ({ ref, score }));
}

test('property: ranking and scores match BM25 worked out the long way, on random glossaries and notes', () => {
  // Words with no plural endings and no stop words, so splitting on spaces is all the tokenising there is.
  const lexicon = ['alpha', 'bravo', 'delta', 'echo', 'golf', 'hotel', 'india', 'kilo', 'lima', 'mango', 'nectar', 'omega', 'papa', 'quartz', 'romeo', 'tango'];
  const random = rng(20260331);
  const pick = () => lexicon[Math.floor(random() * random() * lexicon.length)];
  const some = (min: number, max: number) => Array.from({ length: min + Math.floor(random() * (max - min + 1)) }, pick);
  let rounds = 0;
  let nonEmpty = 0;

  for (let round = 0; round < 300; round++) {
    const slow: { ref: string; title: string[]; body: string[] }[] = [];
    const knowledge: Knowledge = { ...empty, glossary: [], docs: [] };
    const terms = Math.floor(random() * 6);
    for (let t = 0; t < terms; t++) {
      const name = some(1, 2);
      const aliases = Array.from({ length: Math.floor(random() * 3) }, () => some(1, 2));
      const definition = some(3, 25);
      knowledge.glossary.push({ id: `t${t}`, term: name.join(' '), aliases: aliases.map((a) => a.join(' ')), definition: definition.join(' ') });
      slow.push({ ref: `term:t${t}`, title: [...name, ...aliases.flat()], body: definition });
    }
    const docs = Math.floor(random() * 4);
    for (let d = 0; d < docs; d++) {
      const sections: [string, string][] = [];
      const count = 1 + Math.floor(random() * 4);
      for (let s = 0; s < count; s++) {
        const heading = some(1, 3);
        const body = some(0, 60);
        sections.push([heading.join(' '), body.join(' ')]);
        slow.push({ ref: `doc:d${d}#${s}`, title: heading, body });
      }
      knowledge.docs.push(doc(`d${d}`, 'zulu', sections));
    }

    const index = knowledgeIndex(knowledge);
    for (let q = 0; q < 6; q++) {
      const query = some(1, 4);
      const limit = 1 + Math.floor(random() * 8);
      const got = index.search(query.join(' '), limit).map(({ ref, score }) => ({ ref, score }));
      const want = slow.length === 0 ? [] : slowSearch(slow, query, limit);
      assert.deepEqual(got, want, `round ${round}, query "${query.join(' ')}", limit ${limit}`);
      rounds++;
      if (want.length > 0) nonEmpty++;
    }
  }
  assert.equal(rounds, 1800);
  assert.ok(nonEmpty > 1200, `most searches should find something, ${nonEmpty} did`);
});

test('property: a snippet is short, whole-worded, and holds a wanted word whenever the text has one', () => {
  const lexicon = ['alpha', 'bravo', 'delta', 'echo', 'golf', 'hotel', 'india', 'kilo', 'lima', 'mango', 'nectar', 'omega'];
  const random = rng(99);
  for (let round = 0; round < 400; round++) {
    const length = 1 + Math.floor(random() * 120);
    const body = Array.from({ length }, () => lexicon[Math.floor(random() * lexicon.length)]);
    const wanted = lexicon[Math.floor(random() * lexicon.length)];
    const index = knowledgeIndex({ ...empty, docs: [doc('d', 'zulu', [['yankee', body.join(' ')]])] });
    const hits = index.search(wanted);
    if (!body.includes(wanted)) {
      assert.deepEqual(hits, []);
      continue;
    }
    const text = hits[0].snippet;
    const core = text.replace(/^\.\.\. /, '').replace(/ \.\.\.$/, '');
    assert.ok(core.length <= 180, `too long: ${core.length}`);
    assert.ok(core.split(' ').includes(wanted), `"${wanted}" is not in "${text}"`);
    for (const word of core.split(' ')) assert.ok(lexicon.includes(word), `a cut word: "${word}"`);
    assert.ok(body.join(' ').includes(core), 'a stretch of the text itself');
  }
});

// ------------------------------------------------------------------------------------------------ the test project's own knowledge

test("the test project's knowledge loads with the rest of the project, and reads the same both ways", async () => {
  const { loadProject } = await import('../../platform/project.ts');
  const { fixtureFiles } = await import('./fixture.ts');
  const project = loadProject(fixtureFiles());
  assert.deepStrictEqual(project.knowledge, fixtureKnowledge());
});

test("the test project's knowledge hangs together", () => {
  const knowledge = fixtureKnowledge();
  const people = new Set(knowledge.people.map((p) => p.id));
  const docs = new Set(knowledge.docs.map((d) => d.id));
  assert.deepEqual([...people].sort(), ['finance', 'owner', 'warehouse']);
  assert.deepEqual([...docs].sort(), ['brief', 'decisions', 'interviews/finance', 'interviews/owner', 'interviews/warehouse', 'sources']);
  assert.match(knowledge.docs.find((d) => d.id === 'brief')?.sections[0].text ?? '', /made up/);

  // Each interview is with one of the three people, and every question was asked in the interview it names.
  for (const d of knowledge.docs.filter((x) => x.kind === 'interview')) assert.ok(people.has(d.meta.person), d.id);
  for (const q of knowledge.questions) {
    assert.ok(people.has(q.askedBy), q.id);
    const from = knowledge.docs.find((d) => d.id === q.source);
    assert.ok(from, `${q.id} names ${q.source}`);
    assert.equal(from.meta.person, q.askedBy, q.id);
    assert.ok(from.body.includes(q.question), `"${q.question}" is not in ${q.source} word for word`);
    if (q.status === 'open') assert.ok((q.note ?? '').length > 20, `${q.id} is open and should say what is missing`);
  }
  assert.equal(knowledge.questions.filter((q) => q.status === 'open').length, 2);
  assert.equal(knowledge.questions.filter((q) => q.status === 'answered').length, 12);
  for (const person of people) assert.ok(knowledge.questions.some((q) => q.askedBy === person), person);

  for (const term of knowledge.glossary) {
    if (term.owner !== undefined) assert.ok(people.has(term.owner), term.id);
    if (term.source !== undefined) assert.ok(docs.has(term.source), term.id);
  }
  assert.ok(knowledge.glossary.filter((t) => t.measure !== undefined).length >= 6);
  assert.ok(knowledge.glossary.some((t) => t.measure === undefined), 'a term with no measure behind it');
  assert.ok(knowledge.glossary.some((t) => (t.aliases ?? []).length > 0));

  // The source inventory has a section for each of the five source tables.
  const sources = knowledge.docs.find((d) => d.id === 'sources');
  assert.deepEqual(sources?.sections.map((s) => s.heading).slice(1), ['shop.customers', 'shop.orders', 'shop.products', 'stock.levels', 'bank.flows']);
});

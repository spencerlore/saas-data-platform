// Search over what was written down in the knowledge phase: the glossary and every section of every note.
//
// It is a plain BM25 index. Words are lower-cased, punctuation is dropped and plural endings are trimmed, so
// "returns" finds "return" and "Categories" finds "category". There is no model of meaning here: a search
// for a word that nobody wrote down finds nothing.

import type { Knowledge, KnowledgeHit } from './types.ts';

// ------------------------------------------------------------------------------------------------ words

/** Plurals the endings rule below would get wrong. */
const IRREGULAR: Record<string, string> = {
  statuses: 'status',
  bonuses: 'bonus',
  buses: 'bus',
  analyses: 'analysis',
};

/**
 * Trims a plural ending from a lower-case word: regions -> region, categories -> category, boxes -> box.
 * It only ever shortens, and a word of three letters or fewer is left alone. It is not a full stemmer:
 * "returned" stays "returned".
 */
export function stem(word: string): string {
  if (word.length <= 3) return word;
  const known = IRREGULAR[word];
  if (known !== undefined) return known;
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  // "movie" and "movies" must meet, so the singular is trimmed the same way.
  if (word.length > 4 && word.endsWith('ie')) return word.slice(0, -2) + 'y';
  if (/(sses|shes|ches|xes)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('ss') || word.endsWith('us') || word.endsWith('is')) return word;
  if (word.endsWith('s')) return word.slice(0, -1);
  return word;
}

/** Lower-case words of a text, in order, with punctuation dropped. "Margin %" gives margin, percent. */
export function words(text: string): string[] {
  const plain = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .toLowerCase()
    .replace(/%/g, ' percent ')
    .replace(/'s\b/g, '')
    .replace(/'/g, '');
  return plain.match(/[a-z0-9]+/g) ?? [];
}

/** The words of a text as the index sees them: lower case, no punctuation, plural endings trimmed. */
export function tokenize(text: string): string[] {
  return words(text).map(stem);
}

/** Words too common to help a search. They are dropped from the query only, never from the index. */
const QUERY_STOP = new Set(
  (
    'a an and are as at be by can did do does for from has have how i in is it its me my of on or our ' +
    'please show tell that the their there this to was we were what when where which who why will with you'
  ).split(' '),
);

// ------------------------------------------------------------------------------------------------ the index

/** Words in a title count this many times. A glossary term's own name should beat a passing mention. */
export const TITLE_WEIGHT = 3;
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

interface Entry {
  ref: string;
  title: string;
  /** The text a snippet is cut from. */
  body: string;
  /** Weighted count of each word. */
  counts: Map<string, number>;
  /** Weighted number of words. */
  length: number;
}

function addEntry(entries: Entry[], ref: string, title: string, titleText: string, body: string): void {
  const counts = new Map<string, number>();
  let length = 0;
  for (const word of tokenize(titleText)) {
    counts.set(word, (counts.get(word) ?? 0) + TITLE_WEIGHT);
    length += TITLE_WEIGHT;
  }
  for (const word of tokenize(body)) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
    length += 1;
  }
  entries.push({ ref, title, body, counts, length });
}

/**
 * Builds the index. One entry per glossary term (its name and aliases are the title, its definition the
 * body) and one per section of each Markdown note (the heading is the title).
 *
 * search returns the best entries first. Entries with the same score come back in the order they were
 * indexed: glossary terms in file order, then notes in the order given, sections top to bottom.
 */
export function knowledgeIndex(knowledge: Knowledge): { search(text: string, limit?: number): KnowledgeHit[] } {
  const entries: Entry[] = [];

  for (const term of knowledge.glossary) {
    const names = [term.term, ...(term.aliases ?? [])].join(' . ');
    addEntry(entries, `term:${term.id}`, term.term, names, term.definition);
  }
  for (const doc of knowledge.docs) {
    const sections = doc.sections.length > 0 ? doc.sections : [{ heading: '', text: doc.body }];
    sections.forEach((section, index) => {
      const heading = section.heading.trim();
      const title = heading === '' || heading === doc.title ? doc.title : `${doc.title}: ${heading}`;
      addEntry(entries, `doc:${doc.id}#${index}`, title, heading === '' ? doc.title : heading, plainText(section.text));
    });
  }

  const documentCount = new Map<string, number>();
  let totalLength = 0;
  for (const entry of entries) {
    totalLength += entry.length;
    for (const word of entry.counts.keys()) documentCount.set(word, (documentCount.get(word) ?? 0) + 1);
  }
  const averageLength = entries.length > 0 ? totalLength / entries.length : 0;

  function search(text: string, limit = 5): KnowledgeHit[] {
    if (!(limit > 0)) return [];
    const query = [...new Set(tokenize(text))].filter((word) => !QUERY_STOP.has(word));
    if (query.length === 0 || entries.length === 0) return [];

    const scored: { index: number; score: number }[] = [];
    entries.forEach((entry, index) => {
      let score = 0;
      for (const word of query) {
        const count = entry.counts.get(word);
        if (count === undefined) continue;
        const n = documentCount.get(word) ?? 0;
        const idf = Math.log(1 + (entries.length - n + 0.5) / (n + 0.5));
        const norm = averageLength > 0 ? entry.length / averageLength : 1;
        score += (idf * count * (BM25_K1 + 1)) / (count + BM25_K1 * (1 - BM25_B + BM25_B * norm));
      }
      // Rounded so that two scores which differ only in the last bits count as a tie.
      score = Math.round(score * 10000) / 10000;
      if (score > 0) scored.push({ index, score });
    });

    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    const wanted = new Set(query);
    return scored.slice(0, Math.floor(limit)).map(({ index, score }) => {
      const entry = entries[index];
      return { ref: entry.ref, title: entry.title, snippet: snippet(entry.body, wanted), score };
    });
  }

  return { search };
}

// ------------------------------------------------------------------------------------------------ snippets

const SNIPPET_LENGTH = 180;
const SNIPPET_LEAD = 50;

/** Markdown with the marks taken off, on one line. */
function plainText(markdown: string): string {
  return markdown
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|>|\d+\.)\s+/gm, '')
    .replace(/[*_`]+/g, '')
    .replace(/\s*\|\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Cuts the stretch of the text that holds the most of the wanted words, at word boundaries, with "..." where
 * something was left off. With no wanted word in the text it is the opening of the text.
 */
function snippet(body: string, wanted: Set<string>): string {
  const text = body.replace(/\s+/g, ' ').trim();
  if (text.length <= SNIPPET_LENGTH) return text;

  // Where each wanted word sits.
  const found: { at: number; word: string }[] = [];
  const pattern = /[A-Za-z0-9]+/g;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    const word = stem(m[0].toLowerCase());
    if (wanted.has(word)) found.push({ at: m.index, word });
  }

  let start = 0;
  if (found.length > 0) {
    let best = -1;
    for (const hit of found) {
      const from = wordStart(text, Math.max(0, hit.at - SNIPPET_LEAD));
      const inside = new Set(found.filter((f) => f.at >= from && f.at < from + SNIPPET_LENGTH).map((f) => f.word));
      if (inside.size > best) {
        best = inside.size;
        start = from;
      }
    }
  }

  let end = Math.min(text.length, start + SNIPPET_LENGTH);
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end);
    if (space > start) end = space;
  } else {
    // The end of the text fits, so pull the start back to use the room.
    start = wordStart(text, Math.max(0, text.length - SNIPPET_LENGTH));
  }
  return (start > 0 ? '... ' : '') + text.slice(start, end).trim() + (end < text.length ? ' ...' : '');
}

/** The start of the first whole word at or after a position. */
function wordStart(text: string, at: number): number {
  if (at <= 0) return 0;
  if (text[at - 1] === ' ') return at;
  const space = text.indexOf(' ', at);
  return space === -1 ? at : space + 1;
}

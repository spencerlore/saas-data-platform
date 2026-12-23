// The planner behind the question box: it turns a typed question into an Intent.
//
// It is a keyword matcher, not a language model. It knows four word lists and nothing else:
//   - the semantic model's measures and dimensions, by name, label and synonym
//   - the glossary's terms and aliases
//   - the values each dimension really holds in the data (the profile)
//   - a fixed grammar for time ("last quarter", "since January"), ranking ("top 5"), and a few question
//     shapes ("why did", "what does ... mean", "where does ... come from")
// It also knows the questions written down in the interviews. One of those, typed as it was asked, is about
// what was recorded with it in knowledge/questions.json (its measures, its split, its grain), however loosely
// it was worded. Whatever else its words say (a period, a value to keep, which end comes first) is still read.
// A question is read left to right, the longest phrase winning at each place. Matching is by whole word or
// whole phrase. A word that is in none of the lists is never guessed at: it is reported in Intent.unmatched,
// and when nothing that could be answered is left the intent is 'decline'.
//
// What it does beyond exact matching, and no further:
//   - plural endings are trimmed (regions = region)
//   - a word one edit away from a word in the project's own lists is read as that word, when the word it is
//     read as has five letters or more and is the only one that close
//   - a value of two or more words may be named by its leading words when only one value starts that way
//   - words that are only part of a measure's name ("order value", "cash") are never taken as the measure:
//     the intent is 'clarify', and offers the measures they could be
//   - a word that names two dimensions ("sector" for a company's and for a deal's) means the one every
//     measure in the question can be split by; only when more than one can is the intent 'clarify'
//
// A follow-up builds on the intent before it (context.previous) when the new question names no measure, or
// opens with "and", "also", "what about" or "same for". What it says replaces the same part of the earlier
// question, and the rest is kept.
//
// What it cannot read: sums and differences of measures, thresholds ("over 1,000"), shares and growth
// rates, questions about what did not happen ("customers who have not ordered"), and any word the lists do
// not hold. Such words come back in Intent.unmatched. An intent with words in unmatched answers only part of
// what was asked, and whatever shows the answer has to say so.

import type {
  BusinessQuestion,
  DimensionDef,
  Grain,
  Intent,
  MeasureDef,
  Planner,
  PlannerContext,
  QueryFilter,
} from './types.ts';
import { addDays, addPeriods, diffDays, endOf, isDay, startOf } from './text.ts';
import { stem } from './knowledge.ts';
import { reachable } from './semantic.ts';

// ------------------------------------------------------------------------------------------------ word lists

const set = (text: string): Set<string> => new Set(text.split(/\s+/).filter((w) => w !== ''));

/** Words that carry no meaning here. They are skipped and never reported as unmatched. */
const STOP = set(`
  a an the i me my mine we us our ours you your yours it its they them their theirs he she his her
  this that these those there here
  is are was were be been being am do does did doing done has have had having can could would will shall should might must may
  what which who whom whose when where how
  show shows showing shown tell give gimme get got getting see seeing seen saw view display list find look looking want wanted
  need needed like know let lets pull bring brought fetch check provide report summarise summarize summary
  please pls thanks thank hi hello hey ok okay cheers kindly
  much many total totals overall altogether sum number numbers count figure figures amount amounts value values level levels
  of for in on at to from with about into onto over under during within throughout as if so then now just only but
  data dataset info information details breakdown split broken break grouped group chart graph table tables plot dashboard
  stats statistics kpi kpis metric metrics
  company business firm made make makes making generate generated earn earned take took taken go going went
  sell sells sold selling buy buys bought buying
  currently current right latest moment far date time period performing first all any some both either same instead
  end ending start beginning close line lines :
  s t re ve ll d m quick quickly roughly approximately around exactly actually really still yet again
`);

/** Little words a phrase cannot start or end on when only part of a name was typed. */
const FUNCTION_WORDS = set('a an the of on in to for per by at and or');

/** Stop words that do not end a list: "by region and the segment", "excluding the Online segment". */
const SOFT = set('a an the our my your their its all of is are was were be any some both either performing selling those these that this');

const UNITS: Record<string, { unit: Grain; plural: boolean }> = {};
for (const [unit, names] of [
  ['day', 'day'],
  ['week', 'week wk'],
  ['month', 'month mth'],
  ['quarter', 'quarter qtr'],
  ['year', 'year yr'],
] as [Grain, string][]) {
  for (const name of names.split(' ')) {
    UNITS[name] = { unit, plural: false };
    UNITS[name + 's'] = { unit, plural: true };
  }
}

const MONTHS: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5, june: 6, jun: 6,
  july: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11,
  december: 12, dec: 12,
};
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
];

const NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, twenty: 20, thirty: 30, fifty: 50, hundred: 100,
};

const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4 };

const GRAIN_WORDS: Record<string, Grain> = {
  daily: 'day', weekly: 'week', monthly: 'month', quarterly: 'quarter', yearly: 'year', annually: 'year', annual: 'year',
  mom: 'month', qoq: 'quarter', yoy: 'year',
};

type Key = 'by' | 'not' | 'and' | 'vs' | 'why' | 'move' | 'define' | 'explain' | 'lineage' | 'also' | 'trend' | 'clear';

const KEYS: Record<Key, Set<string>> = {
  by: set('by per across each every'),
  not: set('excluding exclude excludes excluded except without not non outside ignoring ignore omitting omit'),
  and: set('and or plus nor ,'),
  vs: set('vs versus v against compare compared comparing comparison than'),
  why: set('why drove drive drives driving driver drivers caused cause causes causing behind reason reasons happened'),
  move: set(`
    drop dropped dropping fall fell fallen falling decline declined declining decrease decreased decreasing down dip dipped
    slump slumped rise rose risen rising increase increased increasing grow grew grown growing growth up jump jumped
    spike spiked improve improved improving worse worsen worsened better higher lower change changed changing changes
    move moved movement shift shifted
  `),
  define: set('define definition defined mean means meaning meant describe'),
  explain: set('explain explains explained explanation'),
  lineage: set(`
    calculated calculate calculates calculation computed compute derived derive lineage feed feeds feeding built
    source sources trace traced provenance origin
  `),
  also: set('also too further additionally'),
  clear: set('unfiltered'),
  trend: set('trend trends trending trended history historical historically timeline'),
};

/** Phrases of two or more words that are read as one thing. Longest first where they share a start. */
const PHRASES: { words: string[]; as: Key | 'stop' | Grain }[] = (
  [
    ['broken down', 'stop'], ['break down', 'stop'], ['broken out', 'stop'], ['split out', 'stop'], ['split up', 'stop'],
    ['most recent', 'stop'], ['at least', 'stop'], ['at most', 'stop'], ['so far', 'stop'], ['up to', 'stop'],
    ['what about', 'stop'], ['how about', 'stop'],
    ['other than', 'not'], ['apart from', 'not'], ['aside from', 'not'], ['leaving out', 'not'], ['not including', 'not'],
    ['compared to', 'vs'], ['compared with', 'vs'], ['relative to', 'vs'], ['in comparison to', 'vs'], ['in comparison with', 'vs'],
    ['as well as', 'and'], ['as well', 'also'],
    ['remove the filter', 'clear'], ['remove the filters', 'clear'], ['remove filters', 'clear'], ['clear the filter', 'clear'],
    ['clear the filters', 'clear'], ['clear filters', 'clear'], ['no filter', 'clear'], ['no filters', 'clear'],
    ['without the filter', 'clear'], ['without the filters', 'clear'], ['without filters', 'clear'], ['for everything', 'clear'],
    ['over time', 'trend'], ['time series', 'trend'],
    ['over the years', 'year'], ['over the months', 'month'], ['over the weeks', 'week'], ['over the quarters', 'quarter'],
    ['how come', 'why'], ['what changed', 'why'], ['what happened', 'why'], ['change in', 'why'], ['changes in', 'why'],
    ['come from', 'lineage'], ['comes from', 'lineage'], ['came from', 'lineage'], ['coming from', 'lineage'],
    ['worked out', 'lineage'], ['work out', 'lineage'], ['based on', 'lineage'], ['goes into', 'lineage'],
    ['go into', 'lineage'], ['going into', 'lineage'], ['made up of', 'lineage'], ['built from', 'lineage'],
    ['stand for', 'define'], ['stands for', 'define'], ['counts as', 'define'], ['count as', 'define'],
  ] as [string, Key | 'stop' | Grain][]
).map(([text, as]) => ({ words: text.split(' '), as }));
for (const unit of ['day', 'week', 'month', 'quarter', 'year'] as Grain[]) {
  for (const link of ['by', 'on', 'over', 'to']) PHRASES.push({ words: [unit, link, unit], as: unit });
}

const RANK_TOP = set('top highest biggest largest longest most greatest leading maximum max best strongest descending');
const RANK_BOTTOM = set('bottom lowest smallest shortest least fewest minimum min worst weakest poorest ascending');
/** "Best" and "worst" follow what is good news for the measure: the best region for returns has the fewest. */
const RANK_AWARE = set('best strongest worst weakest poorest');

const LAST_WORDS = set('last previous prior past trailing');
const TO_DATE: Record<string, Grain> = { ytd: 'year', qtd: 'quarter', mtd: 'month', wtd: 'week' };
const RANGE_JOIN = set('to through thru until till');
/** "may" is only a month after one of these, or before a year. */
const BEFORE_MAY = set('in since from during for of and to between until till through thru last this before after vs versus against month');

const AUXILIARIES = set('did does has have had is are was were');

/** Long control words with few lookalikes, which a typo is mended towards. Shorter ones are left alone. */
const MENDABLE_KEYWORDS = set(`
  yesterday excluding between compared quarterly monthly calculated definition highest biggest largest smallest without
  january february september october november december
`);

/**
 * Ordinary words that sit one letter from something a project is likely to name. They are never mended.
 * The list cannot be complete: an ordinary word that is missing here and is one edit from a word in the
 * project's lists will be read as that word.
 */
const NEVER_MEND = set(`
  worth mouth youth older border stack stick shock detail details produce quality orange grade trace match marsh
  other others above after along among another because before below cause clause course season reason
  price prices store stores shop shops staff team teams people person plan plans budget budgets target targets
  goal goals forecast forecasts profit profits loss losses market markets brand brands supplier suppliers
  delivery deliveries invoice invoices payment payments discount discounts weather weekend weekends morning night
  email phone name names city country countries state states world thing things money bank banks share shares
  average median place places point points part parts large small little great good well work works home open
  never next none once quite rather such very while upon think every lease least worse worst trade trades
  north south east west month months order orders week weeks year years days rate rates cost costs sale sales
`);

// ------------------------------------------------------------------------------------------------ tokens

interface Token {
  /** As typed. */
  text: string;
  /** Lower case, after any typo was mended. */
  raw: string;
  stem: string;
  /** The lower-case word as typed, when a typo was mended. */
  typed?: string;
}

const IS_AFTER = set('what who where how that it there here when which');

function lex(input: string): Token[] {
  const text = input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019]/g, "'");
  const out: Token[] = [];
  const push = (shown: string, raw: string) => out.push({ text: shown, raw, stem: stem(raw) });
  const pattern = /(\d{4}-\d{2}-\d{2})|([A-Za-z0-9_]+(?:'[A-Za-z]+)*)|(%)|(&)|([,;:])|(\s[-\u2013\u2014]\s|[\u2013\u2014])/g;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    if (m[1] !== undefined) {
      push(m[1], m[1]);
    } else if (m[2] !== undefined) {
      const word = m[2].toLowerCase();
      const ordinal = /^(\d+)(st|nd|rd|th)$/.exec(word);
      if (ordinal) {
        push(m[2], ordinal[1]);
      } else if (!word.includes("'")) {
        push(m[2], word === 'percentage' ? 'percent' : word);
      } else if (word === "can't" || word === "won't" || word === "shan't") {
        push(m[2], word === "can't" ? 'can' : word === "won't" ? 'will' : 'shall');
        push('', 'not');
      } else if (word.endsWith("n't")) {
        push(m[2], word.slice(0, -3));
        push('', 'not');
      } else if (word.endsWith("'s")) {
        const base = word.slice(0, -2).replace(/'/g, '');
        push(m[2], base);
        if (IS_AFTER.has(base)) push('', 'is');
      } else if (/'(re|ve|ll|d|m)$/.test(word)) {
        push(m[2], word.slice(0, word.lastIndexOf("'")).replace(/'/g, ''));
      } else {
        push(m[2], word.replace(/'/g, ''));
      }
    } else if (m[3] !== undefined) {
      push('%', 'percent');
    } else if (m[4] !== undefined) {
      push('&', 'and');
    } else if (m[5] !== undefined) {
      // A comma carries a list on. A colon or a semicolon ends whatever came before it.
      if (m[5] === ',') push(',', ',');
      else push(m[5], ':');
    } else {
      push('-', 'to');
    }
  }
  return out;
}

/** The words of a name, label, synonym or value as the matcher compares them. */
function phraseTokens(text: string): Token[] {
  return lex(text).filter((t) => t.raw !== ',' && t.raw !== ':');
}

/** True when the two words differ by one edit: a letter added, dropped, changed, or two neighbours swapped. */
function oneEdit(a: string, b: string): boolean {
  if (a === b) return false;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i++;
  if (la === lb) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

// ------------------------------------------------------------------------------------------------ vocabulary

interface ValueRef {
  dimension: string;
  value: string;
}

interface Entry {
  stems: string[];
  /** The phrase in lower case, words joined by one space, plural endings kept. */
  exact: string;
  kind: 'measure' | 'dimension' | 'value' | 'term';
  /** Measure name, dimension name, glossary term id, or the value as the data has it. */
  name: string;
  dimension?: string;
}

interface Vocab {
  byFirst: Map<string, Entry[]>;
  measureEntries: Entry[];
  valueEntries: Entry[];
  measures: Map<string, MeasureDef>;
  dimensions: Map<string, DimensionDef>;
  /** The dimensions each measure can be split or filtered by, as the semantic layer works it out. */
  reach: Map<string, Set<string>>;
  /** Every word of the project's own lists, as typed and trimmed, mapped to the trimmed form. */
  mend: Map<string, string>;
  /** Words (trimmed) of measure and dimension phrases. */
  coreWords: Set<string>;
  /** Trimmed word -> measures with that word somewhere in a name. */
  partWords: Map<string, string[]>;
  /** Measures in the order to offer them: the ones people asked about first. */
  offer: string[];
  /** The answered questions from the interviews, by the words that carry them. */
  asked: Map<string, BusinessQuestion>;
}

/** The words of a question that carry it: stop words and punctuation out, plural endings trimmed, sorted. */
function carryingWords(tokens: Token[]): string {
  return tokens
    .filter((t) => !STOP.has(t.raw) && t.raw !== ',')
    .map((t) => t.stem)
    .sort()
    .join(' ');
}

/**
 * The word lists are built once and kept for as long as the model, the glossary, the questions and the
 * profile read the same. They are compared by content, not by identity, because a profile is taken again
 * after every load and may well be the same object with new values in it.
 */
const vocabCache = new Map<string, Vocab>();
const VOCAB_CACHE_SIZE = 8;

function vocabFor(context: PlannerContext): Vocab {
  const key = JSON.stringify([
    context.model.facts,
    context.model.dimensions,
    context.model.measures,
    context.knowledge.glossary,
    context.knowledge.questions,
    context.model.dimensions.map((d) => context.profile.dimensions[d.name]?.values ?? []),
  ]);
  const cached = vocabCache.get(key);
  if (cached) return cached;
  const vocab = buildVocab(context);
  if (vocabCache.size >= VOCAB_CACHE_SIZE) vocabCache.clear();
  vocabCache.set(key, vocab);
  return vocab;
}

/** A label, and the same label with a bracketed part taken out or standing alone: "Return on cash (IRR)". */
function labelForms(label: string): string[] {
  const forms = [label];
  const bracket = /^(.*?)\(([^)]*)\)(.*)$/.exec(label);
  if (bracket) {
    forms.push(`${bracket[1]} ${bracket[3]}`, bracket[2]);
  }
  return forms;
}

function buildVocab(context: PlannerContext): Vocab {
  const { model, knowledge, profile } = context;
  const entries: Entry[] = [];
  const seen = new Set<string>();
  const add = (kind: Entry['kind'], name: string, phrase: string, dimension?: string) => {
    const tokens = phraseTokens(phrase);
    if (tokens.length === 0) return;
    const stems = tokens.map((t) => t.stem);
    const id = `${kind}|${name}|${dimension ?? ''}|${stems.join(' ')}`;
    if (seen.has(id)) return;
    seen.add(id);
    entries.push({ stems, exact: tokens.map((t) => t.raw).join(' '), kind, name, dimension });
  };

  const measures = new Map(model.measures.map((m) => [m.name, m]));
  const dimensions = new Map(model.dimensions.map((d) => [d.name, d]));

  for (const m of model.measures) {
    add('measure', m.name, m.name);
    add('measure', m.name, m.name.replace(/_/g, ' '));
    for (const form of labelForms(m.label)) add('measure', m.name, form);
    for (const s of m.synonyms ?? []) add('measure', m.name, s);
  }
  for (const term of knowledge.glossary) {
    // A term speaks for a measure when it points at one, or when a measure points at it.
    const owner = term.measure !== undefined && measures.has(term.measure) ? term.measure : model.measures.find((m) => m.glossary === term.id)?.name;
    for (const phrase of [term.term, ...(term.aliases ?? [])]) {
      if (owner !== undefined) add('measure', owner, phrase);
      else add('term', term.id, phrase);
    }
  }
  for (const d of model.dimensions) {
    add('dimension', d.name, d.name);
    add('dimension', d.name, d.name.replace(/_/g, ' '));
    add('dimension', d.name, d.label);
    for (const s of d.synonyms ?? []) add('dimension', d.name, s);
  }
  for (const d of model.dimensions) {
    if (d.kind !== 'category') continue;
    for (const value of profile.dimensions[d.name]?.values ?? []) {
      const tokens = phraseTokens(value);
      // A value that is nothing but an everyday word ("Other", "All") cannot be told from the word itself.
      if (tokens.length === 1 && (STOP.has(tokens[0].raw) || isControlWord(tokens[0].raw))) continue;
      add('value', value, value, d.name);
    }
  }

  const byFirst = new Map<string, Entry[]>();
  for (const e of entries) {
    const list = byFirst.get(e.stems[0]);
    if (list) list.push(e);
    else byFirst.set(e.stems[0], [e]);
  }

  const mend = new Map<string, string>();
  const coreWords = new Set<string>();
  const partWords = new Map<string, string[]>();
  for (const e of entries) {
    const raws = e.exact.split(' ');
    e.stems.forEach((s, i) => {
      if (/\d/.test(s)) return;
      mend.set(s, s);
      mend.set(raws[i], s);
      if (e.kind === 'measure' || e.kind === 'dimension') coreWords.add(s);
      if (e.kind === 'measure' && !STOP.has(raws[i]) && !isControlWord(raws[i])) {
        const list = partWords.get(s);
        if (!list) partWords.set(s, [e.name]);
        else if (!list.includes(e.name)) list.push(e.name);
      }
    });
  }
  for (const word of MENDABLE_KEYWORDS) mend.set(word, word);
  for (const word of Object.keys(UNITS)) if (word.length >= 5) mend.set(word, stem(word));
  for (const word of Object.keys(MONTHS)) if (word.length >= 5) mend.set(word, word);

  const reach = new Map<string, Set<string>>();
  for (const m of model.measures) {
    try {
      reach.set(m.name, new Set(reachable(model, m.name)));
    } catch {
      // A measure the semantic layer cannot place reaches nothing. Loading the project reports why.
      reach.set(m.name, new Set());
    }
  }

  // Offer first the measures people asked about, most important first, then the rest in the model's order.
  const priority = new Map<string, number>();
  for (const q of knowledge.questions) {
    for (const name of q.measures) priority.set(name, Math.min(priority.get(name) ?? 9, q.priority));
  }
  const offer = model.measures
    .map((m, index) => ({ name: m.name, rank: priority.get(m.name) ?? 9, index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((m) => m.name);

  const asked = new Map<string, BusinessQuestion>();
  for (const q of knowledge.questions) {
    if (q.status !== 'answered' || q.measures.length === 0) continue;
    if (!q.measures.every((name) => measures.has(name)) || !(q.dimensions ?? []).every((name) => dimensions.has(name))) continue;
    const key = carryingWords(lex(q.question));
    if (key !== '' && !asked.has(key)) asked.set(key, q);
  }

  return {
    asked,
    byFirst,
    measureEntries: entries.filter((e) => e.kind === 'measure'),
    valueEntries: entries.filter((e) => e.kind === 'value'),
    measures,
    dimensions,
    reach,
    mend,
    coreWords,
    partWords,
    offer,
  };
}

function isControlWord(raw: string): boolean {
  if (raw in UNITS || raw in MONTHS || raw in NUMBERS || raw in GRAIN_WORDS || raw in TO_DATE) return true;
  if (RANK_TOP.has(raw) || RANK_BOTTOM.has(raw) || LAST_WORDS.has(raw)) return true;
  if (raw === 'today' || raw === 'yesterday' || raw === 'between' || raw === 'since' || raw === 'ago') return true;
  for (const key of Object.keys(KEYS) as Key[]) if (KEYS[key].has(raw)) return true;
  return false;
}

/** Can this dimension be used with this measure? */
function usable(vocab: Vocab, measure: string, dimension: string): boolean {
  return vocab.reach.get(measure)?.has(dimension) ?? false;
}

/** Mends typos in place. Only words that are in no list at all are looked at. */
function mendTypos(tokens: Token[], vocab: Vocab): void {
  for (const token of tokens) {
    const raw = token.raw;
    if (raw.length < 4 || /\d/.test(raw)) continue;
    if (STOP.has(raw) || isControlWord(raw) || NEVER_MEND.has(raw) || NEVER_MEND.has(token.stem)) continue;
    if (vocab.mend.has(raw) || vocab.mend.has(token.stem)) continue;
    // Trimmed form -> the word it was closest to, keeping that word's own ending.
    const targets = new Map<string, string>();
    for (const [word, trimmed] of vocab.mend) {
      if (word.length < 5) continue;
      if (oneEdit(raw, word)) targets.set(trimmed, word);
      else if (token.stem !== raw && oneEdit(token.stem, word) && !targets.has(trimmed)) targets.set(trimmed, word);
    }
    if (targets.size !== 1) continue;
    const [to] = targets.values();
    token.typed = raw;
    token.raw = to;
    token.stem = stem(to);
  }
}

// ------------------------------------------------------------------------------------------------ time

/** A stretch of days a phrase named, and how it was named, so the stretch before it can be worked out. */
interface Period {
  from?: string;
  to?: string;
  /** The unit the phrase counted in, when it had one. */
  unit?: Grain;
  count?: number;
  /**
   * this: so far. last: the whole one before. named: "2025", "Q3 2025". window: "last 6 months".
   * prior: "the month before", which has no dates of its own and means the stretch before the other period.
   */
  form: 'this' | 'last' | 'named' | 'window' | 'range' | 'all' | 'prior';
  /** For "since January": the period the range starts from. */
  since?: Period;
}

interface Point {
  len: number;
  period: Period;
  /** The same thing in another year, when the phrase did not give a year. */
  atYear?: (year: number) => Period | null;
}

const yearOf = (day: string): number => Number(day.slice(0, 4));
const pad = (n: number, width: number): string => String(n).padStart(width, '0');
const ymd = (y: number, m: number, d: number): string => `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
const isYear = (word: string | undefined): word is string => word !== undefined && /^(19|20)\d\d$/.test(word);

function numberOf(word: string | undefined): number | undefined {
  if (word === undefined) return undefined;
  if (/^\d{1,4}$/.test(word)) return Number(word);
  return NUMBERS[word];
}

const dayPeriod = (day: string, form: Period['form'] = 'named'): Period => ({ from: day, to: day, unit: 'day', count: 1, form });
const yearPeriod = (y: number): Period => ({ from: ymd(y, 1, 1), to: ymd(y, 12, 31), unit: 'year', count: 1, form: 'named' });
function quarterPeriod(y: number, q: number): Period {
  const from = ymd(y, (q - 1) * 3 + 1, 1);
  return { from, to: endOf(from, 'quarter'), unit: 'quarter', count: 1, form: 'named' };
}
function halfPeriod(y: number, h: number): Period {
  return { from: ymd(y, h === 1 ? 1 : 7, 1), to: h === 1 ? ymd(y, 6, 30) : ymd(y, 12, 31), unit: 'month', count: 6, form: 'named' };
}
function monthPeriod(y: number, m: number): Period {
  const from = ymd(y, m, 1);
  return { from, to: endOf(from, 'month'), unit: 'month', count: 1, form: 'named' };
}
function thisPeriod(unit: Grain, today: string): Period {
  return { from: startOf(today, unit), to: today, unit, count: 1, form: 'this' };
}
function lastPeriod(unit: Grain, today: string): Period {
  const from = addPeriods(startOf(today, unit), unit, -1);
  return { from, to: endOf(from, unit), unit, count: 1, form: 'last' };
}
/** "Last 6 months": the current month so far and the five before it. The same rule for every unit. */
function windowPeriod(unit: Grain, count: number, today: string): Period {
  return { from: addPeriods(startOf(today, unit), unit, -(count - 1)), to: today, unit, count, form: 'window' };
}

/** With no year given, the latest one that has started: "March" said in February means last year's. */
function latest(make: (year: number) => Period | null, today: string): Period | null {
  const here = make(yearOf(today));
  if (here && here.from !== undefined && here.from <= today) return here;
  return make(yearOf(today) - 1);
}

function monthAt(w: string[], i: number): number | undefined {
  const word = w[i];
  if (word === undefined) return undefined;
  const month = MONTHS[word];
  if (month === undefined) return undefined;
  if (word === 'may') {
    const before = w[i - 1];
    const dayBefore = before !== undefined && /^\d{1,2}$/.test(before);
    if (!isYear(w[i + 1]) && !dayBefore && !(before !== undefined && BEFORE_MAY.has(before))) return undefined;
  }
  return month;
}

const dayNumber = (word: string | undefined): number | undefined =>
  word !== undefined && /^\d{1,2}$/.test(word) && Number(word) >= 1 && Number(word) <= 31 ? Number(word) : undefined;

/** One named or relative period starting at word i, the longest reading. */
function pointAt(w: string[], i: number, today: string): Point | null {
  const a = w[i];
  const b = w[i + 1];
  const c = w[i + 2];
  const d = w[i + 3];
  if (a === undefined) return null;
  const found: Point[] = [];
  const add = (len: number, period: Period | null, atYear?: Point['atYear']) => {
    if (period) found.push({ len, period, atYear });
  };
  const unitA = UNITS[a];
  const unitB = b !== undefined ? UNITS[b] : undefined;

  if (a === 'today') add(1, dayPeriod(today, 'this'));
  if (a === 'yesterday') add(1, dayPeriod(addDays(today, -1), 'last'));
  if (isDay(a)) add(1, dayPeriod(a));

  // this month, this year so far, so far this year, month to date
  if (a === 'so' && b === 'far' && c === 'this' && d !== undefined && UNITS[d] && !UNITS[d].plural) add(4, thisPeriod(UNITS[d].unit, today));
  if ((a === 'this' || a === 'current') && unitB && !unitB.plural) {
    const tail = (c === 'so' && d === 'far') || (c === 'to' && d === 'date') ? 2 : 0;
    add(2 + tail, thisPeriod(unitB.unit, today));
  }
  if (unitA && !unitA.plural && b === 'to' && c === 'date') add(3, thisPeriod(unitA.unit, today));
  if (TO_DATE[a]) add(1, thisPeriod(TO_DATE[a], today));

  // last month, last 6 months, last quarter of 2025
  if (LAST_WORDS.has(a)) {
    const n = numberOf(b);
    const unitC = c !== undefined ? UNITS[c] : undefined;
    if (n !== undefined && n >= 1 && unitC) add(3, windowPeriod(unitC.unit, n, today));
    if (unitB && !unitB.plural) {
      if (unitB.unit === 'quarter' && c === 'of' && isYear(d)) add(4, quarterPeriod(Number(d), 4));
      else add(2, lastPeriod(unitB.unit, today));
    }
  }

  // the month before, as the far side of a comparison
  if (unitA && !unitA.plural && b === 'before') add(2, { unit: unitA.unit, count: 1, form: 'prior' });

  // 3 months ago, a year ago
  const n = a === 'a' || a === 'an' ? 1 : numberOf(a);
  if (n !== undefined && n >= 1 && unitB && c === 'ago') {
    const from = addPeriods(startOf(today, unitB.unit), unitB.unit, -n);
    add(3, { from, to: endOf(from, unitB.unit), unit: unitB.unit, count: 1, form: 'named' });
  }

  // 2025, year 2025
  if (isYear(a)) add(1, yearPeriod(Number(a)));
  if ((a === 'year' || a === 'fy') && isYear(b)) add(2, yearPeriod(Number(b)));

  // q3, q3 2025, 2025 q3, third quarter of 2025, quarter 3 2025
  const quarter = (q: number, at: number) => {
    if (isYear(w[at])) add(at - i + 1, quarterPeriod(Number(w[at]), q));
    else if (w[at] === 'of' && isYear(w[at + 1])) add(at - i + 2, quarterPeriod(Number(w[at + 1]), q));
    else add(at - i, latest((y) => quarterPeriod(y, q), today), (y) => quarterPeriod(y, q));
  };
  const qa = /^q([1-4])$/.exec(a);
  if (qa) quarter(Number(qa[1]), i + 1);
  if (isYear(a) && b !== undefined && /^q[1-4]$/.test(b)) add(2, quarterPeriod(Number(a), Number(b[1])));
  const ordinal = ORDINALS[a] ?? (/^[1-4]$/.test(a) ? Number(a) : undefined);
  if (ordinal !== undefined && b === 'quarter') quarter(ordinal, i + 2);
  if (a === 'quarter' && b !== undefined && /^[1-4]$/.test(b)) quarter(Number(b), i + 2);

  // h1 2025, first half of 2025
  const half = (h: number, at: number) => {
    if (isYear(w[at])) add(at - i + 1, halfPeriod(Number(w[at]), h));
    else if (w[at] === 'of' && isYear(w[at + 1])) add(at - i + 2, halfPeriod(Number(w[at + 1]), h));
    else add(at - i, latest((y) => halfPeriod(y, h), today), (y) => halfPeriod(y, h));
  };
  if (a === 'h1' || a === 'h2') half(a === 'h1' ? 1 : 2, i + 1);
  if ((a === 'first' || a === 'second') && b === 'half') half(a === 'first' ? 1 : 2, i + 2);

  // march, march 2026, march of 2026, march 15, march 15 2026, the month of march
  const month = (m: number, at: number) => {
    const dayAfter = dayNumber(w[at]);
    if (isYear(w[at])) {
      add(at - i + 1, monthPeriod(Number(w[at]), m));
    } else if (w[at] === 'of' && isYear(w[at + 1])) {
      add(at - i + 2, monthPeriod(Number(w[at + 1]), m));
    } else if (dayAfter !== undefined) {
      const make = (y: number) => (isDay(ymd(y, m, dayAfter)) ? dayPeriod(ymd(y, m, dayAfter)) : null);
      if (isYear(w[at + 1])) add(at - i + 2, make(Number(w[at + 1])));
      else add(at - i + 1, latest(make, today), make);
    } else {
      add(at - i, latest((y) => monthPeriod(y, m), today), (y) => monthPeriod(y, m));
    }
  };
  const ma = monthAt(w, i);
  if (ma !== undefined) month(ma, i + 1);
  if (a === 'month' && b === 'of') {
    const mc = monthAt(w, i + 2);
    if (mc !== undefined) month(mc, i + 3);
  }
  // this march, last march
  if ((a === 'this' || a === 'last') && b !== undefined && MONTHS[b] !== undefined) {
    const m = MONTHS[b];
    if (a === 'this') {
      add(2, monthPeriod(yearOf(today), m));
    } else {
      const here = monthPeriod(yearOf(today), m);
      add(2, here.to !== undefined && here.to < startOf(today, 'month') ? here : monthPeriod(yearOf(today) - 1, m));
    }
  }
  // 15 march, 15 march 2026, 15 of march
  const dayFirst = dayNumber(a);
  if (dayFirst !== undefined) {
    const at = b === 'of' ? i + 2 : i + 1;
    const m = w[at] !== undefined ? MONTHS[w[at]] : undefined;
    if (m !== undefined) {
      const make = (y: number) => (isDay(ymd(y, m, dayFirst)) ? dayPeriod(ymd(y, m, dayFirst)) : null);
      if (isYear(w[at + 1])) add(at - i + 2, make(Number(w[at + 1])));
      else add(at - i + 1, latest(make, today), make);
    }
  }

  // for the month, in the quarter: the one we are in
  if ((a === 'for' || a === 'in' || a === 'during' || a === 'over' || a === 'within') && b === 'the' && c !== undefined) {
    const unitC = UNITS[c];
    if (unitC && !unitC.plural && d !== 'of' && d !== 'to' && d !== 'so' && d !== 'ago' && !isYear(d)) add(3, thisPeriod(unitC.unit, today));
  }

  let best: Point | null = null;
  for (const p of found) if (!best || p.len > best.len) best = p;
  return best;
}

/** Gives two ends of a range the same idea of which year is meant: "January to March 2025", "November to February". */
function joinPoints(a: Point, b: Point): Period | null {
  let first: Period | null = a.period;
  let second: Period | null = b.period;
  if (a.atYear && !b.atYear && second.from !== undefined) {
    first = a.atYear(yearOf(second.from));
    if (first && first.from !== undefined && first.from > second.from) first = a.atYear(yearOf(second.from) - 1);
  } else if (a.atYear && b.atYear && first.from !== undefined && second.from !== undefined && first.from > second.from) {
    first = a.atYear(yearOf(first.from) - 1);
  } else if (!a.atYear && b.atYear && first.from !== undefined) {
    second = b.atYear(yearOf(first.from));
    if (second && second.from !== undefined && second.from < first.from) second = b.atYear(yearOf(first.from) + 1);
  }
  if (!first || !second || first.from === undefined || second.from === undefined) return null;
  if (first.from > second.from) [first, second] = [second, first];
  return { from: first.from, to: second.to, form: 'range' };
}

/**
 * A time phrase starting at word i: a period, or a range built from periods ("between January and March",
 * "since Q3 2025", "until yesterday"). With `comparing`, "2025 to 2024" is left as two periods.
 */
function timeAt(w: string[], i: number, today: string, comparing: boolean): { len: number; period: Period; atYear?: Point['atYear'] } | null {
  const a = w[i];
  const b = w[i + 1];
  if (a === undefined) return null;

  if (a === 'all' && b === 'time') return { len: 2, period: { form: 'all' } };
  if (a === 'ever' || a === 'lifetime') return { len: 1, period: { form: 'all' } };
  if (a === 'to' && b === 'date') return { len: 2, period: { form: 'all' } };
  if (a === 'since' || a === 'from') {
    let at = i + 1;
    if (w[at] === 'the') at++;
    if (w[at] === 'start' || w[at] === 'beginning' || w[at] === 'inception') {
      // since the start of the year: this year so far. since the start: everything.
      if (w[at + 1] === 'of' && (w[at + 2] === 'the' || w[at + 2] === 'this') && UNITS[w[at + 3] ?? ''] && !UNITS[w[at + 3]].plural) {
        return { len: at + 4 - i, period: thisPeriod(UNITS[w[at + 3]].unit, today) };
      }
      return { len: at + 1 - i, period: { form: 'all' } };
    }
  }

  // Two periods and a joining word.
  const pair = (start: number, joins: Set<string>): { len: number; period: Period } | null => {
    const first = pointAt(w, start, today);
    if (!first) return null;
    const mid = start + first.len;
    if (w[mid] === undefined || !joins.has(w[mid])) return null;
    const second = pointAt(w, mid + 1, today);
    if (!second) return null;
    const period = joinPoints(first, second);
    return period ? { len: mid + 1 + second.len - i, period } : null;
  };
  const single = (start: number): Point | null => pointAt(w, start, today);

  if (a === 'between') {
    return pair(i + 1, set('and to'));
  }
  if (a === 'from') {
    const range = pair(i + 1, set('to through thru until till and'));
    if (range) return range;
  }
  if (a === 'since' || a === 'from' || a === 'starting') {
    const start = a === 'starting' && b === 'from' ? i + 2 : i + 1;
    const p = single(start);
    if (p && p.period.from !== undefined) {
      // Since a day that has not come yet: the period itself, so the range never runs backwards.
      const to = p.period.from > today ? (p.period.to ?? p.period.from) : today;
      return { len: start + p.len - i, period: { from: p.period.from, to, form: 'range', since: p.period } };
    }
    return null;
  }
  if (a === 'after') {
    const p = single(i + 1);
    if (p && p.period.to !== undefined) {
      const from = addDays(p.period.to, 1);
      return { len: 1 + p.len, period: { from, to: from <= today ? today : from, form: 'range' } };
    }
    return null;
  }
  if (a === 'before') {
    const p = single(i + 1);
    if (p && p.period.from !== undefined) return { len: 1 + p.len, period: { to: addDays(p.period.from, -1), form: 'range' } };
    return null;
  }
  if (a === 'until' || a === 'till' || a === 'through' || a === 'thru' || (a === 'up' && b === 'to')) {
    const start = a === 'up' ? i + 2 : i + 1;
    const p = single(start);
    if (p && p.period.to !== undefined) return { len: start + p.len - i, period: { to: p.period.to, form: 'range' } };
    return null;
  }

  if (!comparing) {
    const range = pair(i, RANGE_JOIN);
    if (range) return range;
  }
  const p = single(i);
  return p ? { len: p.len, period: p.period, atYear: p.atYear } : null;
}

/** timeAt, except that a phrase reaching past the calendar ("last 900 years") is no time phrase at all. */
function safeTimeAt(w: string[], i: number, today: string, comparing: boolean): ReturnType<typeof timeAt> {
  try {
    return timeAt(w, i, today, comparing);
  } catch {
    return null;
  }
}

const UNIT_RANK: Record<Grain, number> = { day: 0, week: 1, month: 2, quarter: 3, year: 4 };

/** Moves a period back by k units, keeping a whole period whole: February's last day goes to January's last day. */
function shiftBack(p: { from: string; to: string; unit: Grain }, unit: Grain, k: number): { from: string; to: string } {
  const from = addPeriods(p.from, unit, -k);
  const whole = endOf(p.to, p.unit) === p.to;
  const to = whole ? endOf(addPeriods(startOf(p.to, p.unit), unit, -k), p.unit) : addPeriods(p.to, unit, -k);
  return { from, to };
}

function monthsSpanned(from: string, to: string): number {
  return (yearOf(to) - yearOf(from)) * 12 + (Number(to.slice(5, 7)) - Number(from.slice(5, 7))) + 1;
}

/** How many whole units lie between two starts of that unit, or undefined when they do not line up. */
function unitsBetween(from: string, to: string, unit: Grain): number | undefined {
  let n: number;
  if (unit === 'day') n = diffDays(from, to);
  else if (unit === 'week') n = diffDays(from, to) / 7;
  else if (unit === 'month') n = monthsSpanned(from, to) - 1;
  else if (unit === 'quarter') n = (monthsSpanned(from, to) - 1) / 3;
  else n = yearOf(to) - yearOf(from);
  return Number.isInteger(n) ? n : undefined;
}

/** Works out the unit a bare range was counted in, for ranges that arrive without the phrase that made them. */
function unitOfRange(from: string, to: string): { unit: Grain; count: number } {
  const units: Grain[] = ['day', 'week', 'month', 'quarter', 'year'];
  for (const unit of units) if (startOf(from, unit) === from && endOf(from, unit) === to) return { unit, count: 1 };
  const monthStart = startOf(from, 'month') === from;
  if (monthStart && endOf(to, 'month') === to) return { unit: 'month', count: monthsSpanned(from, to) };
  for (const unit of units.slice(1)) if (startOf(from, unit) === from && startOf(to, unit) === from) return { unit, count: 1 };
  if (monthStart) return { unit: 'month', count: monthsSpanned(from, to) };
  return { unit: 'day', count: diffDays(from, to) + 1 };
}

/** The like-for-like stretch before a period: the month before a month, the same days of the quarter before. */
function periodBefore(p: { from: string; to: string; unit?: Grain; count?: number }): { from: string; to: string } {
  const { unit, count } = p.unit !== undefined && p.count !== undefined ? { unit: p.unit, count: p.count } : unitOfRange(p.from, p.to);
  return shiftBack({ from: p.from, to: p.to, unit }, unit, count);
}

/**
 * Reads a whole phrase as a time range relative to today: "last quarter", "since January", "Q3 2025".
 * Returns undefined when the phrase is not, all of it, a time phrase. "all time" gives an empty range.
 */
export function resolveTime(phrase: string, today: string): { from?: string; to?: string } | undefined {
  const w = lex(phrase)
    .map((t) => t.raw)
    .filter((raw) => raw !== ',' && raw !== ':');
  let i = 0;
  while (i < w.length && (w[i] === 'the' || w[i] === 'in' || w[i] === 'during' || w[i] === 'for' || w[i] === 'on')) {
    // "for the month" is a phrase of its own, so try before skipping.
    const whole = safeTimeAt(w, i, today, false);
    if (whole && i + whole.len === w.length) break;
    i++;
  }
  const found = safeTimeAt(w, i, today, false);
  if (!found || i + found.len !== w.length) return undefined;
  const out: { from?: string; to?: string } = {};
  if (found.period.from !== undefined) out.from = found.period.from;
  if (found.period.to !== undefined) out.to = found.period.to;
  return out;
}

// ------------------------------------------------------------------------------------------------ reading a question

interface VocabItem {
  t: 'vocab';
  at: number;
  len: number;
  raw: string;
  text: string;
  measures: string[];
  dims: string[];
  values: ValueRef[];
  terms: string[];
  /** The words as typed are exactly a measure's phrase, plural ending and all. */
  exactMeasure: boolean;
  exactDim: boolean;
  plural: boolean;
  /** Matched on part of a measure's name only, so it can be offered but not assumed. */
  loose: boolean;
  role?: 'measure' | 'dimension' | 'value' | 'term' | 'noun';
  /** The value this was read as. */
  picked?: ValueRef;
  /** Set by a dimension word next to it: "region North". */
  forced?: string;
}

type Item =
  | VocabItem
  | { t: 'time'; at: number; len: number; text: string; period: Period; atYear?: Point['atYear'] }
  | { t: 'unit'; at: number; len: number; text: string; unit: Grain; plural: boolean }
  | { t: 'grain'; at: number; len: number; text: string; grain: Grain }
  | ({ t: 'rank'; at: number; len: number; text: string } & Rank)
  | { t: 'key'; at: number; len: number; text: string; key: Key; used?: boolean }
  | { t: 'stop'; at: number; len: number; text: string; soft: boolean }
  | { t: 'unknown'; at: number; len: number; text: string };

/** The longest whole phrases that start at word i. */
function wholeAt(tokens: Token[], i: number, vocab: Vocab, keep: (entry: Entry) => boolean): { len: number; hits: Entry[] } {
  let len = 0;
  let hits: Entry[] = [];
  for (const entry of vocab.byFirst.get(tokens[i].stem) ?? []) {
    if (!keep(entry) || i + entry.stems.length > tokens.length) continue;
    if (!entry.stems.every((s, k) => tokens[i + k].stem === s)) continue;
    if (entry.stems.length > len) {
      len = entry.stems.length;
      hits = [entry];
    } else if (entry.stems.length === len) {
      hits.push(entry);
    }
  }
  return { len, hits };
}

/**
 * What the project's own lists make of the words at i. A glossary term that no measure stands behind is
 * normally read only where it hides nothing else, so "Trade customers" is still the Trade segment when
 * "Trade customer" is in the glossary. With `termsFirst` it competes like any other phrase.
 */
function vocabAt(tokens: Token[], i: number, vocab: Vocab, termsFirst: boolean): Omit<VocabItem, 't' | 'at' | 'raw' | 'text' | 'plural'> | null {
  const first = tokens[i];
  const stretch = (len: number) => tokens.slice(i, i + len).map((t) => t.raw).join(' ');
  const matches = (entry: Entry, offset: number): number => {
    let k = 0;
    while (offset + k < entry.stems.length && i + k < tokens.length && entry.stems[offset + k] === tokens[i + k].stem) k++;
    return k;
  };

  // Whole phrases.
  const notTerm = (e: Entry) => e.kind !== 'term';
  let { len, hits } = wholeAt(tokens, i, vocab, termsFirst ? () => true : notTerm);
  if (!termsFirst && len === 0) {
    const terms = wholeAt(tokens, i, vocab, (e) => e.kind === 'term');
    let hides = false;
    for (let j = i + 1; j < i + terms.len; j++) if (wholeAt(tokens, j, vocab, notTerm).len > 0) hides = true;
    if (terms.len > 0 && !hides) ({ len, hits } = terms);
  }

  // Part of a measure's name, two words or more: "order value" inside "average order value".
  let partLen = 0;
  let partNames: string[] = [];
  if (!FUNCTION_WORDS.has(first.raw)) {
    for (const entry of vocab.measureEntries) {
      if (entry.stems.length < 3) continue;
      for (let offset = 0; offset < entry.stems.length - 1; offset++) {
        const k = matches(entry, offset);
        if (k < 2 || k >= entry.stems.length || FUNCTION_WORDS.has(tokens[i + k - 1].raw)) continue;
        if (k > partLen) {
          partLen = k;
          partNames = [entry.name];
        } else if (k === partLen && !partNames.includes(entry.name)) {
          partNames.push(entry.name);
        }
      }
    }
  }

  // The leading words of a longer value, when only one value starts that way: "Harbour Lane" for "Harbour Lane Hardware".
  let leadLen = 0;
  let leads: ValueRef[] = [];
  if (!STOP.has(first.raw)) {
    for (const entry of vocab.valueEntries) {
      if (entry.stems.length < 2) continue;
      const k = matches(entry, 0);
      if (k < 1 || k >= entry.stems.length) continue;
      const ref = { dimension: entry.dimension ?? '', value: entry.name };
      if (k > leadLen) {
        leadLen = k;
        leads = [ref];
      } else if (k === leadLen && !leads.some((v) => v.dimension === ref.dimension && v.value === ref.value)) {
        leads.push(ref);
      }
    }
    // One leading word is not enough when the word has a job of its own: "daily", "top", or part of a measure's name.
    const lonely = leadLen === 1 && (isControlWord(first.raw) || vocab.coreWords.has(first.stem) || /^\d+$/.test(first.raw));
    if (leads.length !== 1 || lonely) leadLen = 0;
  }

  if (partLen > len && partLen >= leadLen) {
    return { len: partLen, measures: partNames, dims: [], values: [], terms: [], exactMeasure: false, exactDim: false, loose: true };
  }
  if (leadLen > len) {
    return { len: leadLen, measures: [], dims: [], values: leads, terms: [], exactMeasure: false, exactDim: false, loose: false };
  }
  if (len === 0) return null;

  const typed = stretch(len);
  const names = (kind: Entry['kind']) => [...new Set(hits.filter((e) => e.kind === kind).map((e) => e.name))];
  const values: ValueRef[] = [];
  for (const e of hits) {
    if (e.kind !== 'value' || values.some((v) => v.dimension === e.dimension)) continue;
    values.push({ dimension: e.dimension ?? '', value: e.name });
  }
  return {
    len,
    measures: names('measure'),
    dims: names('dimension'),
    values,
    terms: names('term'),
    exactMeasure: hits.some((e) => e.kind === 'measure' && e.exact === typed),
    exactDim: hits.some((e) => e.kind === 'dimension' && e.exact === typed),
    loose: false,
  };
}

interface Rank {
  order: 'top' | 'bottom';
  limit?: number;
  /** "Best" and "worst", which follow what is good news for the measure. */
  aware: boolean;
  /** "Highest first": an order for the whole list, never a request for the single top one. */
  list: boolean;
}

function rankAt(w: string[], i: number): ({ len: number } & Rank) | null {
  const a = w[i];
  const b = w[i + 1];
  const orderOf = (word: string | undefined): 'top' | 'bottom' | undefined =>
    word === undefined ? undefined : RANK_TOP.has(word) ? 'top' : RANK_BOTTOM.has(word) ? 'bottom' : undefined;
  const count = (word: string | undefined): number | undefined => {
    const n = numberOf(word);
    return n !== undefined && n >= 1 && !isYear(word) ? n : undefined;
  };
  const order = orderOf(a);
  if (order !== undefined) {
    if ((a === 'most' && b === 'recent') || ((a === 'least' || a === 'most') && w[i - 1] === 'at')) return null;
    const n = count(b);
    // "top 3 months" is a ranking; "best 2 years ago" is not worth guessing at.
    if (n !== undefined && w[i + 2] !== 'ago') return { len: 2, order, limit: n, aware: RANK_AWARE.has(a), list: false };
    if (b === 'first') return { len: 2, order, aware: RANK_AWARE.has(a), list: true };
    return { len: 1, order, aware: RANK_AWARE.has(a), list: a === 'descending' || a === 'ascending' };
  }
  const n = count(a);
  const after = orderOf(b);
  if (n !== undefined && after !== undefined && b !== undefined) return { len: 2, order: after, limit: n, aware: RANK_AWARE.has(b), list: false };
  return null;
}

function phraseAt(w: string[], i: number): { len: number; as: Key | 'stop' | Grain } | null {
  let best: { len: number; as: Key | 'stop' | Grain } | null = null;
  for (const phrase of PHRASES) {
    if (best && phrase.words.length <= best.len) continue;
    if (phrase.words.every((word, k) => w[i + k] === word)) best = { len: phrase.words.length, as: phrase.as };
  }
  return best;
}

function scan(tokens: Token[], vocab: Vocab, today: string, comparing: boolean, termsFirst: boolean): Item[] {
  const w = tokens.map((t) => t.raw);
  const items: Item[] = [];
  let i = 0;
  while (i < tokens.length) {
    const text = (len: number) =>
      tokens
        .slice(i, i + len)
        .map((t) => t.text)
        .filter((s) => s !== '')
        .join(' ');
    const v = vocabAt(tokens, i, vocab, termsFirst);
    const tm = safeTimeAt(w, i, today, comparing);
    const rk = rankAt(w, i);
    const ph = phraseAt(w, i);

    // The longest reading wins. On a tie: a measure, dimension or term, then time, then ranking, then a value.
    const firm = v && !v.loose && (v.measures.length > 0 || v.dims.length > 0 || v.terms.length > 0) ? v.len : 0;
    const other = v ? v.len : 0;
    const lens = [firm, tm?.len ?? 0, rk?.len ?? 0, ph?.len ?? 0, other];
    const top = Math.max(...lens);
    const pick = top === 0 ? -1 : lens.indexOf(top);

    if (pick === 0 || pick === 4) {
      const m = v as NonNullable<typeof v>;
      const last = tokens[i + m.len - 1];
      items.push({
        t: 'vocab', at: i, text: text(m.len), raw: w.slice(i, i + m.len).join(' '), plural: last.raw !== last.stem, ...m,
      });
      i += m.len;
    } else if (pick === 1 && tm) {
      items.push({ t: 'time', at: i, len: tm.len, text: text(tm.len), period: tm.period, atYear: tm.atYear });
      i += tm.len;
    } else if (pick === 2 && rk) {
      items.push({ t: 'rank', at: i, text: text(rk.len), ...rk });
      i += rk.len;
    } else if (pick === 3 && ph) {
      if (ph.as === 'stop') items.push({ t: 'stop', at: i, len: ph.len, text: text(ph.len), soft: false });
      else if (ph.as === 'day' || ph.as === 'week' || ph.as === 'month' || ph.as === 'quarter' || ph.as === 'year') {
        items.push({ t: 'grain', at: i, len: ph.len, text: text(ph.len), grain: ph.as });
      } else items.push({ t: 'key', at: i, len: ph.len, text: text(ph.len), key: ph.as });
      i += ph.len;
    } else {
      const raw = w[i];
      const key = (Object.keys(KEYS) as Key[]).find((k) => KEYS[k].has(raw));
      if (UNITS[raw]) items.push({ t: 'unit', at: i, len: 1, text: text(1), unit: UNITS[raw].unit, plural: UNITS[raw].plural });
      else if (GRAIN_WORDS[raw]) items.push({ t: 'grain', at: i, len: 1, text: text(1), grain: GRAIN_WORDS[raw] });
      else if (key) items.push({ t: 'key', at: i, len: 1, text: text(1), key });
      else if (STOP.has(raw)) items.push({ t: 'stop', at: i, len: 1, text: text(1), soft: SOFT.has(raw) });
      else items.push({ t: 'unknown', at: i, len: 1, text: text(1) });
      i += 1;
    }
  }
  return items;
}

interface Slot {
  names: string[];
  loose: boolean;
}

interface Single {
  dimension: string;
  op: 'in' | 'not in';
  value: string;
}

interface Reading {
  tokens: Token[];
  items: Item[];
  /** Measures in the order they were named. A slot with two names, or a loose one, is still to be settled. */
  slots: Slot[];
  /**
   * Dimensions in the order they were named. A word that names more than one dimension ("sector", where
   * companies and deals each have one) keeps them all in `options` until the measures are known.
   */
  dims: { name: string; grouped: boolean; plural: boolean; options?: string[]; item?: VocabItem }[];
  filters: Single[];
  /** Values that belong to more than one dimension, still to be settled. */
  valueTies: { options: ValueRef[]; op: 'in' | 'not in' }[];
  /** Dimensions said with "all": any filter on them is lifted. */
  cleared: string[];
  terms: string[];
  periods: { period: Period; index: number; text: string; atYear?: Point['atYear'] }[];
  /** Item indexes of comparing words. */
  versus: number[];
  grain?: Grain;
  /** The grain came from a single unit after a ranking word: "best month". */
  grainBare: boolean;
  trend: boolean;
  rank?: Rank;
  flags: {
    why: boolean; move: boolean; aux: boolean; define: boolean; explain: boolean; lineage: boolean; also: boolean;
    /** "Remove the filters": a follow-up that lifts every filter the last question had. */
    clear: boolean;
    compareVerb: boolean; sideBySide: boolean; bareWhatIs: boolean;
  };
  lead?: 'add' | 'swap';
  unmatched: { at: number; word: string }[];
  /** The interview question this is, word for word, when it is one. */
  asked?: BusinessQuestion;
}

function interpret(tokens: Token[], items: Item[], vocab: Vocab): Reading {
  const w = tokens.map((t) => t.raw);
  const r: Reading = {
    tokens, items, slots: [], dims: [], filters: [], valueTies: [], cleared: [], terms: [], periods: [], versus: [],
    grainBare: false, trend: false, unmatched: [],
    flags: {
      why: false, move: false, define: false, explain: false, lineage: false, also: false, clear: false,
      aux: w.some((x) => AUXILIARIES.has(x)),
      compareVerb: w.some((x) => x === 'compare' || x === 'comparing' || x === 'comparison'),
      sideBySide: false,
      bareWhatIs: false,
    },
  };

  // A word for the unmatched list, as it was typed: "percentage", not the "percent" it was read as.
  const said = (at: number): string => {
    const typed = tokens[at].text.toLowerCase();
    return /^[a-z0-9_]+$/.test(typed) ? typed : w[at];
  };
  // The nearest item that is not a soft stop word.
  const near = (index: number, step: 1 | -1): number => {
    let k = index + step;
    while (k >= 0 && k < items.length) {
      const it = items[k];
      if (!(it.t === 'stop' && it.soft)) return k;
      k += step;
    }
    return -1;
  };
  const measureOnly = (it: Item | undefined): boolean => it !== undefined && it.t === 'vocab' && it.measures.length > 0 && it.dims.length === 0;
  const table = (dimension: string) => vocab.dimensions.get(dimension)?.table;

  // After "by": 'open' until something follows, then 'dims' or 'values' by what the list is made of.
  let group: false | 'open' | 'dims' | 'values' = false;
  let negation: Extract<Item, { t: 'key' }> | undefined;
  let negationFresh = false;
  const moves: Extract<Item, { t: 'key' }>[] = [];

  for (let index = 0; index < items.length; index++) {
    const it = items[index];
    const before = items[near(index, -1)];
    const after = items[near(index, 1)];

    if (it.t === 'stop') {
      if (!it.soft) {
        group = false;
        if (!negationFresh) negation = undefined;
      }
      continue;
    }
    if (it.t === 'key') {
      if (it.key === 'and') continue;
      if (it.key === 'by') {
        group = 'open';
        negation = undefined;
        continue;
      }
      group = false;
      if (it.key === 'not') {
        negation = it;
        negationFresh = true;
        it.used = false;
        continue;
      }
      negation = undefined;
      if (it.key === 'vs') {
        // "Trade vs Retail" sets two values side by side. Anything else compares two periods.
        if (before?.t === 'vocab' && after?.t === 'vocab') r.flags.sideBySide = true;
        else r.versus.push(index);
      } else if (it.key === 'move') {
        r.flags.move = true;
        moves.push(it);
      } else if (it.key === 'trend') r.trend = true;
      else r.flags[it.key] = true;
      continue;
    }
    negationFresh = false;

    if (it.t === 'time') {
      // "The month before" only means something as the far side of a comparison.
      if (it.period.form === 'prior' && r.versus.length === 0) {
        for (let k = it.at; k < it.at + it.len; k++) if (!STOP.has(w[k])) r.unmatched.push({ at: k, word: said(k) });
      } else {
        r.periods.push({ period: it.period, index, text: it.text, atYear: it.atYear });
      }
      group = false;
      negation = undefined;
      continue;
    }
    if (it.t === 'grain') {
      r.grain = it.grain;
      continue;
    }
    if (it.t === 'unit') {
      const asked = w[it.at - 1] === 'which' || w[it.at - 1] === 'what';
      if (group) {
        r.grain = it.unit;
        if (group === 'open') group = 'dims';
      } else if (before?.t === 'rank' || asked) {
        r.grain = it.unit;
        r.grainBare = !it.plural;
      } else {
        r.unmatched.push({ at: it.at, word: said(it.at) });
      }
      continue;
    }
    if (it.t === 'rank') {
      r.rank = { order: it.order, limit: it.limit, aware: it.aware, list: it.list };
      group = false;
      negation = undefined;
      continue;
    }
    if (it.t === 'unknown') {
      r.unmatched.push({ at: it.at, word: said(it.at) });
      group = false;
      negation = undefined;
      continue;
    }

    // A word from the project's own lists. Decide what it is being used as.
    let role: VocabItem['role'];
    if (it.loose) role = 'measure';
    else if (it.forced !== undefined) role = 'value';
    else if (group && it.dims.length > 0) {
      // "top 5 products by customers": with a dimension already named and no other measure, this is the measure.
      const lone = it.measures.length > 0 && it.exactMeasure && !it.exactDim && r.dims.length > 0 && !items.some((o) => o !== it && measureOnly(o));
      role = lone ? 'measure' : 'dimension';
    } else if (negation && it.values.length > 0) role = 'value';
    else if (it.measures.length > 0 && it.dims.length > 0) {
      // "customers" is both a count and a thing to group by.
      const asked = w[it.at - 1] === 'which' || w[it.at - 1] === 'what';
      const counted =
        (w[it.at - 2] === 'how' && w[it.at - 1] === 'many') ||
        ((w[it.at - 2] === 'number' || w[it.at - 2] === 'count') && w[it.at - 1] === 'of') ||
        w[it.at + it.len] === 'count';
      const others = items.some((o) => o !== it && measureOnly(o));
      const joined =
        (before?.t === 'key' && before.key === 'and' && measureOnly(items[near(near(index, -1), -1)])) ||
        (after?.t === 'key' && after.key === 'and' && measureOnly(items[near(near(index, 1), 1)]));
      if (counted) role = 'measure';
      else if (before?.t === 'rank' || asked) role = 'dimension';
      else if (it.exactDim && !it.exactMeasure) role = 'dimension';
      else if (!others || joined) role = 'measure';
      else role = 'noun';
    } else if (it.measures.length > 0) role = 'measure';
    else if (it.dims.length > 0) role = 'dimension';
    else if (it.values.length > 0) role = 'value';
    else role = 'term';

    if (role === 'dimension') {
      const name = it.dims[0];
      if (!group) {
        // "the North region", "Trade customers": the word only says what kind of thing the value is.
        if (before?.t === 'vocab' && before.role === 'value' && before.picked) {
          const of = before.picked.dimension;
          if (it.dims.includes(of) || (it.plural && it.dims.some((d) => table(of) === table(d)))) role = 'noun';
        }
        // "region North", "status is returned". When the word names two dimensions and both hold the value,
        // the value is settled later, by what the measure can reach.
        if (role === 'dimension' && after?.t === 'vocab') {
          const holders = it.dims.filter((d) => after.values.some((v) => v.dimension === d));
          if (holders.length === 1) after.forced = holders[0];
          if (holders.length > 0) role = 'noun';
        }
      }
      if (role === 'dimension') {
        if (!r.dims.some((d) => d.name === name)) {
          const dim: Reading['dims'][number] = { name, grouped: group !== false, plural: it.plural, item: it };
          if (it.dims.length > 1) dim.options = [...it.dims];
          r.dims.push(dim);
        }
        if (group === 'open') group = 'dims';
        if (w[it.at - 1] === 'all' || w[it.at - 1] === 'every' || w[it.at - 1] === 'any') r.cleared.push(name);
        negation = undefined;
      }
    } else if (role === 'measure') {
      r.slots.push({ names: it.measures, loose: it.loose });
      group = false;
      negation = undefined;
    } else if (role === 'value') {
      let options = it.forced !== undefined ? it.values.filter((v) => v.dimension === it.forced) : it.values;
      if (options.length > 1 && after?.t === 'vocab') {
        // "the Online segment" names the dimension; "Online customers" names something on the same table.
        const named = options.filter((v) => after.dims.includes(v.dimension));
        const kin = options.filter((v) => after.dims.some((d) => table(d) === table(v.dimension)));
        if (named.length === 1) options = named;
        else if (named.length === 0 && kin.length === 1) options = kin;
      }
      const op = negation ? 'not in' : 'in';
      if (negation) negation.used = true;
      if (options.length === 1) {
        it.picked = options[0];
        r.filters.push({ dimension: options[0].dimension, op, value: options[0].value });
        // "split by Trade and Retail": values straight after "by" name the dimension to split by.
        if (group === 'open' || group === 'values') {
          group = 'values';
          if (!r.dims.some((d) => d.name === options[0].dimension)) r.dims.push({ name: options[0].dimension, grouped: true, plural: false });
        } else {
          group = false;
        }
      } else {
        r.valueTies.push({ options, op });
        group = false;
      }
    } else if (role === 'term') {
      r.terms.push(...it.terms);
      group = false;
      negation = undefined;
    }
    it.role = role;
  }

  for (const it of items) {
    if (it.t === 'key' && it.key === 'not' && it.used === false) r.unmatched.push({ at: it.at, word: said(it.at) });
  }
  // A movement word only means something in a why question. Elsewhere it was asked for and not understood.
  const drivers = r.flags.why || r.flags.explain || (r.flags.move && r.flags.aux) || r.versus.length > 0;
  if (!drivers) for (const it of moves) r.unmatched.push({ at: it.at, word: said(it.at) });
  r.unmatched.sort((a, b) => a.at - b.at);

  // "what is revenue", with nothing else in it, asks what the word means.
  const solid = items.filter((it) => it.t !== 'stop');
  if (solid.length === 1 && solid[0].t === 'vocab' && (solid[0].role === 'measure' || solid[0].role === 'term') && !solid[0].loose) {
    const lead = w.slice(0, solid[0].at).join(' ');
    r.flags.bareWhatIs = /^what (is|are)( an?)?$/.test(lead) && solid[0].at + solid[0].len === tokens.length;
  }

  // How a follow-up opens says whether a new measure joins the earlier ones or replaces them.
  let k = 0;
  while (w[k] === 'ok' || w[k] === 'okay' || w[k] === 'great' || w[k] === 'thanks' || w[k] === ',') k++;
  const about = (at: number) => (w[at] === 'what' || w[at] === 'how') && w[at + 1] === 'about';
  if (w[k] === 'and') r.lead = about(k + 1) ? 'swap' : 'add';
  else if (about(k) || w[k] === 'same') r.lead = 'swap';
  else if (w[k] === 'also' || w[k] === 'plus' || w[k] === 'add') r.lead = 'add';
  if (w.includes('instead')) r.lead = 'swap';
  return r;
}

// ------------------------------------------------------------------------------------------------ building the intent

const DEFAULT_GRAIN: Grain = 'month';

function groupFilters(singles: Single[]): QueryFilter[] {
  const out: QueryFilter[] = [];
  for (const s of singles) {
    const filter = out.find((f) => f.dimension === s.dimension && f.op === s.op);
    if (!filter) out.push({ dimension: s.dimension, op: s.op, values: [s.value] });
    else if (!filter.values.includes(s.value)) filter.values.push(s.value);
  }
  return out;
}

function usablePrevious(context: PlannerContext): Intent | undefined {
  const p = context.previous;
  if (!p || p.measures.length === 0) return undefined;
  return p.kind === 'result' || p.kind === 'drivers' || p.kind === 'definition' || p.kind === 'lineage' ? p : undefined;
}

/** The intent with these measures and filters settled, or undefined when there is no measure or term to answer with. */
function build(r: Reading, context: PlannerContext, vocab: Vocab, named: string[], singles: Single[]): Intent | undefined {
  const { today } = context;
  const unmatched = r.unmatched.map((u) => u.word);
  const previous = usablePrevious(context);
  const f = r.flags;
  const anythingElse =
    r.dims.length > 0 || singles.length > 0 || r.periods.length > 0 || r.grain !== undefined || r.trend || r.rank !== undefined ||
    r.cleared.length > 0 || f.clear || f.why || f.define || f.explain || f.lineage || (f.move && f.aux) || r.versus.length > 0;
  const termOnly = named.length === 0 && r.terms.length > 0;
  const follow = previous !== undefined && !termOnly && (named.length > 0 ? r.lead !== undefined : anythingElse);
  const base = follow ? previous : undefined;

  // Nothing in the new intent is shared with the one before: every list is a copy.
  let measures = [...named];
  if (base) {
    if (named.length === 0) measures = [...base.measures];
    else if (r.lead === 'add') measures = [...base.measures, ...named.filter((m) => !base.measures.includes(m))];
  }

  const about = (kind: 'definition' | 'lineage', subject: string, of: string[]): Intent => ({
    kind, measures: of, dimensions: [], filters: [], subject, unmatched,
  });
  if (f.lineage && measures.length > 0) return about('lineage', measures[0], [measures[0]]);
  const wantsMeaning =
    f.define || f.lineage || f.bareWhatIs || (f.explain && !f.move && r.periods.length === 0 && r.versus.length === 0 && base?.kind !== 'drivers');
  if (wantsMeaning || termOnly) {
    if (measures.length > 0 && !termOnly) return about('definition', measures[0], [measures[0]]);
    if (r.terms.length > 0) return about('definition', r.terms[0], []);
  }
  if (measures.length === 0) return undefined;

  // Dimensions and filters.
  const fresh = [...new Set(r.dims.map((d) => d.name))];
  let dimensions = fresh;
  if (base) dimensions = fresh.length === 0 ? [...base.dimensions] : f.also ? [...base.dimensions, ...fresh.filter((d) => !base.dimensions.includes(d))] : fresh;
  let filters = groupFilters(singles);
  if (base && !f.clear) {
    // A new filter replaces the old one on the same dimension. "And Retail?" adds to it instead.
    const adding = r.lead === 'add' || f.also;
    const kept = base.filters.map((x) => ({ ...x, values: [...x.values] }));
    for (const x of filters) {
      const same = kept.find((k) => k.dimension === x.dimension && k.op === x.op);
      if (adding && same) {
        for (const value of x.values) if (!same.values.includes(value)) same.values.push(value);
      } else {
        for (let k = kept.length - 1; k >= 0; k--) if (kept[k].dimension === x.dimension) kept.splice(k, 1);
        kept.push(x);
      }
    }
    filters = kept.filter((x) => !r.cleared.includes(x.dimension));
  }

  // A second period with no comparing word joins the first if it follows straight on, and is otherwise left out.
  const periods = r.periods;
  const merged = (): Period | undefined => {
    if (periods.length === 0) return undefined;
    let current = periods[0].period;
    for (let k = 1; k < periods.length; k++) {
      const next = periods[k].period;
      const between = r.items.slice(periods[k - 1].index + 1, periods[k].index);
      const joined = between.some((it) => it.t === 'key' && it.key === 'and') && between.every((it) => it.t === 'stop' || (it.t === 'key' && it.key === 'and'));
      if (joined && current.to !== undefined && next.from === addDays(current.to, 1)) {
        current = { from: current.from, to: next.to, form: 'range' };
      } else {
        unmatched.push(...lex(periods[k].text).map((t) => t.raw));
      }
    }
    return current;
  };

  const comparing = r.versus.some((v) => periods.some((p) => p.index > v)) || (f.compareVerb && periods.length >= 2);
  // "Is revenue up?" is a why question. "Is revenue up month by month?" asks to see it over time.
  const overTime = r.grain !== undefined || r.trend;
  const drivers =
    f.why || (f.move && f.aux && !overTime) || (f.explain && (f.move || periods.length > 0)) || comparing ||
    (base?.kind === 'drivers' && !overTime && r.rank === undefined);

  if (drivers) {
    const whole = (p: Period | undefined): p is Period & { from: string; to: string } => p !== undefined && p.from !== undefined && p.to !== undefined;
    let current: { from: string; to: string; unit?: Grain; count?: number } | undefined;
    let against: { from: string; to: string } | undefined;
    // "This quarter vs last quarter", part way through a quarter, means the same days of last quarter.
    const likeForLike = (now: Period & { from: string; to: string }, then: Period): { from: string; to: string } | undefined => {
      if (then.count !== 1 || then.unit === undefined || now.unit === undefined || now.count !== 1) return undefined;
      if (then.from === undefined || (now.from === then.from && now.to === then.to)) return undefined;
      const span = { from: now.from, to: now.to, unit: now.unit };
      if (then.form === 'last') return UNIT_RANK[then.unit] < UNIT_RANK[now.unit] ? undefined : shiftBack(span, then.unit, 1);
      if (then.form === 'named' && now.form === 'this' && then.unit === now.unit && then.from < now.from) {
        const k = unitsBetween(then.from, now.from, now.unit);
        return k !== undefined && k >= 1 ? shiftBack(span, now.unit, k) : undefined;
      }
      return undefined;
    };
    const fromBase = (): (Period & { from: string; to: string }) | undefined =>
      base?.time?.from !== undefined && base.time.to !== undefined
        ? { from: base.time.from, to: base.time.to, ...unitOfRange(base.time.from, base.time.to), form: 'range' }
        : undefined;

    const named = periods.filter((p) => whole(p.period));
    const two = named.map((p) => p.period as Period & { from: string; to: string });
    const prior = periods.find((p) => p.period.form === 'prior')?.period;
    const since = !comparing && two.length === 1 && whole(two[0].since) && two[0].since.unit !== undefined && two[0].since.form !== 'this' ? two[0].since : undefined;
    if (comparing && prior) {
      // "... vs the month before": the period named, or the last question's, or the one we are in.
      current = two[0] ?? fromBase() ?? (thisPeriod(prior.unit as Grain, today) as Period & { from: string; to: string });
    } else if (comparing && two.length >= 2) {
      // "Q1 vs Q2 2025": a year said once is meant for both.
      for (const [a, b] of [[0, 1], [1, 0]]) {
        const other = two[b];
        const again = named[a].atYear;
        if (again && !named[b].atYear && other.form === 'named' && other.unit === two[a].unit) {
          const moved = again(yearOf(other.from));
          if (whole(moved ?? undefined)) two[a] = moved as Period & { from: string; to: string };
        }
      }
      const [now, then] = two[0].from >= two[1].from ? [two[0], two[1]] : [two[1], two[0]];
      current = now;
      if (now.from !== then.from || now.to !== then.to) against = likeForLike(now, then) ?? { from: then.from, to: then.to };
    } else if ((comparing && two.length === 1 && (fromBase() !== undefined || two[0].unit !== undefined)) || since) {
      // "revenue vs last year", "has revenue grown since 2025": the period the last question was about, or else
      // the one we are in, against the one named.
      const then = (since ?? two[0]) as Period & { from: string; to: string };
      const now = (since ? undefined : fromBase()) ?? (thisPeriod(then.unit as Grain, today) as Period & { from: string; to: string });
      if (then.from > now.from) {
        current = then;
        against = { from: now.from, to: now.to };
      } else if (then.from === now.from) {
        current = two[0];
      } else {
        current = now;
        against = likeForLike(now, then) ?? { from: then.from, to: then.to };
      }
    } else if (two.length >= 1) {
      current = two[0];
    } else if (base?.time?.from !== undefined && base.time.to !== undefined) {
      current = { from: base.time.from, to: base.time.to };
      if (base.kind === 'drivers' && base.against) against = { ...base.against };
    }
    if (!current) {
      // No period given: the last whole month against the one before it.
      const p = lastPeriod('month', today) as Period & { from: string; to: string };
      current = p;
    }
    if (!against) against = periodBefore(current);
    return {
      kind: 'drivers', measures, dimensions, filters,
      time: { from: current.from, to: current.to },
      against, unmatched,
    };
  }

  // A plain result.
  let range: { from?: string; to?: string } = {};
  const period = merged();
  if (period) {
    if (period.from !== undefined) range.from = period.from;
    if (period.to !== undefined) range.to = period.to;
  } else if (base?.time) {
    if (base.time.from !== undefined) range.from = base.time.from;
    if (base.time.to !== undefined) range.to = base.time.to;
  }
  if (period?.form === 'all') range = {};

  let grain = r.grain ?? (base?.kind === 'result' ? base.time?.grain : undefined);
  if (grain === undefined && r.trend) {
    // "over time" means by month, unless the range is a month or less, where months would be one point.
    const short = range.from !== undefined && range.to !== undefined && diffDays(range.from, range.to) < 31;
    grain = short ? 'day' : DEFAULT_GRAIN;
  }

  // "North vs South" with no periods: show the two side by side.
  if (r.versus.length > 0 || f.compareVerb || f.sideBySide) {
    for (const x of filters) if (x.op === 'in' && x.values.length > 1 && !dimensions.includes(x.dimension)) dimensions = [...dimensions, x.dimension];
  }

  const intent: Intent = { kind: 'result', measures, dimensions, filters, unmatched };
  const time: NonNullable<Intent['time']> = {};
  if (grain !== undefined) time.grain = grain;
  if (range.from !== undefined) time.from = range.from;
  if (range.to !== undefined) time.to = range.to;
  if (grain !== undefined || range.from !== undefined || range.to !== undefined) intent.time = time;

  if (r.rank) {
    let order = r.rank.order;
    if (r.rank.aware && vocab.measures.get(measures[0])?.good === 'down') order = order === 'top' ? 'bottom' : 'top';
    intent.order = order;
    let limit = r.rank.limit;
    if (limit === undefined) {
      // "the best region", "our worst month": one thing is being asked for.
      const one = r.dims.length === 1 && !r.dims[0].grouped && !r.dims[0].plural;
      if (!r.rank.list && (one || (r.dims.length === 0 && r.grainBare))) limit = 1;
      else if (base?.kind === 'result' && base.limit !== undefined) limit = base.limit;
    }
    if (limit !== undefined) intent.limit = limit;
  } else if (base?.kind === 'result') {
    if (base.order !== undefined) intent.order = base.order;
    if (base.limit !== undefined) intent.limit = base.limit;
  }
  return intent;
}

const MAX_CHOICES = 6;

/**
 * The reading with every word that names more than one dimension settled for these measures. The dimension
 * every measure can reach is the one meant. When several can be reached there is a reading for each, and the
 * question has to be asked back. When none can, the first stands and the answer says why it cannot be done.
 * With no measure to go by, every dimension the word names is a reading.
 */
function settleDims(r: Reading, vocab: Vocab, measures: string[]): Reading[] {
  let out: Reading[] = [r];
  r.dims.forEach((dim, at) => {
    if (dim.options === undefined) return;
    const reached = dim.options.filter((o) => measures.length > 0 && measures.every((name) => usable(vocab, name, o)));
    const options = reached.length > 0 ? reached : measures.length === 0 ? dim.options : [dim.options[0]];
    out = out
      .flatMap((x) => options.map((name) => ({ ...x, dims: x.dims.map((d, i) => (i === at ? { ...d, name, options: undefined } : d)) })))
      .slice(0, MAX_CHOICES);
  });
  return out;
}

/**
 * A question from the interviews, typed as it was asked. What it is about was written down with it in
 * knowledge/questions.json, however loosely it was worded: its measures, its split and its grain. A written
 * question has no place for anything else, so the rest is still read from the words: the period ("this
 * year"), the values to keep or leave out, which end of a list comes first, and a grain when none was
 * written down. A filter that names every value its dimension has restricts nothing and is left off, and so
 * is one the written measures cannot reach.
 */
function askedIntent(asked: BusinessQuestion, r: Reading, context: PlannerContext, vocab: Vocab, singles: Single[]): Intent {
  const measures = [...asked.measures];
  const intent: Intent = { kind: 'result', measures, dimensions: [...(asked.dimensions ?? [])], filters: [], unmatched: [] };

  // The words, read as a plain request for the written measures, with nothing carried over from the question before.
  const plain: Reading = {
    ...r,
    versus: [],
    terms: [],
    lead: undefined,
    unmatched: [],
    flags: { why: false, move: false, aux: false, define: false, explain: false, lineage: false, also: false, clear: false, compareVerb: false, sideBySide: false, bareWhatIs: false },
  };
  const read = build(plain, { ...context, previous: undefined }, vocab, measures, singles);

  const time: NonNullable<Intent['time']> = {};
  const grain = asked.grain ?? read?.time?.grain;
  const rated = measures.some((name) => vocab.measures.get(name)?.type === 'xirr');
  if (grain !== undefined && !(rated && asked.grain === undefined)) time.grain = grain;
  if (read?.time?.from !== undefined) time.from = read.time.from;
  if (read?.time?.to !== undefined) time.to = read.time.to;
  if (Object.keys(time).length > 0) intent.time = time;

  for (const filter of read?.filters ?? []) {
    if (!measures.every((name) => usable(vocab, name, filter.dimension))) continue;
    const known = context.profile.dimensions[filter.dimension];
    const all = known !== undefined && known.distinct === known.values.length && known.values.every((value) => filter.values.includes(value));
    if (filter.op === 'in' && all) continue;
    intent.filters.push(filter);
  }

  if (r.rank) {
    const flip = r.rank.aware && vocab.measures.get(measures[0])?.good === 'down';
    intent.order = flip ? (r.rank.order === 'top' ? 'bottom' : 'top') : r.rank.order;
    if (r.rank.limit !== undefined) intent.limit = r.rank.limit;
  }
  return intent;
}

function plan(question: string, context: PlannerContext): { intent: Intent; reading: Reading } {
  const first = planOnce(question, context, false);
  // A glossary term may have been passed over for a shorter word inside it. If the question got nowhere, or
  // asks what something means, read it again with terms on an equal footing and keep that if it names a term.
  const w = first.reading.tokens.map((t) => t.raw);
  const meaning = first.reading.flags.define || first.reading.flags.explain || (w[0] === 'what' && (w[1] === 'is' || w[1] === 'are'));
  if (first.intent.kind === 'clarify' || first.intent.kind === 'decline' || meaning) {
    const second = planOnce(question, context, true);
    if (second.intent.kind === 'definition' && second.intent.measures.length === 0) return second;
  }
  return first;
}

function planOnce(question: string, context: PlannerContext, termsFirst: boolean): { intent: Intent; reading: Reading } {
  const vocab = vocabFor(context);
  const tokens = lex(question);
  mendTypos(tokens, vocab);
  const comparing = tokens.some((t) => t.raw === 'compare' || t.raw === 'comparing' || t.raw === 'comparison');
  const items = scan(tokens, vocab, context.today, comparing, termsFirst);
  const r = interpret(tokens, items, vocab);

  // A question from the interviews, typed as it was asked, is about what was written down for it.
  const asked = vocab.asked.get(carryingWords(tokens));

  const unmatched = r.unmatched.map((u) => u.word);
  const previous = asked ? undefined : usablePrevious(context);

  const settled = r.slots.filter((s) => s.names.length === 1 && !s.loose).map((s) => s.names[0]);
  const sure = [...new Set(settled)];

  // A value in two dimensions: keep the ones every measure can use, then the ones the last question used.
  const singles = [...r.filters];
  const openValues: { options: ValueRef[]; op: 'in' | 'not in' }[] = [];
  const inPlay = asked ? asked.measures : sure.length > 0 ? sure : (previous?.measures ?? []);
  for (const tie of r.valueTies) {
    let options = tie.options;
    const reach = options.filter((o) => inPlay.length > 0 && inPlay.every((m) => usable(vocab, m, o.dimension)));
    if (reach.length >= 1) options = reach;
    if (options.length > 1 && previous) {
      const used = options.filter((o) => previous.dimensions.includes(o.dimension) || previous.filters.some((x) => x.dimension === o.dimension));
      if (used.length === 1) options = used;
    }
    if (options.length === 1) singles.push({ dimension: options[0].dimension, op: tie.op, value: options[0].value });
    else openValues.push({ options, op: tie.op });
  }

  // What the words say beyond the written reading is kept; a value that could not be placed is not guessed at.
  if (asked) return { intent: askedIntent(asked, r, context, vocab, singles), reading: { ...r, asked } };

  // A word in two dimensions: the readings left once the measures in play have had their say.
  const dimsFor = (measures: string[]): Reading[] => settleDims(r, vocab, measures.length > 0 ? measures : (previous?.measures ?? []));
  const ways = dimsFor(sure);

  const openSlots = r.slots.filter((s) => s.names.length > 1 || s.loose);
  const pending: Intent = {
    kind: 'clarify', measures: sure, dimensions: [...new Set(ways[0].dims.map((d) => d.name))], filters: groupFilters(singles), candidates: [], unmatched,
  };
  // A reading the model cannot answer (a dimension the measure does not reach, a rate of return by month) is
  // only offered when there is nothing better.
  const answerable = (intent: Intent): boolean => {
    const needed = [...intent.dimensions, ...intent.filters.map((x) => x.dimension)];
    return intent.measures.every(
      (name) => needed.every((d) => usable(vocab, name, d)) && !(vocab.measures.get(name)?.type === 'xirr' && intent.time?.grain !== undefined),
    );
  };
  const offer = (all: (Intent | undefined)[]): Intent | undefined => {
    const real = all.filter((x): x is Intent => x !== undefined && x.kind !== 'clarify' && x.kind !== 'decline');
    const intents = real.some(answerable) ? real.filter(answerable) : real;
    const candidates: string[] = [];
    for (const intent of intents) {
      const text = describeIntent(intent, context);
      if (!candidates.includes(text)) candidates.push(text);
    }
    return candidates.length > 0 ? { ...pending, candidates: candidates.slice(0, MAX_CHOICES) } : undefined;
  };

  if (openSlots.length > 0 || openValues.length > 0) {
    // Every way of settling what is open, each as a question that could be asked as it stands.
    let choices: { measures: string[]; singles: Single[] }[] = [{ measures: [], singles }];
    for (const slot of r.slots) {
      const next: typeof choices = [];
      for (const c of choices) for (const name of slot.names) next.push({ measures: c.measures.includes(name) ? c.measures : [...c.measures, name], singles: c.singles });
      choices = next.slice(0, MAX_CHOICES * 4);
    }
    for (const tie of openValues) {
      const next: typeof choices = [];
      for (const c of choices) for (const o of tie.options) next.push({ measures: c.measures, singles: [...c.singles, { dimension: o.dimension, op: tie.op, value: o.value }] });
      choices = next.slice(0, MAX_CHOICES * 4);
    }
    const asked = offer(choices.flatMap((c) => dimsFor(c.measures).map((way) => build(way, context, vocab, c.measures, c.singles))));
    if (asked) return { intent: asked, reading: r };
  }

  if (ways.length > 1) {
    // The measures can be split by more than one of the dimensions the word names: ask which.
    const asked = offer(ways.map((way) => build(way, context, vocab, sure, singles)));
    if (asked) return { intent: asked, reading: r };
  }
  const direct = build(ways[0], context, vocab, sure, singles);
  if (direct) return { intent: direct, reading: ways[0] };

  // No measure and no term. A word that is part of a measure's name can be offered as those measures.
  for (const u of r.unmatched) {
    const names = vocab.partWords.get(stem(u.word));
    if (!names) continue;
    const rest: Reading = { ...r, unmatched: r.unmatched.filter((x) => x !== u) };
    const asked = offer(names.flatMap((m) => settleDims(rest, vocab, [m]).map((way) => build(way, context, vocab, [m], singles))));
    if (asked) return { intent: asked, reading: r };
  }

  // A dimension or a value on its own can be offered with the measures that fit it.
  if (r.dims.length > 0 || singles.length > 0 || openValues.length > 0) {
    let sets: Single[][] = [singles];
    for (const tie of openValues) {
      sets = sets.flatMap((set) => tie.options.map((o) => [...set, { dimension: o.dimension, op: tie.op, value: o.value }])).slice(0, MAX_CHOICES);
    }
    const lone: PlannerContext = { ...context, previous: undefined };
    const plain: Reading = { ...r, flags: { ...r.flags, define: false, explain: false, lineage: false, bareWhatIs: false } };
    // With no measure, a word in two dimensions is offered as each of them.
    const named = settleDims(plain, vocab, []);
    const each = sets.length * named.length > 1 ? 2 : 4;
    const intents: (Intent | undefined)[] = [];
    for (const way of named) {
      for (const set of sets) {
        const needed = [...new Set([...way.dims.map((d) => d.name), ...set.map((x) => x.dimension)])];
        const fits = vocab.offer.filter((name) => needed.every((d) => usable(vocab, name, d)));
        for (const name of fits.slice(0, each)) intents.push(build(way, lone, vocab, [name], set));
      }
    }
    const asked = offer(intents);
    if (asked) return { intent: asked, reading: r };
  }

  return { intent: { kind: 'decline', measures: [], dimensions: [], filters: [], unmatched }, reading: r };
}

/** The keyword planner. See the note at the top of this file for what it can and cannot read. */
export const keywordPlanner: Planner = {
  plan(question: string, context: PlannerContext): Intent {
    return plan(question, context).intent;
  },
};

export interface PlanMatch {
  /** The words as typed. */
  text: string;
  as: 'measure' | 'dimension' | 'value' | 'term' | 'time' | 'grain' | 'ranking' | 'question';
  /**
   * The measure, dimension or term it matched; "dimension=value" for a value; the range for a time phrase;
   * the BusinessQuestion id when the whole question is one from the interviews.
   */
  name: string;
}

/**
 * The same reading as keywordPlanner.plan, with what each part of the question matched and any word that was
 * read as another. For showing the working.
 */
export function readQuestion(
  question: string,
  context: PlannerContext,
): { intent: Intent; matches: PlanMatch[]; corrected: { from: string; to: string }[] } {
  const { intent, reading } = plan(question, context);
  const corrected = reading.tokens.filter((t) => t.typed !== undefined).map((t) => ({ from: t.typed as string, to: t.raw }));
  if (reading.asked) return { intent, matches: [{ text: question.trim(), as: 'question', name: reading.asked.id }], corrected };
  const matches: PlanMatch[] = [];
  for (const it of reading.items) {
    if (it.t === 'vocab') {
      if (it.role === 'measure') matches.push({ text: it.text, as: 'measure', name: it.measures.join(' or ') });
      else if (it.role === 'dimension') matches.push({ text: it.text, as: 'dimension', name: reading.dims.find((d) => d.item === it)?.name ?? it.dims[0] });
      else if (it.role === 'term') matches.push({ text: it.text, as: 'term', name: it.terms[0] });
      else if (it.role === 'value') {
        const refs = it.picked ? [it.picked] : it.values;
        matches.push({ text: it.text, as: 'value', name: refs.map((v) => `${v.dimension}=${v.value}`).join(' or ') });
      }
    } else if (it.t === 'time') {
      const p = it.period;
      matches.push({ text: it.text, as: 'time', name: p.form === 'all' ? 'all time' : `${p.from ?? ''}..${p.to ?? ''}` });
    } else if (it.t === 'grain') {
      matches.push({ text: it.text, as: 'grain', name: it.grain });
    } else if (it.t === 'unit' && reading.grain === it.unit) {
      matches.push({ text: it.text, as: 'grain', name: it.unit });
    } else if (it.t === 'rank') {
      matches.push({ text: it.text, as: 'ranking', name: it.limit !== undefined ? `${it.order} ${it.limit}` : it.order });
    }
  }
  return { intent, matches, corrected };
}

// ------------------------------------------------------------------------------------------------ saying it back

/** Lower-cases the first letter of a label unless the label shouts ("IRR", "NAV"). */
function lowerFirst(label: string): string {
  const first = label.split(/\s/)[0];
  return first.length > 1 && first.slice(1) !== first.slice(1).toLowerCase() ? label : label.charAt(0).toLowerCase() + label.slice(1);
}

function joinWords(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

const dayText = (day: string): string => `${Number(day.slice(8, 10))} ${MONTH_NAMES[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;

/** A range in words that this planner reads back as the same range. `fixed` leaves out "last month" and the like. */
function describeRange(from: string | undefined, to: string | undefined, today: string, fixed: boolean): string {
  if (from === undefined && to === undefined) return '';
  const same = (phrase: string): boolean => {
    const back = resolveTime(phrase, today);
    return back !== undefined && back.from === from && back.to === to;
  };
  const tries: string[] = [];
  if (!fixed) {
    tries.push('today', 'yesterday');
    for (const unit of ['week', 'month', 'quarter', 'year']) tries.push(`this ${unit}`);
    for (const unit of ['week', 'month', 'quarter', 'year']) tries.push(`last ${unit}`);
  }
  if (from !== undefined && to !== undefined) {
    const y = from.slice(0, 4);
    const month = MONTH_NAMES[Number(from.slice(5, 7)) - 1];
    tries.push(y, `Q${Math.floor((Number(from.slice(5, 7)) - 1) / 3) + 1} ${y}`, `${month} ${y}`);
    if (!fixed && to === today) {
      for (const u of ['year', 'month', 'week', 'day'] as Grain[]) {
        if (startOf(from, u) !== from) continue;
        let n = 1;
        if (u === 'day') n = diffDays(from, to) + 1;
        else if (u === 'week') n = diffDays(from, startOf(to, 'week')) / 7 + 1;
        else if (u === 'month') n = monthsSpanned(from, to);
        else n = yearOf(to) - yearOf(from) + 1;
        if (Number.isInteger(n) && n > 1) tries.push(`last ${n} ${u}s`);
      }
    }
    if (from === startOf(from, 'month') && to === endOf(to, 'month')) {
      tries.push(`${month} ${y} to ${MONTH_NAMES[Number(to.slice(5, 7)) - 1]} ${to.slice(0, 4)}`);
    }
    if (from === to) tries.push(dayText(from));
    tries.push(`${dayText(from)} to ${dayText(to)}`);
  } else if (to !== undefined) {
    tries.push(`until ${dayText(to)}`);
  } else if (from !== undefined) {
    tries.push(`from ${dayText(from)}`);
  }
  return tries.find(same) ?? tries[tries.length - 1];
}

/**
 * An intent in one plain line, for the trace: "Revenue by region, last quarter, Trade only".
 * For a result, a why question, a definition and a lineage question the line is itself a question this
 * planner reads back to the same intent, which is what lets a clarify offer it as a choice.
 */
export function describeIntent(intent: Intent, context: PlannerContext): string {
  const vocab = vocabFor(context);
  const measureLabel = (name: string) => vocab.measures.get(name)?.label ?? name.replace(/_/g, ' ');
  const dimensionLabel = (name: string) => lowerFirst(vocab.dimensions.get(name)?.label ?? name.replace(/_/g, ' '));
  const measureList = (names: string[]) => joinWords(names.map((n, i) => (i === 0 ? measureLabel(n) : lowerFirst(measureLabel(n)))));

  if (intent.kind === 'decline') {
    return intent.unmatched.length > 0 ? `Nothing I can answer. Not recognised: ${intent.unmatched.join(', ')}` : 'Nothing I can answer';
  }
  if (intent.kind === 'clarify') {
    const choices = intent.candidates ?? [];
    return choices.length > 0 ? `Could mean: ${choices.join(' / ')}` : 'Needs a measure';
  }
  if (intent.kind === 'definition' || intent.kind === 'lineage') {
    const subject = intent.subject ?? intent.measures[0] ?? '';
    const term = context.knowledge.glossary.find((t) => t.id === subject);
    const label = vocab.measures.has(subject) ? lowerFirst(measureLabel(subject)) : term ? lowerFirst(term.term) : subject;
    return intent.kind === 'definition' ? `What ${label} means` : `Where ${label} comes from`;
  }

  // A value needs its dimension said when the word alone could be read another way.
  const valueText = (dimension: string, value: string): string => {
    const stems = phraseTokens(value).map((t) => t.stem);
    const rivals = (vocab.byFirst.get(stems[0]) ?? []).filter(
      (e) => e.stems.length === stems.length && stems.every((s, i) => e.stems[i] === s) && !(e.kind === 'value' && e.dimension === dimension && e.name === value),
    );
    return rivals.length > 0 ? `${dimensionLabel(dimension)} ${value}` : value;
  };
  const filterTexts = intent.filters.map((x) => {
    const values = joinWords(x.values.map((v) => valueText(x.dimension, v)));
    return x.op === 'in' ? `${values} only` : `excluding ${values}`;
  });
  const by = [...(intent.kind === 'result' && intent.time?.grain ? [intent.time.grain as string] : []), ...intent.dimensions.map(dimensionLabel)];
  const parts: string[] = [];

  if (intent.kind === 'drivers') {
    const now = describeRange(intent.time?.from, intent.time?.to, context.today, true);
    const then = intent.against ? describeRange(intent.against.from, intent.against.to, context.today, true) : '';
    parts.push(`Why ${lowerFirst(measureList(intent.measures))} changed`);
    if (now !== '') parts.push(then !== '' ? `${now} against ${then}` : now);
    if (by.length > 0) parts.push(`by ${joinWords(by)}`);
    parts.push(...filterTexts);
    return parts.join(', ');
  }

  parts.push(by.length > 0 ? `${measureList(intent.measures)} by ${joinWords(by)}` : measureList(intent.measures));
  const when = describeRange(intent.time?.from, intent.time?.to, context.today, false);
  if (when !== '') parts.push(when);
  parts.push(...filterTexts);
  if (intent.order !== undefined && intent.limit !== undefined) parts.push(`${intent.order} ${intent.limit}`);
  else if (intent.order !== undefined) parts.push(intent.order === 'top' ? 'highest first' : 'lowest first');
  else if (intent.limit !== undefined) parts.push(`first ${intent.limit}`);
  return parts.join(', ');
}

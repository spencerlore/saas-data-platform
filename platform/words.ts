// Small rules for putting a model's labels and the data's values into a sentence. They are shared by the
// question box and by the alerts and digests, so the same figure reads the same way wherever it is said.
//
// Nothing here knows any particular business. Each rule looks only at the words it is given.

/** The first letter in upper case, for a value or a label that opens a sentence: "climate hardware" is "Climate hardware". */
export function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The words of a label that say what it counts: everything before the first "of", "on", "in" and the like, and before any bracket. */
function headWords(label: string): string[] {
  return label
    .replace(/\s*\([^)]*\)\s*$/, '')
    .split(/\s+(?:of|on|to|in|per|by|for|under|over|with|without|at|from)\s+/)[0]
    .split(/\s+/)
    .filter((word) => word !== '');
}

const manyWord = (word: string): boolean => /[a-z]s$/.test(word) && !/(ss|us|is)$/.test(word);

/**
 * Whether a label reads as more than one thing ("Orders", "Active customers", "Units sold", "Companies under
 * 6 months of cash"), so the verb after it agrees. It looks at the words before the first "of", "on" and the
 * like: "Cost of goods" is one thing.
 */
export function isPlural(label: string): boolean {
  const head = headWords(label);
  if (head.length === 0) return false;
  return manyWord(head[0]) || manyWord(head[head.length - 1]);
}

/** One word in the singular, by the endings only: companies, boxes, orders. */
function oneOf(word: string): string {
  if (/[^aeiou]ies$/i.test(word)) return `${word.slice(0, -3)}y`;
  if (/(ches|shes|sses|xes|zes)$/i.test(word)) return word.slice(0, -2);
  return word.slice(0, -1);
}

/**
 * A plural label as one of the things it counts: "Companies under 6 months of cash" is "Company under 6 months
 * of cash", "Open deals" is "Open deal". A label that is not plural comes back as it is.
 */
export function singular(label: string): string {
  const head = headWords(label);
  if (head.length === 0) return label;
  const index = manyWord(head[0]) ? 0 : manyWord(head[head.length - 1]) ? head.length - 1 : -1;
  if (index < 0) return label;
  // The head words are the label's first words, so the one to change is found by counting.
  let seen = -1;
  return label.replace(/\S+/g, (word) => {
    seen += 1;
    return seen === index ? oneOf(word) : word;
  });
}

/**
 * Whether a label is itself a change ("Change in valuations", "Net change in cash"). Such a figure is said
 * to be something in each period: "the change in valuations fell" reads as a change in a change.
 */
export function saysChange(label: string): boolean {
  return /\bchanges?\b/i.test(label);
}

/**
 * A label for a sentence that names its own period: "Distributions paid in the period" loses "in the period"
 * beside "last quarter", where it would say the same thing twice. Any other label comes back as it is.
 */
export function withoutPeriod(label: string): string {
  const cut = label.replace(/\s+(?:in|over|during|for) (?:the|a) period$/i, '');
  return cut === '' ? label : cut;
}

/**
 * Whether the change between two figures reads badly as a percentage: when there was nothing before, when
 * the figure crossed zero (a fall of 270% from $4.0M to -$6.8M), or when it more than quadrupled (a rise of
 * 2,445%). Such a change is said in the two figures themselves.
 */
export function percentMisleads(current: number, previous: number): boolean {
  if (previous === 0) return true;
  if ((current < 0 && previous > 0) || (current > 0 && previous < 0)) return true;
  return Math.abs((current - previous) / previous) > PERCENT_LIMIT;
}

/** The largest change, as a share of the earlier figure, that is still said as a percentage: 300%. */
export const PERCENT_LIMIT = 3;

/** A dimension with more values than this is taken to hold names of things (customers, companies), which stand on their own in a sentence. */
export const NAMES_ABOVE = 12;

/**
 * A value in a sentence, with its dimension when the value alone would not say what it is.
 *  - a value that already holds the dimension's last word is enough: "Fund I", not "the Fund I fund"
 *  - a dimension with many values holds names, and a name stands alone: "Brackenvolt"
 *  - a one-word dimension follows its value: "the North region"
 *  - a longer one leads: "lead partner Marguerite Tolland", "round at entry seed"
 * `label` is the dimension's label in lower case; `distinct` how many values the dimension has, when known.
 */
export function namedValue(label: string, value: string, distinct?: number): string {
  const words = label.split(/\s+/).filter((word) => word !== '');
  const last = (words[words.length - 1] ?? '').toLowerCase();
  const held = value.toLowerCase().split(/[^a-z0-9]+/);
  if (last !== '' && (held.includes(last) || held.includes(`${last}s`))) return value;
  if (distinct !== undefined && distinct > NAMES_ABOVE) return value;
  return words.length === 1 ? `the ${value} ${label}` : `${label} ${value}`;
}

const RANK_LEADS = new Set('shortest longest lowest highest smallest largest biggest fewest least most best worst top bottom minimum maximum'.split(' '));

/**
 * Whether a label opens with a word for one end of a list ("Shortest runway", "Top speed"). Beside "highest"
 * or "lowest" such a label reads badly ("the highest shortest runway"), so the sentence is turned round.
 */
export function leadsWithRank(label: string): boolean {
  return RANK_LEADS.has((label.trim().split(/\s+/)[0] ?? '').toLowerCase());
}

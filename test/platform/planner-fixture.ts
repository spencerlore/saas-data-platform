// What the planner tests plan against: the test project's semantic model and knowledge, read from its files,
// and a profile written by hand. The profile's values are the ones the test project's generator makes at
// seed 7 (all of the short lists, and a handful of the customer and product names).

import { readdirSync, readFileSync } from 'node:fs';
import type {
  BusinessQuestion,
  GlossaryTerm,
  Knowledge,
  KnowledgeDoc,
  Person,
  PlannerContext,
  Profile,
  SemanticModel,
} from '../../platform/types.ts';

const FIXTURE = new URL('../fixture/', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, FIXTURE), 'utf8');
const json = <T>(path: string): T => JSON.parse(read(path)) as T;

/** The day the test project opens on. */
export const TODAY = '2026-03-31';

/**
 * A Markdown note as the planner and the search need it: the title from the first "# " line, front matter
 * from "key: value" lines between --- marks, and a section per "## " heading. Text before the first "## "
 * is a section under the title.
 */
export function readDoc(id: string, text: string): KnowledgeDoc {
  const kind: KnowledgeDoc['kind'] =
    id === 'brief' ? 'brief' : id.startsWith('interviews/') ? 'interview' : id === 'sources' ? 'sources' : id === 'decisions' ? 'decisions' : 'note';
  const meta: Record<string, string> = {};
  let lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0].trim() === '---') {
    const close = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
    for (const line of lines.slice(1, close)) {
      const match = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
      if (match) meta[match[1]] = match[2].trim();
    }
    lines = lines.slice(close + 1);
  }
  const body = lines.join('\n').trim();
  const bodyLines = body.split('\n');
  const titleAt = bodyLines.findIndex((line) => line.startsWith('# '));
  if (titleAt === -1) throw new Error(`knowledge/${id}.md has no title.`);
  const title = bodyLines[titleAt].slice(2).trim();

  const sections: KnowledgeDoc['sections'] = [];
  let heading = title;
  let held: string[] = [];
  const close = () => {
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
  return { id, kind, title, meta, body, sections };
}

export function fixtureKnowledge(): Knowledge {
  const interviews = readdirSync(new URL('knowledge/interviews/', FIXTURE))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => `interviews/${name.slice(0, -3)}`);
  // In path order, which is the order loadProject reads them in.
  const ids = ['brief', 'decisions', ...interviews, 'sources'];
  return {
    people: json<Person[]>('knowledge/people.json'),
    glossary: json<GlossaryTerm[]>('knowledge/glossary.json'),
    questions: json<BusinessQuestion[]>('knowledge/questions.json'),
    docs: ids.map((id) => readDoc(id, read(`knowledge/${id}.md`))),
  };
}

export function fixtureModel(): SemanticModel {
  return json<SemanticModel>('semantic/model.json');
}

const CUSTOMERS = [
  'Ushnax Joinery',
  'Vothovo DIY Centre',
  'Zucid Electrical Services',
  'Lomdor Direct',
  'Vosha Online',
  'Ushwem Builders',
  'Naxquo Home Store',
  'Tavgexgex Hardware',
];

const PRODUCTS = [
  'Zucid wood screws 40mm',
  'Shaush claw hammer',
  'Riri wood stain 1L',
  'Zumel light switch',
  'Pruyil coach bolts M8',
  'Ushfen floor paint 2.5L',
  'Naxlom LED bulb pack',
  'Kacid extension lead 5m',
];

/** The profile a full run would take from the warehouse, cut down to what the tests name. */
export function fixtureProfile(): Profile {
  return {
    dimensions: {
      customer: { distinct: 66, values: [...CUSTOMERS] },
      segment: { distinct: 3, values: ['Online', 'Retail', 'Trade'] },
      region: { distinct: 4, values: ['East', 'North', 'South', 'West'] },
      product: { distinct: 24, values: [...PRODUCTS] },
      category: { distinct: 4, values: ['Electrical', 'Fixings', 'Hand tools', 'Paint'] },
      order_status: { distinct: 3, values: ['placed', 'returned', 'shipped'] },
      account: { distinct: 3, values: ['Operating', 'Savings', 'Tax reserve'] },
    },
    time: {
      orders: { min: '2025-01-01', max: '2026-03-31' },
      stock: { min: '2025-01-01', max: '2026-03-31' },
      cashflow: { min: '2025-01-01', max: '2026-03-31' },
    },
  };
}

let model: SemanticModel | undefined;
let knowledge: Knowledge | undefined;
let profile: Profile | undefined;

/** A planner context on the test project. The model, knowledge and profile are read once and shared. */
export function plannerContext(today: string = TODAY): PlannerContext {
  model ??= fixtureModel();
  knowledge ??= fixtureKnowledge();
  profile ??= fixtureProfile();
  return { model, knowledge, profile, today };
}

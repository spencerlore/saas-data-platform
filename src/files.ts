// Reads a project's files from disk into the map the platform takes. Node only.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { Files } from '../platform/types.ts';

/** The places a project keeps its files. Anything else under the root (code, node_modules, output) is left alone. */
const FOLDERS = ['knowledge', 'sources/contracts', 'models', 'semantic', 'agent', 'automation'];

const WANTED = /\.(json|md|sql)$/;

/**
 * Every .json, .md and .sql file of the project at root: project.json and everything under knowledge,
 * sources/contracts, models, semantic, agent and automation. Keys are paths from the root with forward
 * slashes, in the same order on every machine. A folder that is not there is skipped; what the project
 * cannot do without is for loadProject to say.
 */
export function readProjectFiles(root: string): Files {
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`There is no project folder at ${root}.`);
  const files: Files = {};
  const walk = (folder: string, prefix: string): void => {
    const entries = readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory()) walk(join(folder, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile() && WANTED.test(entry.name)) files[`${prefix}${entry.name}`] = readFileSync(join(folder, entry.name), 'utf8');
    }
  };

  const info = join(root, 'project.json');
  if (existsSync(info)) files['project.json'] = readFileSync(info, 'utf8');
  for (const folder of FOLDERS) {
    const path = join(root, ...folder.split('/'));
    if (existsSync(path) && statSync(path).isDirectory()) walk(path, `${folder}/`);
  }
  return files;
}

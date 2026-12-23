// The test project, for any module's tests: its files, its source, and a warehouse with the first export
// loaded and the models built.

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openNodeEngine } from '../../platform/engine-node.ts';
import { loadFiles, prepareWarehouse } from '../../platform/ingest.ts';
import { buildModels } from '../../platform/models.ts';
import { loadProject } from '../../platform/project.ts';
import type { CreateSource, Engine, Files, LoadRecord, Project, RunStep, Scale, SourceWorld } from '../../platform/types.ts';
import { createSource } from '../fixture/sources/generate.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixture');

/** Every .json, .md and .sql file under test/fixture, keyed by its path from there with forward slashes. */
export function fixtureFiles(): Files {
  const files: Files = {};
  const walk = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isDirectory()) walk(join(folder, entry.name), `${prefix}${entry.name}/`);
      else if (/\.(json|md|sql)$/.test(entry.name)) files[`${prefix}${entry.name}`] = readFileSync(join(folder, entry.name), 'utf8');
    }
  };
  walk(ROOT, '');
  return files;
}

export const fixtureSource: CreateSource = createSource;

export interface StartedFixture {
  engine: Engine;
  project: Project;
  /** The source the files came from, so a test can ask for later days. */
  source: SourceWorld;
  /** What happened to each file of the first export. */
  loads: LoadRecord[];
  /** One step per model built. */
  steps: RunStep[];
}

/**
 * Opens an engine, loads the first export and builds the models. The caller closes the engine.
 * The seed and scale default to the project's seed and 'small'.
 */
export async function startedFixture(options: { seed?: number; scale?: Scale } = {}): Promise<StartedFixture> {
  const project = loadProject(fixtureFiles());
  const source = createSource({ seed: options.seed ?? project.info.seed, scale: options.scale ?? 'small', info: project.info });
  const engine = await openNodeEngine();
  try {
    await prepareWarehouse(engine, project);
    const loads = await loadFiles(engine, project, source.initial(), project.info.calendar.today);
    const steps = await buildModels(engine, project);
    return { engine, project, source, loads, steps };
  } catch (error) {
    await engine.close();
    throw error;
  }
}

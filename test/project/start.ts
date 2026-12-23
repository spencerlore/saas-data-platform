// The project at the repo root, started: its files read from disk, the first export loaded, the models built
// and tested. For the tests in this folder.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AgentContext } from '../../platform/agent.ts';
import { openNodeEngine } from '../../platform/engine-node.ts';
import { knowledgeIndex } from '../../platform/knowledge.ts';
import { keywordPlanner } from '../../platform/planner.ts';
import { createPlatform } from '../../platform/platform.ts';
import { loadProject } from '../../platform/project.ts';
import { addDays } from '../../platform/text.ts';
import type { Engine, Fault, MetricQuery, Platform, Project, Row, RunReport, Scale } from '../../platform/types.ts';
import { createSource } from '../../sources/generate.ts';
import { readProjectFiles } from '../../src/files.ts';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The project as its files describe it. Throws with every problem when they do not agree. */
export function project(): Project {
  return loadProject(readProjectFiles(ROOT));
}

export { createSource };

export interface Started {
  engine: Engine;
  platform: Platform;
  project: Project;
  scale: Scale;
  /** The report of the first load. */
  report: RunReport;
  /** How long start() took, in milliseconds. */
  ms: number;
  /** Runs a SELECT straight on the warehouse and returns its rows. */
  rows(sql: string): Promise<Row[]>;
  /** The first value of the first row, as a number. */
  value(sql: string): Promise<number>;
  /** One measure through the semantic layer, with no split: its single figure. */
  measure(name: string, time?: MetricQuery['time']): Promise<number | null>;
  /** One measure split by one dimension, as value by dimension value. A missing figure is left out. */
  split(name: string, dimension: string, time?: MetricQuery['time']): Promise<Record<string, number>>;
  /** Runs the daily job up to and including a day. Faults are given by day. Returns the reports. */
  runTo(day: string, faults?: Record<string, Fault[]>): Promise<RunReport[]>;
  /** What the question box needs to answer a question outside the platform, for the evals. */
  agent(): AgentContext;
  close(): Promise<void>;
}

/** Opens a warehouse in memory and starts the platform on the project. The caller closes it. */
export async function start(scale: Scale = 'small'): Promise<Started> {
  const loaded = project();
  const engine = await openNodeEngine();
  try {
    const platform = createPlatform(engine, loaded, createSource, { scale, timer: () => performance.now() });
    const began = performance.now();
    const report = await platform.start();
    const ms = performance.now() - began;
    const rows = async (sql: string): Promise<Row[]> => (await engine.query(sql)).rows;
    const value = async (sql: string): Promise<number> => {
      const result = await engine.query(sql);
      return Number(result.rows[0]?.[result.columns[0].name]);
    };
    const measure = async (name: string, time?: MetricQuery['time']): Promise<number | null> => {
      const result = await platform.query(time === undefined ? { measures: [name] } : { measures: [name], time });
      const found = result.rows[0]?.[name];
      return typeof found === 'number' ? found : null;
    };
    const split = async (name: string, dimension: string, time?: MetricQuery['time']): Promise<Record<string, number>> => {
      const result = await platform.query(time === undefined ? { measures: [name], dimensions: [dimension] } : { measures: [name], dimensions: [dimension], time });
      const out: Record<string, number> = {};
      for (const row of result.rows) {
        const found = row[name];
        if (typeof found === 'number') out[String(row[dimension])] = found;
      }
      return out;
    };
    const runTo = async (day: string, faults: Record<string, Fault[]> = {}): Promise<RunReport[]> => {
      const reports: RunReport[] = [];
      while (platform.today < day) {
        const next = addDays(platform.today, 1);
        reports.push(await platform.advance(faults[next] ?? []));
      }
      return reports;
    };
    const agent = (): AgentContext => ({
      engine,
      project: loaded,
      profile: platform.profile(),
      today: platform.today,
      planner: keywordPlanner,
      search: knowledgeIndex(loaded.knowledge),
    });
    return { engine, platform, project: loaded, scale, report, ms, rows, value, measure, split, runTo, agent, close: () => engine.close() };
  } catch (error) {
    await engine.close();
    throw error;
  }
}

/** True when a figure is within a share of the figure it should be near: near(75.2, 72, 0.08). */
export function near(actual: number, expected: number, share: number): boolean {
  return Math.abs(actual - expected) <= Math.abs(expected) * share;
}

export const Q2 = { from: '2026-04-01', to: '2026-06-30' };
export const Q3 = { from: '2026-07-01', to: '2026-09-30' };

/**
 * `~/.kvali/config.json`: the settings the editor extension, the CLI and the Claude Code plugin
 * share (phone notifications, automatic plans, daily token limits).
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { normalizeBudgets, type Budgets } from './budget.ts';
import { samePath } from './format.ts';
import { writeFileSafely } from './util/files.ts';

export const kvaliConfigFile = (home: string): string => path.join(home, '.kvali', 'config.json');

/** The whole file; empty when there is none yet or it cannot be read. */
export async function readKvaliConfig(home: string): Promise<Record<string, unknown>> {
  try {
    const all = JSON.parse(await fsp.readFile(kvaliConfigFile(home), 'utf8')) as unknown;
    return all && typeof all === 'object' && !Array.isArray(all) ? (all as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Changes the file, keeping whatever `change` leaves alone; nothing is written when it returns
 * `false`. The file is the owner's alone: it may hold an access token.
 */
export async function updateKvaliConfig(home: string, change: (all: Record<string, unknown>) => boolean | void): Promise<void> {
  const all = await readKvaliConfig(home);
  if (change(all) === false) return;
  const file = kvaliConfigFile(home);
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFileSafely(file, `${JSON.stringify(all, null, 2)}\n`, 0o600);
}

/** Sets one top-level option (read by the CLI and the Claude Code plugin), keeping the rest. */
export async function setKvaliOption(home: string, key: 'autoPlan', value: boolean): Promise<void> {
  await updateKvaliConfig(home, (all) => {
    if (all[key] === value) return false;
    all[key] = value;
  });
}

/** Sets the daily token limit of the project in `folder`, or removes it with `undefined`. */
export async function setBudget(home: string, folder: string, tokens: number | undefined): Promise<void> {
  await updateKvaliConfig(home, (all) => {
    const budgets = normalizeBudgets(all.budgets);
    for (const p of Object.keys(budgets)) if (samePath(p, folder)) delete budgets[p];
    if (tokens !== undefined) budgets[folder] = tokens;
    if (Object.keys(budgets).length) all.budgets = budgets;
    else delete all.budgets;
  });
}

/** The daily token limits, read again whenever the file changes: any window or the CLI may set one. */
export class BudgetFile {
  private budgets: Budgets = {};
  private stamp = '';
  private readonly home: string;

  constructor(home: string) {
    this.home = home;
  }

  async read(): Promise<Budgets> {
    const st = await fsp.stat(kvaliConfigFile(this.home)).catch(() => undefined);
    const stamp = st ? `${st.mtimeMs}|${st.size}|${st.ino}` : '';
    if (stamp !== this.stamp) {
      this.stamp = stamp;
      this.budgets = st ? normalizeBudgets((await readKvaliConfig(this.home)).budgets) : {};
    }
    return this.budgets;
  }
}

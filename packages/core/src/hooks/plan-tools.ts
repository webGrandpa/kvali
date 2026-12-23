/**
 * The plan tools of Codex, Qwen Code and Gemini CLI. A plan is what becomes Kvali's progress bar, and
 * each of these agents keeps none unless a setting turns its tool on:
 *
 * - Codex, since 0.152 (September 2026): `[tools.update_plan] enabled = true` in `~/.codex/config.toml`.
 *   Older versions have the tool on and pass over the lines.
 * - Qwen Code: `tools.todoWrite.enabled` in `~/.qwen/settings.json` (Qwen Code 0.31).
 * - Gemini CLI: `experimental.taskTracker` in `~/.gemini/settings.json`. Its other tool, `write_todos`,
 *   is for Gemini 2 models only (Gemini CLI 0.74): Gemini 3 models get none but this one. It is an
 *   experiment with rough edges (two updates at once can trip over each other), so "Turn on" leaves
 *   it alone; the card of a session without a plan offers it.
 *
 * Each tells its model itself when to keep a plan, and reads the setting when a session starts. A
 * value the person set, on or off, is never changed; what Kvali turned on, it can turn off again.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { tomlEntries, type TomlEntry } from '../util/toml.ts';
import { isRecord, readSettingsFile, restoreSettingsFile, restoreSettingsText, writeSettingsFile, writeSettingsText, type Json } from './settings-file.ts';

export type PlanToolAgent = 'codex' | 'gemini-cli' | 'qwen-code';

type Env = Record<string, string | undefined>;

export const qwenHome = (home: string, env: Env = {}): string => env.QWEN_HOME || path.join(home, '.qwen');

interface Switch {
  file(home: string, env: Env): string;
  /** The way to the setting in a JSON file; Codex's config is TOML. */
  keys?: readonly string[];
}

const SWITCHES: Record<PlanToolAgent, Switch> = {
  codex: { file: (home, env) => path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml') },
  'qwen-code': { file: (home, env) => path.join(qwenHome(home, env), 'settings.json'), keys: ['tools', 'todoWrite', 'enabled'] },
  'gemini-cli': { file: (home, env) => path.join(env.GEMINI_CLI_HOME || home, '.gemini', 'settings.json'), keys: ['experimental', 'taskTracker'] },
};

export const planToolFile = (agent: PlanToolAgent, home: string, env: Env = {}): string => SWITCHES[agent].file(home, env);

/** Turns the agent's plan tool on, unless the person has set it one way or the other. Returns whether it did. */
export async function enablePlanTool(agent: PlanToolAgent, home: string, env: Env = {}): Promise<boolean> {
  const { file, keys } = SWITCHES[agent];
  return keys ? switchOn(file(home, env), keys) : addCodexLines(file(home, env));
}

/** Takes Kvali's setting out again. For the JSON files the caller knows that it is Kvali's; in Codex's config a comment says so. */
export async function disablePlanTool(agent: PlanToolAgent, home: string, env: Env = {}): Promise<boolean> {
  const { file, keys } = SWITCHES[agent];
  return keys ? switchOff(file(home, env), keys) : removeCodexLines(file(home, env));
}

/** The agents whose plan tool is not turned on here. A settings file that cannot be read says nothing. */
export async function planToolsOff(home: string, env: Env = {}): Promise<PlanToolAgent[]> {
  const off: PlanToolAgent[] = [];
  for (const agent of Object.keys(SWITCHES) as PlanToolAgent[]) {
    const { file, keys } = SWITCHES[agent];
    try {
      const on = keys ? lookUp((await readSettingsFile(file(home, env))).json, keys) === true : codexSetting(tomlEntries((await readText(file(home, env))) ?? ''));
      if (on === false) off.push(agent);
    } catch {
      // comments in JSON, no permission: not known
    }
  }
  return off;
}

/** Whether Codex's config turns the tool on, whichever way it is written; undefined when it cannot be read. */
function codexSetting(entries: TomlEntry[] | undefined): boolean | undefined {
  if (!entries) return undefined;
  const value = (key: string): string | undefined => entries.find((e) => e.value !== undefined && e.path.join('.') === key)?.value;
  const table = value('tools.update_plan') ?? /\bupdate_plan\s*=\s*(\{[^{}]*\})/.exec(value('tools') ?? '')?.[1];
  return (value('tools.update_plan.enabled') ?? /\benabled\s*=\s*(true|false)\b/.exec(table ?? '')?.[1]) === 'true';
}

/** What stands at `keys`. */
function lookUp(json: Json, keys: readonly string[]): unknown {
  let at: unknown = json;
  for (const k of keys) at = isRecord(at) ? at[k] : undefined;
  return at;
}

async function switchOn(file: string, keys: readonly string[]): Promise<boolean> {
  const { text, json } = await readSettingsFile(file);
  if (lookUp(json, keys) !== undefined) return false;
  const put = (at: Json, [key, ...rest]: readonly string[]): Json => ({ ...at, [key!]: rest.length ? put(isRecord(at[key!]) ? at[key!] : {}, rest) : true });
  await writeSettingsFile(file, text, put(json, keys));
  return true;
}

async function switchOff(file: string, keys: readonly string[]): Promise<boolean> {
  const { json } = await readSettingsFile(file);
  if (lookUp(json, keys) !== true) return false;
  /** Without the setting, and without the objects that held nothing else. */
  const take = (at: Json, [key, ...rest]: readonly string[]): Json => {
    const { [key!]: inner, ...others } = at;
    const left = rest.length ? take(inner as Json, rest) : {};
    return Object.keys(left).length ? { ...at, [key!]: left } : others;
  };
  await restoreSettingsFile(file, take(json, keys));
  return true;
}

const LINES = ['# Added by Kvali: the plan that becomes its progress bar. "Kvali: Turn Off" takes these lines out.', '[tools.update_plan]', 'enabled = true'];
const OURS = new RegExp(`^${LINES.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\r?\\n')}(?:\\r?\\n|$)`, 'm');

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function addCodexLines(file: string): Promise<boolean> {
  const text = await readText(file);
  const entries = tomlEntries(text ?? '');
  if (!entries) throw new Error(`${file} could not be read as TOML, so Kvali will not write to it.`);
  if (entries.some((e) => e.path[0] === 'tools' && e.path[1] === 'update_plan')) return false;
  const tools = entries.find((e) => e.path.length === 1 && e.path[0] === 'tools' && (e.value !== undefined || e.list));
  if (tools) {
    if (/\bupdate_plan\b/.test(tools.value ?? '')) return false;
    // A table written in one piece cannot be added to from outside.
    throw new Error(`${file} sets "tools" in one line. For Codex's plan tool, add this inside its braces: update_plan = { enabled = true }`);
  }
  const eol = text?.includes('\r\n') ? '\r\n' : '\n';
  const before = !text ? '' : text.endsWith('\n') ? text + eol : text + eol + eol;
  await writeSettingsText(file, text, before + LINES.join(eol) + eol);
  return true;
}

/** Takes the lines out when they are as Kvali wrote them. */
async function removeCodexLines(file: string): Promise<boolean> {
  const text = await readText(file);
  const ours = text === undefined ? null : OURS.exec(text);
  if (text === undefined || !ours) return false;
  // A key someone added under Kvali's lines keeps the table.
  const rest = text.slice(ours.index + ours[0].length);
  if (tomlEntries(rest)?.[0]?.value !== undefined) return false;
  await restoreSettingsText(file, text.slice(0, ours.index).replace(/(\r?\n)\r?\n$/, '$1') + rest);
  return true;
}

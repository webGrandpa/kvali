/**
 * Kvali's hooks in Codex and Gemini CLI.
 *
 * Neither writes to its session file that it waits for your yes, so Kvali adds a hook to each
 * (with your consent, see setup.ts), which reports the prompt to the hook hub the moment it opens:
 *
 * - Codex: `PermissionRequest` in `~/.codex/hooks.json`. Codex runs a new hook only after you
 *   trust it once (`/hooks` in Codex); Kvali does not touch that decision.
 * - Gemini CLI: `Notification` in `~/.gemini/settings.json`.
 *
 * Codex has a second one, `PostToolUse` for `update_plan`: its newer models set the plan from a
 * script, which may work it out as it runs, and then only the hook knows what it came to.
 *
 * The hooks only tell: they print nothing and always succeed, so they neither allow nor deny
 * anything. There is no hook for your answer. `ApprovalWatch` takes the prompt as answered once the
 * call it is about has a result, or its command runs.
 */
import path from 'node:path';
import type { AdapterContext } from '../adapter.ts';
import type { Activity, HookStatus } from '../model.ts';
import { readJsonSafe, statSafe } from '../util/fs.ts';
import { DEFAULT_HOOK_PORT, type LiveEvent } from './hub.ts';
import { readSettingsFile, restoreSettingsFile, writeSettingsFile, type Json } from './settings-file.ts';

export type ApprovalAgent = 'codex' | 'gemini-cli';

type Env = Record<string, string | undefined>;

const marker = (agent: ApprovalAgent): string => `/v1/events/${agent}`;
const url = (agent: ApprovalAgent, port: number): string => `http://127.0.0.1:${port}${marker(agent)}`;

/** For `sh`: hands the hook's JSON to the hub, gives up within a second, and never fails. */
function shCommand(agent: ApprovalAgent, port: number): string {
  return `curl -s --noproxy '*' -m 1 --connect-timeout 0.3 -o /dev/null -H 'Content-Type: application/json' --data-binary @- ${url(agent, port)} || true`;
}

/** Codex runs hooks through `cmd.exe` on Windows, Gemini CLI through PowerShell. */
const cmdCommand = (agent: ApprovalAgent, port: number): string =>
  `curl.exe -s --noproxy "*" -m 1 --connect-timeout 0.3 -o NUL -H "Content-Type: application/json" --data-binary @- ${url(agent, port)} & exit /b 0`;
const powershellCommand = (agent: ApprovalAgent, port: number): string =>
  `curl.exe -s --noproxy '*' -m 1 --connect-timeout 0.3 -o NUL -H 'Content-Type: application/json' --data-binary '@-' ${url(agent, port)}; exit 0`;

export function codexHooksPath(home: string, env: Env = {}): string {
  return path.join(env.CODEX_HOME || path.join(home, '.codex'), 'hooks.json');
}

export function geminiSettingsPath(home: string, env: Env = {}): string {
  return path.join(env.GEMINI_CLI_HOME || home, '.gemini', 'settings.json');
}

interface Target {
  file: string;
  /** What Kvali adds, by the event it goes under. */
  groups: Record<string, Json>;
}

function target(agent: ApprovalAgent, home: string, env: Env, port: number, platform: string): Target {
  if (agent === 'codex') {
    // Seconds. `commandWindows` is used instead of `command` on Windows.
    const hooks = [{ type: 'command', command: shCommand(agent, port), commandWindows: cmdCommand(agent, port), timeout: 5 }];
    return {
      file: codexHooksPath(home, env),
      groups: { PermissionRequest: { hooks }, PostToolUse: { matcher: '^update_plan$', hooks } },
    };
  }
  // Milliseconds.
  const hook = { name: 'kvali', type: 'command', command: platform === 'win32' ? powershellCommand(agent, port) : shCommand(agent, port), timeout: 5_000, description: 'Tells Kvali that Gemini CLI waits for your approval' };
  return { file: geminiSettingsPath(home, env), groups: { Notification: { hooks: [hook] } } };
}

const isOurs = (agent: ApprovalAgent) => (group: any): boolean =>
  Array.isArray(group?.hooks) && group.hooks.some((h: any) => typeof h?.command === 'string' && h.command.includes(marker(agent)));

function without(settings: Json, agent: ApprovalAgent): Json {
  const next: Json = { ...settings };
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) return next;
  const hooks: Json = {};
  for (const [event, groups] of Object.entries(next.hooks)) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept = groups.filter((g) => !isOurs(agent)(g));
    if (kept.length || !groups.length) hooks[event] = kept;
  }
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

export async function approvalHookStatus(agent: ApprovalAgent, home: string, env: Env = {}, port = DEFAULT_HOOK_PORT, platform: string = process.platform): Promise<HookStatus> {
  const t = target(agent, home, env, port, platform);
  const { json } = await readSettingsFile(t.file).catch(() => ({ json: {} as Json }));
  const ours: Record<string, unknown[]> = {};
  for (const [event, groups] of Object.entries(json.hooks ?? {})) {
    const mine = Array.isArray(groups) ? groups.filter(isOurs(agent)) : [];
    if (mine.length) ours[event] = mine;
  }
  if (!Object.keys(ours).length) return 'not-installed';
  const same = Object.keys(ours).length === Object.keys(t.groups).length && Object.entries(t.groups).every(([event, g]) => JSON.stringify(ours[event]) === JSON.stringify([g]));
  return same ? 'installed' : 'outdated';
}

/**
 * Adds the hooks, or brings them up to date. Ones that are there as they should be are left alone:
 * Codex asks you to trust a hook again whenever it changes.
 */
export async function installApprovalHook(agent: ApprovalAgent, home: string, env: Env = {}, port = DEFAULT_HOOK_PORT, platform: string = process.platform): Promise<{ file: string; changed: boolean }> {
  const t = target(agent, home, env, port, platform);
  if ((await approvalHookStatus(agent, home, env, port, platform)) === 'installed') return { file: t.file, changed: false };
  const { text, json } = await readSettingsFile(t.file);
  const next = without(json, agent);
  next.hooks = next.hooks && typeof next.hooks === 'object' && !Array.isArray(next.hooks) ? { ...next.hooks } : {};
  for (const [event, group] of Object.entries(t.groups)) next.hooks[event] = [...(Array.isArray(next.hooks[event]) ? next.hooks[event] : []), group];
  await writeSettingsFile(t.file, text, next);
  return { file: t.file, changed: true };
}

/** Takes the hooks out again, and Kvali's copy of the file with them. */
export async function removeApprovalHook(agent: ApprovalAgent, home: string, env: Env = {}): Promise<{ file: string; changed: boolean }> {
  const file = agent === 'codex' ? codexHooksPath(home, env) : geminiSettingsPath(home, env);
  const { json } = await readSettingsFile(file);
  if (!Object.values(json.hooks ?? {}).some((g) => Array.isArray(g) && g.some(isOurs(agent)))) return { file, changed: false };
  await restoreSettingsFile(file, without(json, agent));
  return { file, changed: true };
}

/** The plan a session's hook reported last, when there is a new one. */
export class PlanWatch {
  private mtimeMs = -1;

  async read(ctx: AdapterContext, id: string): Promise<{ at: number; steps: { step: string; status: string }[] } | undefined> {
    if (!isSessionId(id)) return undefined;
    const file = path.join(ctx.liveDir, 'codex', `${id}.plan.json`);
    const st = await statSafe(file);
    if (!st || st.mtimeMs === this.mtimeMs) return undefined;
    const ev = await readJsonSafe<LiveEvent>(file, 256 << 10);
    if (!ev || typeof ev.at !== 'number' || !Array.isArray(ev.plan)) return undefined; // half written: the next poll reads it
    this.mtimeMs = st.mtimeMs;
    return { at: ev.at, steps: ev.plan };
  }
}

const isSessionId = (id: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id) && !id.includes('..');

/** Whether an event says that an approval prompt opened. */
export function isApprovalPrompt(ev: Pick<LiveEvent, 'event' | 'notificationType'>): boolean {
  return ev.event === 'PermissionRequest' || (ev.event === 'Notification' && ev.notificationType === 'ToolPermission');
}

/** "Shell", "edit files", "github: create_issue": what is asked for, without its content. */
function approvalLabel(tool: string | undefined, act: Activity | undefined): string {
  if (tool === 'Bash' || act?.kind === 'command') return 'Shell';
  if (tool === 'apply_patch' || tool === 'edit') return 'edit files';
  const mcp = tool ? /^mcp__(.+?)__(.+)$/.exec(tool) : null;
  return mcp ? `${mcp[1]}: ${mcp[2]}` : (act?.label ?? tool ?? 'a tool');
}

export interface ApprovalWait {
  label: string;
  act?: Activity;
}

/** One session's approval prompt, from its hook's last report until something shows it was answered. */
export class ApprovalWatch {
  private readonly agent: ApprovalAgent;
  private mtimeMs = -1;
  private prompt: { at: number; tool?: string; call?: string; answered: boolean } | undefined;

  constructor(agent: ApprovalAgent) {
    this.agent = agent;
  }

  /** The prompt's time, while it is open as far as Kvali knows. */
  get openSince(): number | undefined {
    return this.prompt && !this.prompt.answered ? this.prompt.at : undefined;
  }

  /** Reads the session's last hook event, when there is a new one. */
  async read(ctx: AdapterContext, id: string): Promise<void> {
    if (!isSessionId(id)) return;
    const file = path.join(ctx.liveDir, this.agent, `${id}.json`);
    const st = await statSafe(file);
    if (!st || st.mtimeMs === this.mtimeMs) return;
    const ev = await readJsonSafe<LiveEvent>(file, 64 << 10);
    if (!ev || typeof ev.at !== 'number') return; // half written: the next poll reads it
    this.mtimeMs = st.mtimeMs;
    if (isApprovalPrompt(ev)) {
      if (ev.at !== this.prompt?.at) this.prompt = { at: ev.at, tool: typeof ev.toolName === 'string' ? ev.toolName : undefined, answered: false };
    } else if (this.prompt && ev.at > this.prompt.at) this.prompt.answered = true;
  }

  /**
   * What the open prompt asks for, or undefined when there is none. `open`: the calls that have
   * no result yet; `lastRecordAt`: the newest record of the session.
   */
  async waiting(ctx: AdapterContext, open: ReadonlyMap<string, Activity>, lastRecordAt: number): Promise<ApprovalWait | undefined> {
    const p = this.prompt;
    if (!p || p.answered) return undefined;
    if (p.call === undefined) {
      // The call it is about: the newest one asked for by then (it is written a moment before the prompt).
      const asked = [...open].filter(([, a]) => a.startedAt <= p.at + 2_000).pop();
      if (asked) p.call = asked[0];
      else if (lastRecordAt > p.at + 1_000) p.answered = true;
    } else if (!open.has(p.call)) p.answered = true;
    const act = p.call !== undefined ? open.get(p.call) : undefined;
    // Approved, a long command says nothing until it ends; but it runs.
    if (!p.answered && act?.kind === 'command' && (await ctx.running.has(act.detail, p.at, ctx.now()))) p.answered = true;
    return p.answered ? undefined : { label: approvalLabel(p.tool, act), act };
  }
}

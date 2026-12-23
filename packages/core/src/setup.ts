/**
 * One-step setup shared by the editor extension and the CLI.
 *
 * "Turn on" means:
 *   - Claude Code: Kvali's plugin (live pane, exact status, alerts, automatic plans), added with
 *     Claude Code's own plugin command; Kvali's hooks beside it (for a Claude Code that cannot load
 *     plugins); and, with automatic plans on, Claude Code's task-list tools, which it does not give
 *     current models unless asked
 *   - Codex: a short planning rule in ~/.codex/AGENTS.md; its plan tool, off by default since Codex
 *     0.152, turned on in ~/.codex/config.toml; and hooks in ~/.codex/hooks.json that tell Kvali
 *     when Codex asks for an approval and what its plan is (Codex runs them once you trust them)
 *   - Gemini CLI / Antigravity: the same rule in ~/.gemini/GEMINI.md; for Gemini CLI, a hook in
 *     ~/.gemini/settings.json that tells Kvali when it asks for an approval
 *   - Qwen Code: its to-do tool, off by default, turned on in ~/.qwen/settings.json
 * Everything is marked, idempotent and removed again by `removeSetup` (the extension
 * runs it automatically when it is uninstalled).
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { installApprovalHook, removeApprovalHook, type ApprovalAgent } from './hooks/approvals.ts';
import { disablePlanTool, enablePlanTool, qwenHome, type PlanToolAgent } from './hooks/plan-tools.ts';
import { claudeSettingsPath, disableClaudeTodoTools, enableClaudeTodoTools, installClaudeHooks, uninstallClaudeHooks } from './hooks/claude-install.ts';
import {
  claudeExtensionDirs,
  claudePluginEnabled,
  findClaudeBinary,
  installClaudePlugin,
  kvaliPluginDir,
  readKvaliState,
  removeClaudePlugin,
  syncClaudePlugin,
  writeKvaliState,
} from './hooks/claude-plugin.ts';
import { DEFAULT_HOOK_PORT } from './hooks/hub.ts';
import { addGlobalPlanRule, removeGlobalPlanRule, type InstructionTarget } from './protocol.ts';

export interface DetectedAgents {
  claude: boolean;
  codex: boolean;
  gemini: boolean;
  /** Gemini CLI itself has run here; its folder alone can be Antigravity's. */
  geminiCli: boolean;
  antigravity: boolean;
  qwen: boolean;
}

type Env = Record<string, string | undefined>;

async function isDir(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export async function detectAgents(home: string, env: Env = {}): Promise<DetectedAgents> {
  const claudeDir = env.CLAUDE_CONFIG_DIR?.split(',')[0]?.trim() || path.join(home, '.claude');
  const [claude, codex, gemini, geminiCli, ag1, ag2, qwen] = await Promise.all([
    isDir(claudeDir),
    isDir(env.CODEX_HOME || path.join(home, '.codex')),
    isDir(path.join(home, '.gemini')),
    isDir(path.join(env.GEMINI_CLI_HOME || home, '.gemini', 'tmp')),
    isDir(path.join(home, '.gemini', 'antigravity')),
    isDir(path.join(home, '.gemini', 'antigravity-ide')),
    isDir(qwenHome(home, env)),
  ]);
  return { claude, codex, gemini, geminiCli, antigravity: ag1 || ag2, qwen };
}

export function detectedLabels(d: DetectedAgents): string[] {
  const gemini = d.geminiCli || (d.gemini && !d.antigravity);
  return [d.claude && 'Claude Code', d.codex && 'Codex', gemini && 'Gemini CLI', d.antigravity && 'Antigravity', d.qwen && 'Qwen Code'].filter((x): x is string => !!x);
}

/** Human-readable list of what `applySetup` changes, for consent screens. */
export function setupChanges(d: DetectedAgents): string[] {
  const out: string[] = [];
  if (d.claude) out.push("Claude Code: the Kvali plugin (live progress pane, exact status, alerts, automatic plans), added with Claude Code's own plugin command, and its task-list tools turned on in ~/.claude/settings.json (current Claude models do not get them unless asked)");
  if (d.codex) out.push('Codex: a planning rule in ~/.codex/AGENTS.md; its plan tool, off by default since Codex 0.152, turned on in ~/.codex/config.toml; and hooks in ~/.codex/hooks.json that tell Kvali its plan and when it asks for your approval (Codex asks you once to trust them)');
  if (d.gemini) {
    const hook = d.geminiCli ? ', and a hook in ~/.gemini/settings.json that tells Kvali when Gemini CLI asks for your approval' : '';
    out.push(`${d.antigravity ? 'Antigravity / Gemini CLI' : 'Gemini CLI'}: a planning rule in ~/.gemini/GEMINI.md${hook}`);
  }
  if (d.qwen) out.push('Qwen Code: its to-do tool, which is off by default, turned on in ~/.qwen/settings.json (tools.todoWrite), so that it keeps a plan');
  return out;
}

/** One entry Kvali adds to an agent's own settings. */
export interface Extra {
  agent: ApprovalAgent | PlanToolAgent;
  label: string;
  /** Hooks that tell Kvali what the agent's session file does not, or the agent's plan tool turned on. */
  what: 'hooks' | 'plan';
  /** The settings file, as people write it. */
  file: string;
}

/** What Kvali adds to the settings of the agents found here. */
export function extrasFor(d: DetectedAgents): Extra[] {
  const out: Extra[] = [];
  if (d.codex) {
    out.push({ agent: 'codex', label: 'Codex', what: 'plan', file: '~/.codex/config.toml' });
    out.push({ agent: 'codex', label: 'Codex', what: 'hooks', file: '~/.codex/hooks.json' });
  }
  if (d.geminiCli) out.push({ agent: 'gemini-cli', label: 'Gemini CLI', what: 'hooks', file: '~/.gemini/settings.json' });
  if (d.qwen) out.push({ agent: 'qwen-code', label: 'Qwen Code', what: 'plan', file: '~/.qwen/settings.json' });
  return out;
}

/**
 * The one-time question to someone who turned Kvali on before it added these: what they are for,
 * and where they go. Undefined when none of the agents is here.
 */
export function extrasQuestion(d: DetectedAgents): string | undefined {
  const extras = extrasFor(d);
  const list = (xs: string[], word: string): string => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} ${word} ${xs[xs.length - 1]}` : (xs[0] ?? ''));
  const plan = extras.filter((x) => x.what === 'plan');
  const hooks = extras.filter((x) => x.what === 'hooks');
  const parts: string[] = [];
  if (plan.length) {
    const tool = plan.length > 1 ? 'their plan tools, off by default, are' : 'its plan tool, off by default, is';
    parts.push(`${list(plan.map((x) => x.label), 'and')} can keep a plan, which becomes the progress bar (${tool} turned on in ${list(plan.map((x) => x.file), 'and')})`);
  }
  if (hooks.length) parts.push(`Kvali can tell you the moment ${list(hooks.map((x) => x.label), 'or')} waits for your approval (with small hooks in ${list(hooks.map((x) => x.file), 'and')})`);
  return parts.length ? `New in Kvali: ${parts.join(', and ')}. "Kvali: Turn Off" undoes it.` : undefined;
}

export interface ExtrasResult {
  /** Added or brought up to date now. */
  changed: Extra[];
  /** Left out, and why. */
  failed: (Extra & { reason: string })[];
}

/**
 * Adds these entries to the settings of the agents found here, and notes that the person wants them.
 * `asked`: they say so now. Otherwise a plan tool that Kvali turned on before, and that is not on any
 * more, was taken out by hand, and stays out.
 */
export async function applyExtras(home: string, env: Env, port: number, d: DetectedAgents, opts: { autoPlan?: boolean; asked?: boolean } = {}): Promise<ExtrasResult> {
  const out: ExtrasResult = { changed: [], failed: [] };
  const { planTools = [] } = await readKvaliState(home);
  for (const extra of extrasFor(d)) {
    try {
      let changed = false;
      if (extra.what === 'hooks') changed = (await installApprovalHook(extra.agent as ApprovalAgent, home, env, port)).changed;
      else if (opts.autoPlan === false) await undoPlanTool(extra.agent, home, env);
      else if (opts.asked || !planTools.includes(extra.agent)) changed = await turnOnPlanTool(extra.agent, home, env);
      if (changed) out.changed.push(extra);
    } catch (err) {
      out.failed.push({ ...extra, reason: (err as Error).message });
    }
  }
  if (!(await readKvaliState(home)).extras) await writeKvaliState(home, { extras: true });
  return out;
}

/** Turns an agent's plan tool on and notes that Kvali did, so that "Turn off" undoes it. Returns whether it was off. */
export async function turnOnPlanTool(agent: PlanToolAgent, home: string, env: Env): Promise<boolean> {
  if (!(await enablePlanTool(agent, home, env))) return false;
  const { planTools = [] } = await readKvaliState(home);
  await writeKvaliState(home, { planTools: [...planTools.filter((a) => a !== agent), agent] });
  return true;
}

/** Turns an agent's plan tool off again, when Kvali turned it on. In Codex's config a comment says that it did. */
async function undoPlanTool(agent: PlanToolAgent, home: string, env: Env): Promise<void> {
  const { planTools = [] } = await readKvaliState(home);
  if (agent !== 'codex' && !planTools.includes(agent)) return;
  await disablePlanTool(agent, home, env);
  if (!planTools.includes(agent)) return;
  const left = planTools.filter((a) => a !== agent);
  await writeKvaliState(home, { planTools: left.length ? left : undefined });
}

export interface SetupOptions {
  /** The Claude Code plugin folder that ships with this Kvali. Without it Claude Code gets hooks. */
  pluginDir?: string;
  /** Claude Code editor extension folders the editor knows (its `claude` command lives inside). */
  claudeExtensionDirs?: readonly string[];
  /** Automatic plans (`kvali.autoPlan`); on unless set to false. They need Claude Code's task-list tools. */
  autoPlan?: boolean;
  /**
   * What Kvali adds to other agents' settings (see `extrasFor`): `true` when the person agrees to
   * it now. Without it, only a setup that has it already is kept up to date.
   */
  extras?: boolean;
}

export interface SetupResult {
  /** How Claude Code is connected. */
  claude?: 'plugin' | 'hooks';
  /** Why Claude Code got hooks instead of the plugin. */
  claudeNote?: string;
  /** What was added to other agents' settings, when it is wanted. */
  extras?: ExtrasResult;
}

async function setupClaudePlugin(home: string, env: Env, opts: SetupOptions): Promise<{ ok: boolean; note?: string }> {
  try {
    await syncClaudePlugin(opts.pluginDir!, home);
    // Already enabled: Claude Code reads the folder in place, so the sync above was the update.
    if (await claudePluginEnabled(claudeSettingsPath(home, env))) return { ok: true };
    const bin = await findClaudeBinary({ home, env, extensionDirs: [...(opts.claudeExtensionDirs ?? []), ...(await claudeExtensionDirs(home))] });
    if (!bin) return { ok: false, note: "Claude Code's command was not found" };
    const r = await installClaudePlugin(bin, kvaliPluginDir(home), env);
    if (!r.ok) return { ok: false, note: r.error };
    await writeKvaliState(home, { claudePlugin: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, note: (err as Error).message };
  }
}

export async function applySetup(home: string, env: Env = {}, port = DEFAULT_HOOK_PORT, d?: DetectedAgents, opts: SetupOptions = {}): Promise<SetupResult> {
  const agents = d ?? (await detectAgents(home, env));
  const result: SetupResult = {};
  if (agents.claude) {
    const settings = claudeSettingsPath(home, env);
    const plugin = opts.pluginDir ? await setupClaudePlugin(home, env, opts) : { ok: false, note: undefined };
    if (plugin.ok) {
      // Kvali's hooks stay beside the plugin: a Claude Code that cannot load the plugin (an older
      // one in another editor, which reads the same settings) still reports through them and gets
      // the plan request. Where the plugin runs, Kvali hears only the plugin: the hub's reply and
      // the session's status give way to it, so nothing is reported twice.
      await installClaudeHooks(settings, port);
      result.claude = 'plugin';
    } else {
      await installClaudeHooks(settings, port);
      result.claude = 'hooks';
      result.claudeNote = plugin.note;
    }
    // A plan is what becomes the progress bar, and Claude needs its task-list tools to keep one.
    if (opts.autoPlan === false) await disableClaudeTodoTools(settings, home);
    else await enableClaudeTodoTools(settings, home);
  }
  const only: InstructionTarget[] = [];
  if (agents.codex) only.push('codex');
  if (agents.gemini) only.push('gemini');
  if (only.length) await addGlobalPlanRule(home, env, only);
  if (opts.extras ?? (await readKvaliState(home)).extras) result.extras = await applyExtras(home, env, port, agents, { autoPlan: opts.autoPlan, asked: opts.extras });
  return result;
}

export async function removeSetup(home: string, env: Env = {}, opts: Pick<SetupOptions, 'claudeExtensionDirs'> = {}): Promise<void> {
  const settings = claudeSettingsPath(home, env);
  const bin = await findClaudeBinary({ home, env, extensionDirs: [...(opts.claudeExtensionDirs ?? []), ...(await claudeExtensionDirs(home))] }).catch(() => undefined);
  await removeClaudePlugin({ home, env, settingsFile: settings, bin }).catch(() => undefined);
  await uninstallClaudeHooks(settings).catch(() => undefined);
  await disableClaudeTodoTools(settings, home).catch(() => undefined);
  await removeGlobalPlanRule(home, env).catch(() => undefined);
  for (const agent of ['codex', 'gemini-cli'] as const) await removeApprovalHook(agent, home, env).catch(() => undefined);
  for (const agent of ['codex', 'gemini-cli', 'qwen-code'] as const) await undoPlanTool(agent, home, env).catch(() => undefined);
  if ((await readKvaliState(home)).extras !== undefined) await writeKvaliState(home, { extras: undefined });
}

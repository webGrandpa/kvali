/**
 * The normalized data model every adapter produces.
 *
 * Adapters translate an agent's own files (transcripts, plans, logs) into
 * `AgentSession` objects. Frontends (VS Code extension, CLI) only ever see this
 * model, so supporting a new agent never requires UI changes.
 */

import type { AgentLimits } from './limits.ts';

export type AgentId =
  | 'claude-code'
  | 'codex'
  | 'gemini-cli'
  | 'qwen-code'
  | 'antigravity'
  | 'cursor'
  | 'aider'
  | 'cline'
  | 'roo-code'
  | 'kilo-code'
  | 'opencode'
  | 'copilot'
  | 'progress-file'
  | (string & {});

/**
 * - `working`  the agent is generating or running a tool
 * - `waiting`  the agent is blocked on you (permission prompt, question)
 * - `idle`     the turn finished; the agent waits for your next prompt
 * - `done`     idle, and every task in its plan is completed
 * - `error`    the last turn ended with an error
 * - `stale`    looked busy, but nothing was written for a long time
 */
export type SessionStatus = 'working' | 'waiting' | 'idle' | 'done' | 'error' | 'stale';

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'blocked';

export interface TaskItem {
  id: string;
  title: string;
  /** Present-continuous label, e.g. "Running tests" (Claude Code `activeForm`). */
  activeTitle?: string;
  status: TaskStatus;
  /** Nesting level for markdown checklists (0 = top level). */
  depth?: number;
  /** Section heading the task belongs to, e.g. "Phase 2: API". */
  group?: string;
}

export interface TokenUsage {
  /** Input tokens that were not served from cache. */
  input: number;
  /** Output tokens, including reasoning/thinking tokens. */
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Reasoning/thinking tokens (a subset of `output`), when reported. */
  reasoning?: number;
}

export interface RateLimitWindow {
  /** Human label, e.g. "5h" or "Weekly". */
  label: string;
  /** 0–100. */
  usedPercent: number;
  /** Epoch milliseconds. */
  resetsAt?: number;
  windowMinutes?: number;
  /** When this reading was taken (epoch ms). */
  at?: number;
  /** At the pace of the last hour, when the window is used up, if that comes before it resets. */
  runsOutAt?: number;
}

export interface Activity {
  kind: 'tool' | 'command' | 'thinking' | 'message' | 'subagent' | 'other';
  /** Short label, e.g. "Bash", "Edit", "Running pnpm test". */
  label: string;
  /** Extra detail, e.g. the command line or file path. */
  detail?: string;
  /** Epoch milliseconds. */
  startedAt: number;
  /** When the action finished; undefined while it runs. */
  endedAt?: number;
}

/** A subagent the session started: what it was asked to do and how it went. */
export interface SubagentRun {
  /** What it was asked to do, in the agent's words ("Review the auth module"). */
  label: string;
  /** Its kind: "Explore", "general-purpose", a custom agent's name. */
  type?: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  /** It ran in the background while the session went on. */
  background?: boolean;
  startedAt: number;
  endedAt?: number;
  tokens?: number;
  toolUses?: number;
}

export interface SessionGoal {
  /** The condition, as set with `/goal` ("all tests in test/auth pass"). */
  condition: string;
  /** `active` while the session works toward it; `met` or `failed` once a check decided. */
  state: 'active' | 'met' | 'failed';
  /** The check's last word on it: why it is not met yet, why it was met, or why it can't be. */
  reason?: string;
  /** Checks so far. */
  checks?: number;
  /** When it was set, and when the last check spoke. */
  setAt: number;
  at: number;
}

export interface DailyUsage {
  tokens: number;
  costUsd: number;
  /** How long the agent worked that day: the stretches between its own records, pauses left out. */
  activeMs?: number;
  /** Plan steps it finished that day. */
  tasksDone?: number;
}

export type AgentHost = 'terminal' | 'editor' | 'app';

export type PulsePhase = 'requesting' | 'thinking' | 'writing' | 'tool-input' | 'running' | 'needs-you' | 'stalled' | 'gone';

export interface AgentSession {
  /** Globally unique: `${agent}:${id}`. */
  key: string;
  agent: AgentId;
  agentLabel: string;
  id: string;
  title: string;
  /**
   * The title is the first line of the person's first message, because the agent gave the
   * session no title of its own. Shown on this computer only: it never goes to the phone.
   */
  titleFromPrompt?: boolean;
  /** Absolute path of the project (git root of the agent's working directory) the session belongs to. */
  projectPath?: string;
  /** The directory the agent was started in, when it differs from `projectPath` (used to resume sessions). */
  cwd?: string;
  model?: string;
  /** Version of the agent that wrote the session, when recorded (helps diagnose format changes). */
  agentVersion?: string;
  /**
   * Where the agent runs, as far as its files tell: `terminal` (a command-line agent), `editor`
   * (an editor extension's panel) or `app` (another program, a script). Kvali uses it, and `pid`,
   * to take you to the agent.
   */
  host?: AgentHost;
  /** The session ran in an editor extension's panel at some point (Claude Code for VS Code), even if a terminal took it up since: it can open there again. */
  ranInEditor?: boolean;
  /** The agent's process, when its files name it. */
  pid?: number;
  status: SessionStatus;
  /** Why the session is in its status, e.g. "Needs approval: Bash". */
  statusDetail?: string;
  /** Epoch milliseconds. */
  startedAt: number;
  /** Epoch milliseconds of the last observed activity. */
  updatedAt: number;
  tasks: TaskItem[];
  activity?: Activity;
  /** The current (or last) turn: tool calls since the user's last prompt. A progress signal even without a plan. */
  turn?: { steps: number; startedAt: number };
  /** The task in progress: when it started, actions taken on it, and the plan's typical task duration. */
  current?: { taskId: string; startedAt: number; steps: number; typicalMs?: number };
  /** The agent's latest actions, newest first. */
  recent?: Activity[];
  /**
   * The agent goes in circles: the same action failed this many times in a row, with the same
   * error each time (or many failures whatever their errors). `tokens`: spent since it began.
   */
  loop?: { label: string; detail?: string; count: number; sameError: boolean; since: number; tokens?: number };
  /** Set while the agent reports an API or connection problem, e.g. while retrying. */
  trouble?: { message: string; at: number; attempt?: number; maxAttempts?: number };
  /**
   * The last turn ended on a plan's usage limit ("5-hour limit", "weekly limit", "Fable limit"):
   * the session waits for it to reset. Cleared once the agent works again.
   */
  limitStop?: { at: number; limit: string; resetsAt?: number };
  /**
   * Exact liveness reported from inside the agent by Kvali's Claude Code plugin: what the
   * model's stream and tools are doing right now. `gone` means the agent was working and
   * its heartbeat stopped, so it was closed or froze.
   */
  pulse?: { phase: PulsePhase; since: number; at: number; label?: string; detail?: string; lastDataAt?: number };
  /** Kvali's Claude Code plugin sends this session's phone notifications itself. */
  pushedByPlugin?: boolean;
  /** `undefined` means the agent does not expose token usage locally. */
  tokens?: TokenUsage;
  /** Estimated cost at API list prices. `undefined` when pricing is unknown. */
  costUsd?: number;
  /** Usage bucketed by local calendar day (`YYYY-MM-DD`). */
  daily?: Record<string, DailyUsage>;
  context?: { used: number; window?: number };
  rateLimits?: RateLimitWindow[];
  /** Number of subagents that were active recently. */
  activeSubagents?: number;
  /**
   * The subagents of the person's latest request, and any still at work from before: oldest
   * first, at most the last few (`more` says how many earlier ones are left out).
   */
  subagents?: { runs: SubagentRun[]; more: number };
  /**
   * The condition the session works toward (Claude Code's `/goal`): the agent goes on until a
   * check finds it met. A met or failed goal shows until the person's next request.
   */
  goal?: SessionGoal;
  turns?: number;
  /** Files the session was read from (for "open transcript"). */
  sources: string[];
}

/** A project's daily token limit and what its agents used of it today (see budget.ts). */
export interface BudgetUse {
  /** The project's folder. */
  path: string;
  /** Tokens a day, as the person chose. */
  limit: number;
  /** Tokens used today in that folder. */
  used: number;
  /** Which day that is, in local time: `YYYY-MM-DD`. */
  day: string;
}

export interface Snapshot {
  generatedAt: number;
  sessions: AgentSession[];
  /** Plan limits, account-wide, per agent that reports them (Claude Code through Kvali's plugin, Codex). */
  limits?: AgentLimits[];
  /** The projects with a daily token limit. */
  budgets?: BudgetUse[];
  /** Per-agent errors, surfaced in the UI instead of crashing it. */
  errors: { agent: AgentId; message: string }[];
  /**
   * Agents that keep writing into their folders while Kvali shows none of their sessions: a sign
   * that it misses them, so the panel offers "Can't see your agent?".
   */
  unseen?: { agent: AgentId; label: string }[];
}

/** One place an agent's sessions are looked for: whether it exists, and when it was last written. */
export interface AgentPlace {
  path: string;
  exists: boolean;
  /** When the newest file in it (a few folders deep) was written. */
  newestMs?: number;
  /** Kvali watches it, so a change shows at once. */
  watched: boolean;
}

/** What "Can't see your agent?" finds for one agent. */
export interface AgentCheck {
  agent: AgentId;
  label: string;
  /** Turned off in `kvali.agents.disabled`. */
  disabled: boolean;
  /** Its sessions Kvali shows now. */
  sessions: number;
  places: AgentPlace[];
}

/** Whether Kvali's hooks are present in an agent's settings. */
export type HookStatus = 'installed' | 'outdated' | 'not-installed';

export interface Progress {
  done: number;
  inProgress: number;
  total: number;
  /** 0–100, or `undefined` when the session has no plan. */
  percent?: number;
}

export function totalTokens(t: TokenUsage | undefined): number {
  if (!t) return 0;
  return t.input + t.output + t.cacheRead + t.cacheWrite;
}

export function progressOf(tasks: readonly TaskItem[]): Progress {
  let done = 0;
  let inProgress = 0;
  let total = 0;
  for (const t of tasks) {
    if (t.status === 'cancelled') continue;
    total += 1;
    if (t.status === 'completed') done += 1;
    else if (t.status === 'in_progress') inProgress += 1;
  }
  return { done, inProgress, total, percent: total ? Math.round((done / total) * 100) : undefined };
}

export function currentTask(tasks: readonly TaskItem[]): TaskItem | undefined {
  return tasks.find((t) => t.status === 'in_progress');
}

/** Sort weight: what needs attention first. */
export const STATUS_PRIORITY: Record<SessionStatus, number> = {
  waiting: 0,
  working: 1,
  error: 2,
  idle: 3,
  done: 4,
  stale: 5,
};

export function emptyTokens(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

export function addTokens(into: TokenUsage, add: TokenUsage): void {
  into.input += add.input;
  into.output += add.output;
  into.cacheRead += add.cacheRead;
  into.cacheWrite += add.cacheWrite;
  into.reasoning = (into.reasoning ?? 0) + (add.reasoning ?? 0);
}

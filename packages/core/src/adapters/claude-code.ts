/**
 * Claude Code adapter.
 *
 * Reads (all local, read-only):
 *   <config>/projects/<slug>/<sessionId>.jsonl          session transcript
 *   <config>/projects/<slug>/<sessionId>/subagents/*.jsonl   subagent transcripts (tokens only;
 *                                                         a workflow's agents in workflows/<run>/)
 *   <config>/projects/<slug>/agent-*.jsonl              subagent transcripts, older layout (tokens only)
 *   <config>/tasks/<sessionId>/*.json                   the session's task list (TaskCreate/TaskUpdate)
 *   <liveDir>/claude-code/<sessionId>.json              optional live state from Kvali's hooks
 * where <config> is $CLAUDE_CONFIG_DIR or ~/.claude.
 *
 * Progress comes from the agent's own plan: the Tasks tools (TaskCreate/TaskUpdate)
 * or the older TodoWrite tool. Tokens are summed from `message.usage`, de-duplicated
 * by message id because Claude Code writes one line per content block.
 *
 * Work left running in the background keeps the session working after its turn ends, from the
 * call's result until Claude Code reports its end in a `<task-notification>` (or the model stops
 * it): agents and workflows, commands, and monitors (until their deadline at the latest). A
 * command that runs until stopped (a server, a watcher) is what the work made, not work going on.
 */
import path from 'node:path';
import type { Adapter, AdapterContext } from '../adapter.ts';
import { SOON_MS, isolated, staleness } from '../adapter.ts';
import type { Activity, AgentSession, DailyUsage, PulsePhase, SessionGoal, SubagentRun, TaskItem, TaskStatus, TokenUsage } from '../model.ts';
import { addTokens, emptyTokens, progressOf, totalTokens } from '../model.ts';
import { findGitRoot, listDir, readHeadSafe, readJsonSafe, statSafe } from '../util/fs.ts';
import { JsonlTail } from '../util/jsonl.ts';
import { TaskTimer } from '../util/task-timer.ts';
import { contentText, errorMessage, firstLine, stripInjectedTags, summarizeCommand, truncate } from '../util/text.ts';
import { addTaskDone, addWork, dayKey, parseTime } from '../util/time.ts';
import { LimitBook, claudeWindowLabel, type AgentLimits } from '../limits.ts';
import { LoopWatch, loopKey } from '../util/loop-watch.ts';
import { limitStopOf, type LimitStop } from '../util/limit-stop.ts';
import { limitStopText } from '../format.ts';

type Phase = 'working' | 'tool' | 'idle' | 'interrupted' | 'error';

interface LiveState {
  event?: string;
  notificationType?: string;
  message?: string;
  toolName?: string;
  at?: number;
}

interface UsageBucket {
  seen: Set<string>;
}

interface ClaudeState {
  file: string;
  sessionId: string;
  projectDir: string;
  /** Directory the session was started in: it defines the project. */
  launchCwd?: string;
  version?: string;
  /** How Claude Code was started: `cli`, `claude-vscode`, `sdk-ts`, … */
  entrypoint?: string;
  /** Some record came from an editor extension's panel (Claude Code for VS Code, JetBrains). */
  ranInEditor?: boolean;
  /** Current working directory (may change when the agent cds). */
  cwd?: string;
  model?: string;
  customTitle?: string;
  aiTitle?: string;
  summary?: string;
  firstPrompt?: string;
  startedAt?: number;
  updatedAt: number;
  usage: UsageBucket;
  tokens: TokenUsage;
  costUsd: number;
  pricedAll: boolean;
  daily: Record<string, DailyUsage>;
  context?: number;
  maxContext: number;
  todos?: TaskItem[];
  tasks: Map<string, TaskItem>;
  pendingCreates: Map<string, Omit<TaskItem, 'id'>>;
  taskDir?: { sig: string; tasks: TaskItem[] };
  /**
   * Tasks subagents made for their own work (and their TaskCreate calls still waiting for a
   * result). A subagent's plan is not the session's, also when it lands in the session's task list.
   */
  foreignCreates: Set<string>;
  foreignTasks: Set<string>;
  /** The model's last message in the session's own loop. */
  lastModelAt?: number;
  /** A notification set the session going (background work reporting back) after its turn had ended. */
  wokeAt?: number;
  open: Map<string, Activity>;
  activity?: Activity;
  phase: Phase;
  phaseAt: number;
  errorText?: string;
  /** The last turn ended on a plan's usage limit. */
  limitStop?: LimitStop;
  turns: number;
  /** Tool calls in the current (or last) turn, and when it began. */
  turnSteps: number;
  turnStartedAt?: number;
  /**
   * A turn runs: from a prompt, or any other message that set the model going (a scheduled
   * wake-up, a task or PR notification, a slash command), until the model ends it.
   */
  turnOpen: boolean;
  /** When the turn closed, and the response that closed it (its other lines belong to it). */
  turnEndedAt?: number;
  turnEndedBy?: string;
  /** The last message on the person's side, whoever wrote it: what a new turn answers. */
  promptAt?: number;
  /** The previous record's time, for the day's work time. */
  lastRecordAt?: number;
  live?: LiveState & { mtimeMs: number };
  /** The heartbeat Kvali's Claude Code plugin writes from inside the session. */
  pulse?: PulseFile & { mtimeMs: number };
  subagents: Map<string, { tail: JsonlTail }>;
  /**
   * Work the session started in the background that has not reported back. Claude Code tells
   * the session each one's end in a `<task-notification>`, which wakes it.
   */
  background: Map<string, BackgroundTask>;
  /** The subagents the session started, oldest first (the last few dozen). */
  runs: SubRun[];
  /** When the person's latest request came. */
  requestAt?: number;
  /** The session's goal (`/goal`), from Claude Code's `goal_status` records. */
  goal?: SessionGoal;
  /** Actions that keep failing the same way. */
  loops: LoopWatch;
  timer: TaskTimer;
  recent: Activity[];
  trouble?: { message: string; at: number; attempt?: number; maxAttempts?: number };
  lastSubagentScan: number;
}

/** What Kvali's Claude Code plugin writes to `~/.kvali/live/claude-code/<session>.mod.json`. */
interface PulseFile {
  v: number;
  at: number;
  phase: string;
  since: number;
  label?: string;
  detail?: string;
  lastDataAt?: number;
  /** The plugin sends this session's phone notifications. */
  push?: boolean;
  /**
   * Agents the session runs in the background, as the plugin counts them (from 0.6.8). It hears
   * each one end, a stop from Claude Code's task list too, which leaves no mark in the transcript.
   */
  background?: number;
  /**
   * The subscription's usage windows as the session's last API response reported them (from
   * 0.7.0), with the readings of the last hours (`[at, percent]`) so the pace is known at once.
   */
  limits?: { at: number; windows: { kind: string; percentUsed: number; resetsAt?: string | number }[]; samples?: Record<string, [number, number][]> };
}

/** The plugin rewrites its heartbeat at least every 10 s while a turn runs. */
const PULSE_FRESH_MS = 30_000;
const PULSE_ACTIVE = new Set<PulsePhase>(['requesting', 'thinking', 'writing', 'tool-input', 'running', 'needs-you', 'stalled']);
/** What the plugin's heartbeat says once a turn has ended. */
const PULSE_ENDED = new Set(['idle', 'done', 'interrupted', 'error']);
/** A notification that set no answer going within this long was only shown, not answered. */
const WAKE_GRACE_MS = 2 * 60_000;

const WAITING_NOTIFICATIONS = new Set([
  'permission_prompt',
  'elicitation_dialog',
  'elicitation_url_dialog',
  'agent_needs_input',
]);

/** `<task-notification>` blocks: how Claude Code tells the session a background task changed. */
const TASK_NOTIFICATION = /<task-notification>([\s\S]*?)(?:<\/task-notification>|$)/g;
/** Notification statuses that do not end the task. */
const STILL_RUNNING = new Set(['running', 'pending', 'waiting', 'blocked']);

export interface TaskNotice {
  id: string;
  /** `completed`, `failed`, `killed`, ...; none for a monitor's event, which does not end it. */
  status?: string;
  /** An agent's usage, when the notice reports it. */
  tokens?: number;
  toolUses?: number;
}

const tagNumber = (body: string, tag: 'subagent_tokens' | 'tool_uses'): number | undefined => {
  const v = (tag === 'subagent_tokens' ? /<subagent_tokens>(\d+)<\/subagent_tokens>/ : /<tool_uses>(\d+)<\/tool_uses>/).exec(body)?.[1];
  return v === undefined ? undefined : Number(v);
};

/** The `<task-notification>` blocks of a message: whose, its status, an agent's usage. */
export function taskNotices(text: string): TaskNotice[] {
  const out: TaskNotice[] = [];
  for (const m of text.matchAll(TASK_NOTIFICATION)) {
    const body = m[1] ?? '';
    const id = /<task-id>([^<]+)<\/task-id>/.exec(body)?.[1]?.trim();
    if (!id) continue;
    const status = /<status>([^<]*)<\/status>/.exec(body)?.[1]?.trim().toLowerCase() || undefined;
    out.push({ id, status, tokens: tagNumber(body, 'subagent_tokens'), toolUses: tagNumber(body, 'tool_uses') });
  }
  return out;
}

/** A subagent the session started (the Agent tool, Task in older versions). */
interface SubRun extends SubagentRun {
  /** The call that started it. */
  callId: string;
  /** Its agent id, once known: what its notification and a stop name it by. */
  agentId?: string;
}
/** Subagents kept per session, and shown on its card. */
const RUNS_KEPT = 40;
const RUNS_SHOWN = 5;
/** A goal is checked when the model stops; the check takes a model call. */
const GOAL_CHECK_MS = 2 * 60_000;

type BackgroundKind = 'agent' | 'workflow' | 'command' | 'monitor';

interface BackgroundTask {
  kind: BackgroundKind;
  label: string;
  startedAt: number;
  /** A monitor's deadline (and a little for its notice): Claude Code stops it then. */
  until?: number;
  /** A command's output file: its writes are a sign of life, its first lines tell a server apart. */
  outputFile?: string;
  outputAt?: number;
  /** How much of the output file's start was read. */
  headRead?: number;
}

const BACKGROUND_NOUNS: Record<BackgroundKind, [string, string]> = {
  agent: ['background agent', 'background agents'],
  workflow: ['workflow', 'workflows'],
  command: ['background command', 'background commands'],
  monitor: ['monitor', 'monitors'],
};

/** "2 background agents", "1 workflow", "1 background command and 1 monitor". */
export function backgroundLabel(tasks: Iterable<{ kind: BackgroundKind }>): string {
  const n: Record<BackgroundKind, number> = { agent: 0, workflow: 0, command: 0, monitor: 0 };
  for (const t of tasks) n[t.kind] += 1;
  const parts = (Object.keys(BACKGROUND_NOUNS) as BackgroundKind[])
    .filter((k) => n[k] > 0)
    .map((k, i) => {
      const noun = BACKGROUND_NOUNS[k][n[k] === 1 ? 0 : 1];
      // Once is enough: "2 background agents and 1 command".
      return `${n[k]} ${i > 0 ? noun.replace(/^background /, '') : noun}`;
    });
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : (parts[0] ?? '');
}

/**
 * Commands that run until stopped (servers, watchers, tunnels, log tails, endless loops):
 * started in the background, they are what the work made, not work going on.
 */
const LONG_LIVED = new RegExp(
  [
    // A word of its own: `pnpm dev`, `npm run dev:web`, `npm start`, `ng serve`, `docker compose up`, `node server.js`.
    String.raw`(?:^|[\s;&|(/"'=])(?:dev|serve|server|runserver|start|watch|watchexec|preview|up|listen|bootRun|spring-boot:run|emulators:start|port-forward|tunnel|ngrok|nodemon|uvicorn|gunicorn|hypercorn|daphne|streamlit|jupyter|http-server|live-server|browser-sync|redis-server|mongod|caddy|electron)(?=$|[\s;&|):"']|\.(?:[cm]?[jt]sx?|py|rb|go|sh)\b)`,
    String.raw`\b(?:webpack-)?dev-server\b`,
    String.raw`\bvite\b(?![.\w-])(?!\s+(?:build|optimize)\b)`,
    String.raw`--(?:watch|reload|hot)|\btsc\b[^;&|]*\s-w\b`,
    String.raw`\b(?:tail|logs|journalctl)\b[^;&|]*\s-\w*[fF]\b|--follow\b`,
    String.raw`\bhttp\.server\b|\brails\s+s\b|\bphp\s+-S\b|\bflask\s+run\b`,
    String.raw`\bwhile\s+(?:true|:)\s*;`,
  ].join('|'),
  'i',
);
/** ...unless it waits for something that ends: a CI run, a rollout. */
const ENDS_ANYWAY = /\bgh\s+(?:run\s+watch|pr\s+checks)\b|\bkubectl\s+(?:rollout\s+status|wait)\b/i;

/** A command that runs until stopped: a server, a watcher, a log tail. */
export function isLongLived(command: string): boolean {
  // What starts a server is said at the start; a long script after it would only cost time.
  const c = command.slice(0, 2_000);
  return LONG_LIVED.test(c) && !ENDS_ANYWAY.test(c);
}

/** What a server prints once it is up: an address to open, or that it listens. */
const SERVING =
  /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d{2,5}\b|\blistening (?:on|at)\b|\b(?:server|app|service) (?:is )?(?:running|listening|started|ready)\b|\bready (?:on|in) \d|\bstarted (?:server|on port)\b|\brunning on https?:/i;
/** A background command's output file, as Claude Code names it in the call's result. */
const OUTPUT_FILE = /Output is being written to: (.+?[\\/]tasks[\\/][^\\/\s]+\.output)(?=\.?(?:\s|$))/;
/** How much of a background command's output is read to tell a server apart. */
const HEAD_BYTES = 16 << 10;
/** A monitor's notice of its deadline may come a little after it. */
const MONITOR_GRACE_MS = 60_000;

/** The input of calls whose result may start background work, by their activity. */
const CALL_INPUT = new WeakMap<Activity, { name: string; input: Record<string, unknown> }>();
const BACKGROUND_CALLS = new Set(['Bash', 'PowerShell', 'Monitor']);
const PLAN_TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);

function normStatus(s: unknown): TaskStatus {
  switch (s) {
    case 'completed':
    case 'done':
      return 'completed';
    case 'in_progress':
    case 'in-progress':
    case 'active':
      return 'in_progress';
    case 'cancelled':
    case 'canceled':
    case 'deleted':
      return 'cancelled';
    case 'blocked':
      return 'blocked';
    default:
      return 'pending';
  }
}

function rel(file: unknown, cwd: string | undefined): string | undefined {
  if (typeof file !== 'string') return undefined;
  if (cwd && file.startsWith(cwd + path.sep)) return file.slice(cwd.length + 1);
  return file;
}

export function describeClaudeTool(name: string, input: Record<string, unknown>, cwd: string | undefined, at: number): Activity {
  switch (name) {
    case 'Bash':
    case 'PowerShell': {
      const cmd = summarizeCommand(input.command);
      const desc = typeof input.description === 'string' ? input.description : undefined;
      return { kind: 'command', label: desc ? truncate(desc, 60) : name, detail: cmd, startedAt: at };
    }
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { kind: 'tool', label: name, detail: rel(input.file_path ?? input.notebook_path, cwd), startedAt: at };
    case 'Grep':
    case 'Glob':
      return { kind: 'tool', label: name, detail: typeof input.pattern === 'string' ? truncate(input.pattern, 60) : undefined, startedAt: at };
    case 'WebFetch':
      return { kind: 'tool', label: 'WebFetch', detail: typeof input.url === 'string' ? truncate(input.url, 70) : undefined, startedAt: at };
    case 'WebSearch':
      return { kind: 'tool', label: 'WebSearch', detail: typeof input.query === 'string' ? truncate(input.query, 70) : undefined, startedAt: at };
    case 'Monitor':
      return { kind: 'tool', label: 'Monitor', detail: typeof input.description === 'string' ? truncate(input.description, 70) : undefined, startedAt: at };
    case 'Task':
    case 'Agent': {
      const d = input.description ?? input.subagent_type ?? input.name;
      return { kind: 'subagent', label: 'Subagent', detail: typeof d === 'string' ? truncate(d, 70) : undefined, startedAt: at };
    }
    case 'TodoWrite':
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskGet':
      return { kind: 'tool', label: 'Updating plan', startedAt: at };
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
      if (mcp) return { kind: 'tool', label: `${mcp[1]}: ${mcp[2]}`, startedAt: at };
      return { kind: 'tool', label: name, startedAt: at };
    }
  }
}

export class ClaudeCodeAdapter implements Adapter {
  readonly id = 'claude-code';
  readonly label = 'Claude Code';

  private readonly sessions = new Map<string, { tail: JsonlTail; state: ClaudeState }>();
  private readonly legacyAgents = new Map<string, { tail: JsonlTail; updatedAt: number }>();
  /** Per project directory: its mtime and the transcript files it held at the last scan. */
  private readonly dirCache = new Map<string, { mtimeMs: number; files: { file: string; mtimeMs: number }[] }>();
  private lastDiscovery = 0;
  private lastFullScan = 0;
  /** A transcript it does not follow yet changed in the watched folder: look for sessions at once. */
  private soon = false;
  /** The subscription's usage windows, from every session's plugin heartbeat. */
  private readonly limitBook = new LimitBook();

  configDir(ctx: AdapterContext): string {
    const fromEnv = ctx.env.CLAUDE_CONFIG_DIR?.split(',')[0]?.trim();
    return fromEnv || path.join(ctx.home, '.claude');
  }

  /** The watched projects folder, as of the last `watchRoots`. */
  private projectsDir: string | undefined;

  watchRoots(ctx: AdapterContext): string[] {
    this.projectsDir = path.join(this.configDir(ctx), 'projects');
    return [this.projectsDir];
  }

  changed(file: string | undefined): void {
    if (file && this.sessions.has(file)) return;
    if (file && this.projectsDir) {
      const parent = path.dirname(file);
      const transcript = file.endsWith('.jsonl') && path.dirname(parent) === this.projectsDir;
      // Only a transcript in a project's folder, or a new project's folder, can start or resume a
      // session: subagents' files and tool output deeper down are read with their session.
      if (!transcript && parent !== this.projectsDir) return;
    }
    // A new transcript, or an old one resumed: its folder is listed again even if its mtime stayed.
    if (file?.endsWith('.jsonl')) this.dirCache.delete(path.dirname(file));
    this.soon = true;
  }

  async poll(ctx: AdapterContext): Promise<AgentSession[]> {
    const now = ctx.now();
    if (this.sessions.size === 0 || now - this.lastDiscovery >= 5_000 || (this.soon && now - this.lastDiscovery >= SOON_MS)) {
      this.lastDiscovery = now;
      this.soon = false;
      await this.discover(ctx);
    }

    const out: AgentSession[] = [];
    for (const entry of this.sessions.values()) {
      await isolated(ctx, `[claude-code] ${path.basename(entry.state.file)}`, async () => {
        const res = await entry.tail.read(
          (rec) => this.onRecord(entry.state, rec, ctx, false),
          () => {
            entry.state = this.createState(entry.state.file);
          },
        );
        await this.readSideFiles(entry.state, ctx, res.changed);
      });
    }
    await isolated(ctx, '[claude-code] subagents', () => this.readLegacyAgents(ctx));
    for (const entry of this.sessions.values()) {
      const s = await isolated(ctx, `[claude-code] ${path.basename(entry.state.file)}`, () => this.toSession(entry.state, ctx));
      if (s) out.push(s);
    }
    return out;
  }

  /**
   * Finds recent transcripts. A directory is re-listed only when its mtime changes
   * (a new session file appeared) or once a minute (an old session was resumed), so
   * thousands of old transcripts cost one `stat` per project directory per scan.
   */
  private async discover(ctx: AdapterContext): Promise<void> {
    const now = ctx.now();
    const full = now - this.lastFullScan >= 60_000;
    if (full) this.lastFullScan = now;
    const projectsDir = path.join(this.configDir(ctx), 'projects');
    const found: { file: string; mtimeMs: number }[] = [];
    const legacy: { file: string; mtimeMs: number }[] = [];
    const seenDirs = new Set<string>();
    for (const d of await listDir(projectsDir)) {
      if (!d.isDirectory()) continue;
      const dir = path.join(projectsDir, d.name);
      seenDirs.add(dir);
      const dst = await statSafe(dir);
      if (!dst) continue;
      let cached = this.dirCache.get(dir);
      if (full || !cached || cached.mtimeMs !== dst.mtimeMs) {
        const files: { file: string; mtimeMs: number }[] = [];
        for (const f of await listDir(dir)) {
          if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
          const file = path.join(dir, f.name);
          const st = await statSafe(file);
          if (st) files.push({ file, mtimeMs: st.mtimeMs });
        }
        cached = { mtimeMs: dst.mtimeMs, files };
        this.dirCache.set(dir, cached);
      }
      for (const f of cached.files) {
        // Tracked sessions keep their freshest mtime from the tail reader's own stat.
        const mtimeMs = Math.max(f.mtimeMs, this.sessions.get(f.file)?.state.updatedAt ?? 0);
        if (now - mtimeMs > ctx.activeWindowMs) continue;
        (path.basename(f.file).startsWith('agent-') ? legacy : found).push({ file: f.file, mtimeMs });
      }
    }
    for (const dir of [...this.dirCache.keys()]) if (!seenDirs.has(dir)) this.dirCache.delete(dir);
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keep = new Set(found.slice(0, ctx.maxSessionsPerAgent).map((f) => f.file));
    for (const file of keep) {
      if (!this.sessions.has(file)) this.sessions.set(file, { tail: new JsonlTail(file), state: this.createState(file) });
    }
    for (const file of [...this.sessions.keys()]) if (!keep.has(file)) this.sessions.delete(file);

    const keepLegacy = new Set(legacy.map((l) => l.file));
    for (const l of legacy) if (!this.legacyAgents.has(l.file)) this.legacyAgents.set(l.file, { tail: new JsonlTail(l.file), updatedAt: l.mtimeMs });
    for (const file of [...this.legacyAgents.keys()]) if (!keepLegacy.has(file)) this.legacyAgents.delete(file);
  }

  private createState(file: string): ClaudeState {
    const daily: Record<string, DailyUsage> = {};
    return {
      file,
      sessionId: path.basename(file, '.jsonl'),
      projectDir: path.dirname(file),
      updatedAt: 0,
      usage: { seen: new Set() },
      tokens: emptyTokens(),
      costUsd: 0,
      pricedAll: true,
      daily,
      maxContext: 0,
      tasks: new Map(),
      pendingCreates: new Map(),
      foreignCreates: new Set(),
      foreignTasks: new Set(),
      open: new Map(),
      phase: 'idle',
      phaseAt: 0,
      turns: 0,
      turnSteps: 0,
      turnOpen: false,
      subagents: new Map(),
      background: new Map(),
      runs: [],
      loops: new LoopWatch(),
      timer: new TaskTimer((at) => addTaskDone(daily, at)),
      recent: [],
      lastSubagentScan: 0,
    };
  }

  /** Folds one transcript line into state. `tokensOnly` is used for subagent transcripts. */
  private onRecord(st: ClaudeState, rec: unknown, ctx: AdapterContext, tokensOnly: boolean): void {
    if (!rec || typeof rec !== 'object') return;
    const o = rec as Record<string, any>;
    const ts = parseTime(o.timestamp);

    if (tokensOnly) {
      if (o.type === 'assistant' && o.message) {
        this.countUsage(st, o, ts, ctx, false);
        for (const b of Array.isArray(o.message.content) ? o.message.content : []) {
          if (b?.type === 'tool_use' && b.name === 'TaskCreate' && typeof b.id === 'string') st.foreignCreates.add(b.id);
        }
      } else if (o.type === 'user' && Array.isArray(o.message?.content) && st.foreignCreates.size) {
        for (const b of o.message.content) {
          if (b?.type !== 'tool_result' || !st.foreignCreates.delete(b.tool_use_id)) continue;
          const id = o.toolUseResult?.task?.id ?? /Task #?(\w+) created/i.exec(contentText(b.content))?.[1];
          if (id !== undefined && id !== null) st.foreignTasks.add(String(id));
        }
      }
      return;
    }

    if (ts !== undefined) {
      if (st.startedAt === undefined || ts < st.startedAt) st.startedAt = ts;
      if (ts > st.updatedAt) st.updatedAt = ts;
      // The agent's own records (a response, a tool's result) close a stretch of its work.
      const agentWrote = (o.type === 'assistant' && !o.isSidechain) || (o.type === 'user' && Array.isArray(o.message?.content) && o.message.content.some((b: any) => b?.type === 'tool_result'));
      if (agentWrote) addWork(st.daily, st.lastRecordAt, ts);
      if (st.lastRecordAt === undefined || ts > st.lastRecordAt) st.lastRecordAt = ts;
    }
    if (typeof o.version === 'string') st.version = o.version;
    if (typeof o.entrypoint === 'string') {
      st.entrypoint = o.entrypoint;
      if (o.entrypoint !== 'cli' && /vscode|jetbrains|ide/.test(o.entrypoint)) st.ranInEditor = true;
    }
    if (typeof o.cwd === 'string' && o.cwd) {
      st.cwd = o.cwd;
      st.launchCwd ??= o.cwd;
    }

    switch (o.type) {
      case 'summary':
        if (typeof o.summary === 'string') st.summary = o.summary;
        return;
      case 'ai-title':
        if (typeof o.aiTitle === 'string') st.aiTitle = o.aiTitle;
        return;
      case 'custom-title':
        if (typeof o.customTitle === 'string') st.customTitle = o.customTitle;
        else if (typeof o.title === 'string') st.customTitle = o.title;
        return;
      case 'assistant':
        this.onAssistant(st, o, ts ?? st.updatedAt, ctx);
        return;
      case 'user':
        this.onUser(st, o, ts ?? st.updatedAt);
        return;
      case 'system':
        if (o.subtype === 'compact_boundary') st.context = undefined;
        // The turn's end as Claude Code records it, whatever the model's last message was: one
        // with nothing in it (the model ends with no words after a tool) is not written at all.
        if (!o.isSidechain && (o.subtype === 'turn_duration' || (o.subtype === 'stop_hook_summary' && st.open.size === 0))) {
          const at = ts ?? st.updatedAt;
          if (st.phase === 'working' || st.phase === 'tool') {
            st.phase = 'idle';
            st.phaseAt = at;
          }
          st.open.clear();
          if (st.turnOpen) this.endTurn(st, at, undefined);
        }
        if (/error|retry/i.test(String(o.subtype ?? '')) || o.level === 'error' || o.level === 'warning') {
          const err = o.error && typeof o.error === 'object' ? o.error : {};
          const attempt = Number(o.retryAttempt ?? o.attempt ?? err.retryAttempt) || undefined;
          const max = Number(o.maxRetries ?? o.max_retries ?? err.maxRetries) || undefined;
          const message = firstLine(errorMessage(o.content) ?? errorMessage(o.error) ?? errorMessage(o.cause) ?? 'API problem', 100);
          st.trouble = { message, at: ts ?? st.updatedAt, attempt, maxAttempts: max };
        }
        // A request that failed and is tried again (Claude Code's api_error, with its retry) is
        // trouble, not the turn's end. When the retries run out, Claude Code writes the error as
        // the model's message (isApiErrorMessage), and that ends the turn.
        const retried = o.retryInMs !== undefined || o.retryAttempt !== undefined;
        if ((o.level === 'error' || o.subtype === 'api_error') && !retried) {
          st.phase = 'error';
          st.phaseAt = ts ?? st.updatedAt;
          st.errorText = firstLine(errorMessage(o.content) ?? errorMessage(o.error) ?? 'API error', 120);
        }
        return;
      case 'attachment': {
        // A notification that came while a turn ran: it rides along with the turn's next request.
        const a = o.attachment;
        if (a?.type === 'queued_command') {
          const text = contentText(a.prompt);
          if (text.includes('<task-notification>')) this.onNotices(st, text, ts ?? st.updatedAt);
        } else if (a?.type === 'goal_status' && !o.isSidechain) {
          this.onGoal(st, a, ts ?? st.updatedAt);
        }
        return;
      }
      default:
        return;
    }
  }

  private countUsage(st: ClaudeState, o: Record<string, any>, ts: number | undefined, ctx: AdapterContext, trackContext: boolean): void {
    const m = o.message;
    const u = m?.usage;
    if (!u || m.model === '<synthetic>') return;
    const id = `${m.id ?? ''}:${o.requestId ?? ''}`;
    if (id !== ':' && st.usage.seen.has(id)) return;
    st.usage.seen.add(id);

    const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
    const cw1h = Number(u.cache_creation?.ephemeral_1h_input_tokens) || 0;
    const cw5m = u.cache_creation ? Number(u.cache_creation.ephemeral_5m_input_tokens) || Math.max(0, cacheWrite - cw1h) : cacheWrite;
    const usage: TokenUsage = {
      input: Number(u.input_tokens) || 0,
      output: Number(u.output_tokens) || 0,
      cacheRead: Number(u.cache_read_input_tokens) || 0,
      cacheWrite,
      reasoning: Number(u.output_tokens_details?.thinking_tokens) || 0,
    };
    addTokens(st.tokens, usage);
    const cost = ctx.pricing.cost(m.model, {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite5m: cw5m,
      cacheWrite1h: cw1h,
      speed: u.speed,
      inferenceGeo: u.inference_geo,
    });
    if (cost === undefined) st.pricedAll = false;
    else st.costUsd += cost;

    const day = dayKey(ts ?? ctx.now());
    const bucket = (st.daily[day] ??= { tokens: 0, costUsd: 0 });
    bucket.tokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    bucket.costUsd += cost ?? 0;

    if (trackContext) {
      const ctxTokens = usage.input + usage.cacheRead + usage.cacheWrite;
      st.context = ctxTokens;
      if (ctxTokens > st.maxContext) st.maxContext = ctxTokens;
    }
  }

  private onAssistant(st: ClaudeState, o: Record<string, any>, ts: number, ctx: AdapterContext): void {
    const m = o.message;
    if (!m) return;
    if (o.isSidechain) {
      this.countUsage(st, o, ts, ctx, false);
      return;
    }
    if (typeof m.model === 'string' && m.model !== '<synthetic>') st.model = m.model;
    st.lastModelAt = ts;
    this.countUsage(st, o, ts, ctx, true);
    if (m.model !== '<synthetic>') {
      st.trouble = undefined;
      st.limitStop = undefined;
    }

    if (o.isApiErrorMessage || (o.error && m.model === '<synthetic>')) {
      // A plan's usage limit is no error: the session waits for it to reset.
      const limit = limitStopOf(o, contentText(m.content), ts);
      if (limit) {
        st.limitStop = limit;
        st.phase = 'idle';
        st.phaseAt = ts;
        st.open.clear();
        this.endTurn(st, ts, undefined);
        return;
      }
      st.phase = 'error';
      st.phaseAt = ts;
      st.errorText = firstLine(contentText(m.content) || 'API error', 120);
      this.endTurn(st, ts, undefined);
      return;
    }

    // The model answers after its turn had ended: a new turn, whatever set it going (a person's
    // prompt starts one at once, in onUser). It is timed from the message it answers, if one came.
    const msgId = typeof m.id === 'string' ? m.id : undefined;
    if (!st.turnOpen && !(msgId && msgId === st.turnEndedBy)) {
      st.turnOpen = true;
      st.turnSteps = 0;
      st.turnStartedAt = st.promptAt !== undefined && st.promptAt >= (st.turnEndedAt ?? 0) ? st.promptAt : ts;
    }

    let sawToolUse = false;
    for (const block of Array.isArray(m.content) ? m.content : []) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use') {
        sawToolUse = true;
        this.onToolUse(st, block, ts);
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        st.activity = { kind: 'thinking', label: 'Thinking', startedAt: ts };
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        st.activity = { kind: 'message', label: 'Writing a reply', startedAt: ts };
      }
    }

    const stop = m.stop_reason;
    if (sawToolUse || stop === 'tool_use' || stop === 'pause_turn') st.phase = 'tool';
    else if (stop === 'end_turn' || stop === 'stop_sequence' || stop === 'max_tokens' || stop === 'refusal') {
      st.phase = 'idle';
      st.open.clear();
      this.endTurn(st, ts, msgId);
    } else st.phase = 'working';
    st.phaseAt = ts;
  }

  private endTurn(st: ClaudeState, ts: number, by: string | undefined): void {
    st.turnOpen = false;
    st.turnEndedAt = ts;
    st.turnEndedBy = by;
  }

  /** Background work a call's result started or ended (`r` is what the tool returned). */
  private trackBackground(
    st: ClaudeState,
    call: { name: string; input: Record<string, unknown> } | undefined,
    block: Record<string, any> | undefined,
    r: unknown,
    ts: number,
  ): void {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return;
    const res = r as Record<string, any>;
    const input = call?.input ?? {};

    // An agent or workflow started in the background: the call returns at once, the work goes on.
    if (res.status === 'async_launched') {
      if (res.error) return;
      const agentId = typeof res.agentId === 'string' ? res.agentId : undefined;
      const id = agentId ?? (typeof res.taskId === 'string' ? res.taskId : undefined);
      const label = [res.description, res.workflowName, res.summary].find((v) => typeof v === 'string' && v.trim());
      if (id) st.background.set(id, { kind: agentId ? 'agent' : 'workflow', label: label ? truncate(label, 60) : '', startedAt: ts });
      return;
    }

    // A command in the background (asked for, moved there with Ctrl+B, or past its timeout). One
    // that ends with the answer leaves nothing to wait for, nor does one that runs until stopped.
    if (typeof res.backgroundTaskId === 'string') {
      const command = typeof input.command === 'string' ? input.command : '';
      if (res.backgroundEndsWithFinalResponse || isLongLived(command)) return;
      const description = typeof input.description === 'string' && input.description.trim() ? input.description : undefined;
      st.background.set(res.backgroundTaskId, {
        kind: 'command',
        label: truncate(description ?? summarizeCommand(command) ?? '', 60),
        startedAt: ts,
        outputFile: OUTPUT_FILE.exec(block ? contentText(block.content).slice(0, 4_000) : '')?.[1],
      });
      return;
    }

    // A monitor runs until its source ends or its deadline. A persistent one runs until stopped:
    // the session is not at work for it.
    if (typeof res.taskId === 'string' && typeof res.timeoutMs === 'number' && (call ? call.name === 'Monitor' : res.status === undefined)) {
      if (res.persistent === true || !(res.timeoutMs > 0)) return;
      st.background.set(res.taskId, {
        kind: 'monitor',
        label: typeof input.description === 'string' ? truncate(input.description, 60) : '',
        startedAt: ts,
        until: ts + res.timeoutMs + MONITOR_GRACE_MS,
      });
      return;
    }

    // Stopped on the model's word (TaskStop, KillShell before it): no notification follows.
    if (typeof res.message === 'string') {
      const stopped = typeof res.task_id === 'string' ? res.task_id : typeof res.shell_id === 'string' ? res.shell_id : undefined;
      if (stopped) {
        st.background.delete(stopped);
        this.endRun(st, stopped, 'stopped', ts);
        return;
      }
    }

    // Its output read once it had ended (TaskOutput, BashOutput before it).
    const task = res.task && typeof res.task === 'object' ? res.task : res;
    const id = typeof task.task_id === 'string' ? task.task_id : typeof task.shellId === 'string' ? task.shellId : undefined;
    if (id && typeof task.status === 'string' && !STILL_RUNNING.has(task.status.toLowerCase())) st.background.delete(id);
  }

  /** A subagent's call returned: it finished, failed, or goes on in the background. */
  private onRunResult(st: ClaudeState, run: SubRun, block: Record<string, any>, r: unknown, ts: number): void {
    const res = r && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, any>) : {};
    if (typeof res.agentId === 'string') run.agentId = res.agentId;
    if (res.status === 'async_launched' && block.is_error !== true) {
      run.background = true;
      return;
    }
    if (res.status === 'remote_launched') {
      // It runs in the cloud, where Kvali can't follow it.
      st.runs.splice(st.runs.indexOf(run), 1);
      return;
    }
    const text = contentText(block.content);
    run.endedAt = ts;
    if (block.is_error === true) {
      run.status = /interrupted|cancell?ed|aborted|stopped/i.test(text) ? 'stopped' : 'failed';
      return;
    }
    run.status = 'done';
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const fromText = (re: RegExp) => {
      const v = re.exec(text)?.[1];
      return v === undefined ? undefined : Number(v);
    };
    run.tokens = num(res.totalTokens) ?? fromText(/subagent_tokens: (\d+)/);
    run.toolUses = num(res.totalToolUseCount) ?? fromText(/\btool_uses: (\d+)/);
  }

  /** Background work reporting back: what ended, and how an agent's run went. */
  private onNotices(st: ClaudeState, text: string, ts: number): void {
    for (const n of taskNotices(text)) {
      if (n.status === undefined || STILL_RUNNING.has(n.status)) continue;
      st.background.delete(n.id);
      const run = this.endRun(st, n.id, n.status === 'completed' ? 'done' : n.status === 'failed' ? 'failed' : 'stopped', ts);
      if (run) {
        run.tokens = n.tokens ?? run.tokens;
        run.toolUses = n.toolUses ?? run.toolUses;
      }
    }
  }

  private endRun(st: ClaudeState, agentId: string, status: SubRun['status'], at: number): SubRun | undefined {
    const run = st.runs.find((r) => r.agentId === agentId && r.status === 'running');
    if (run) {
      run.status = status;
      run.endedAt = at;
    }
    return run;
  }

  /** Claude Code's `goal_status` records: a goal set, checked, met, given up, or cleared. */
  private onGoal(st: ClaudeState, a: Record<string, any>, ts: number): void {
    if (typeof a.condition !== 'string' || !a.condition.trim()) return;
    const condition = truncate(a.condition.replace(/\s+/g, ' ').trim(), 300);
    const reason = typeof a.reason === 'string' && a.reason.trim() ? firstLine(a.reason, 160) : undefined;
    const same = st.goal?.condition === condition ? st.goal : undefined;
    if (a.sentinel === true) {
      // Set (not met), or no longer in force (met: cleared with /goal clear, or replaced).
      if (a.met === true) {
        if (same) st.goal = undefined;
      } else if (same?.state !== 'active') {
        st.goal = { condition, state: 'active', checks: 0, setAt: ts, at: ts };
      }
      return;
    }
    const checks = typeof a.iterations === 'number' && Number.isFinite(a.iterations) ? a.iterations : (same?.checks ?? 0) + 1;
    const setAt = same?.setAt ?? ts;
    if (a.failed === true) st.goal = { condition, state: 'failed', reason, checks, setAt, at: ts };
    else if (a.met === true) st.goal = { condition, state: 'met', reason, checks, setAt, at: ts };
    else st.goal = { condition, state: 'active', reason, checks, setAt, at: ts };
  }

  /** The latest request's subagents, and any still at work from before. */
  private subagentsOf(st: ClaudeState): AgentSession['subagents'] {
    const from = st.requestAt ?? 0;
    const runs = st.runs
      .filter((r) => r.startedAt >= from || r.status === 'running')
      .map((r): SubagentRun => {
        // Its end went unseen: the turn that waited for it is over, or it is no longer at work.
        const lost = r.status === 'running' && (r.background ? r.agentId !== undefined && !st.background.has(r.agentId) : !st.turnOpen);
        return {
          label: r.label,
          type: r.type,
          status: lost ? 'stopped' : r.status,
          background: r.background,
          startedAt: r.startedAt,
          endedAt: r.endedAt,
          tokens: r.tokens,
          toolUses: r.toolUses,
        };
      });
    if (!runs.length) return undefined;
    return { runs: runs.slice(-RUNS_SHOWN), more: Math.max(0, runs.length - RUNS_SHOWN) };
  }

  private onToolUse(st: ClaudeState, block: Record<string, any>, ts: number): void {
    const name = String(block.name ?? 'tool');
    const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, any>;
    const act = describeClaudeTool(name, input, st.cwd, ts);
    if (typeof block.id === 'string') st.open.set(block.id, act);
    if (BACKGROUND_CALLS.has(name)) CALL_INPUT.set(act, { name, input });
    if ((name === 'Agent' || name === 'Task') && typeof block.id === 'string') {
      const d = [input.description, input.name, input.subagent_type].find((v) => typeof v === 'string' && v.trim());
      st.runs.push({
        callId: block.id,
        label: d ? truncate(d, 60) : 'Subagent',
        type: typeof input.subagent_type === 'string' && input.subagent_type ? truncate(input.subagent_type, 40) : undefined,
        status: 'running',
        background: input.run_in_background === true || undefined,
        startedAt: ts,
      });
      if (st.runs.length > RUNS_KEPT) st.runs.splice(0, st.runs.length - RUNS_KEPT);
    }
    st.activity = act;
    st.turnSteps += 1;
    st.turnStartedAt ??= ts;
    if (!PLAN_TOOLS.has(name)) {
      st.recent.unshift(act);
      if (st.recent.length > 6) st.recent.length = 6;
      st.timer.step();
    }

    if (name === 'TodoWrite' && Array.isArray(input.todos)) {
      st.todos = input.todos.map((t: any, i: number) => ({
        id: String(t?.id ?? i + 1),
        title: String(t?.content ?? t?.subject ?? ''),
        activeTitle: typeof t?.activeForm === 'string' ? t.activeForm : undefined,
        status: normStatus(t?.status),
      }));
      st.timer.observe(st.todos ?? [], ts);
    } else if (name === 'TaskCreate' && typeof block.id === 'string') {
      st.pendingCreates.set(block.id, {
        title: String(input.subject ?? input.title ?? ''),
        activeTitle: typeof input.activeForm === 'string' ? input.activeForm : undefined,
        status: 'pending',
      });
    } else if (name === 'TaskUpdate' && input.taskId !== undefined) {
      const id = String(input.taskId);
      const t = st.tasks.get(id);
      if (input.status === 'deleted') st.tasks.delete(id);
      else if (t) {
        if (input.status) t.status = normStatus(input.status);
        if (typeof input.subject === 'string') t.title = input.subject;
        if (typeof input.activeForm === 'string') t.activeTitle = input.activeForm;
      }
      st.timer.observe([...st.tasks.values()], ts);
    }
  }

  private onUser(st: ClaudeState, o: Record<string, any>, ts: number): void {
    const m = o.message;
    if (!m || o.isSidechain) return;
    // The summary a compaction writes in place of the conversation is no prompt: after /compact
    // nobody has asked anything, and when the context fills up mid-turn the turn simply goes on.
    if (o.isCompactSummary) return;
    const content = m.content;

    if (Array.isArray(content) && content.some((b: any) => b?.type === 'tool_result')) {
      const results = content.filter((b: any) => b?.type === 'tool_result');
      let single: { call: { name: string; input: Record<string, unknown> } | undefined; block: Record<string, any> } | undefined;
      for (const b of results) {
        const pending = st.pendingCreates.get(b.tool_use_id);
        if (pending) {
          let id = o.toolUseResult?.task?.id;
          if (id === undefined) {
            const mm = /Task #?(\w+) created/i.exec(contentText(b.content));
            if (mm) id = mm[1];
          }
          if (id !== undefined) {
            st.tasks.set(String(id), { id: String(id), ...pending });
            st.timer.observe([...st.tasks.values()], ts);
          }
          st.pendingCreates.delete(b.tool_use_id);
        }
        const done = st.open.get(b.tool_use_id);
        if (done) {
          done.endedAt = ts;
          st.loops.observe(loopKey(done), done, b.is_error === true ? contentText(b.content) || 'error' : undefined, ts, totalTokens(st.tokens));
        }
        st.open.delete(b.tool_use_id);
        if (results.length === 1) single = { call: done ? CALL_INPUT.get(done) : undefined, block: b };
        const run = st.runs.find((r) => r.callId === b.tool_use_id && r.status === 'running' && r.agentId === undefined);
        if (run) this.onRunResult(st, run, b, results.length === 1 ? o.toolUseResult : undefined, ts);
      }
      // Claude Code writes each result on its own line, with what the tool returned.
      if (single?.block.is_error !== true) this.trackBackground(st, single?.call, single?.block, o.toolUseResult, ts);
      st.phase = st.open.size > 0 ? 'tool' : 'working';
      st.phaseAt = ts;
      return;
    }

    const raw = contentText(content);
    // Background work reporting back. Claude Code sets the model going with it, so the session
    // works again; the model's answer opens the turn.
    const notice = raw.includes('<task-notification>');
    if (notice) {
      this.onNotices(st, raw, ts);
      st.promptAt = ts;
      if (!st.turnOpen) {
        st.phase = 'working';
        st.phaseAt = ts;
        st.wokeAt = ts;
        st.activity = { kind: 'thinking', label: 'Thinking', startedAt: ts };
      }
    }
    if (o.isMeta) return;
    if (!raw) return;
    if (/^\s*\[Request interrupted by user/.test(raw)) {
      st.phase = 'interrupted';
      st.phaseAt = ts;
      st.open.clear();
      st.loops.reset();
      this.endTurn(st, ts, undefined);
      // The subagents the turn waited for stop with it; those in the background go on.
      for (const r of st.runs) {
        if (r.status === 'running' && !r.background) {
          r.status = 'stopped';
          r.endedAt = ts;
        }
      }
      return;
    }
    st.promptAt = ts;
    const isCommand = raw.includes('<command-name>') || raw.includes('<local-command-');
    const text = stripInjectedTags(raw);
    if (!text) return;
    const origin = o.origin?.kind;
    if (!isCommand && !notice && (origin === undefined || origin === 'human')) {
      st.firstPrompt ??= firstLine(text, 100);
      st.requestAt = ts;
      // A goal met or given up shows until the person asks for something new.
      if (st.goal && st.goal.state !== 'active') st.goal = undefined;
      st.turns += 1;
      st.turnSteps = 0;
      st.turnStartedAt = ts;
      st.turnOpen = true;
      st.turnEndedBy = undefined;
      st.loops.reset();
      st.limitStop = undefined;
    }
    if (!isCommand) {
      st.phase = 'working';
      st.phaseAt = ts;
      st.open.clear();
      st.activity = { kind: 'thinking', label: 'Thinking', startedAt: ts };
    }
  }

  private async readSideFiles(st: ClaudeState, ctx: AdapterContext, changed: boolean): Promise<void> {
    const config = this.configDir(ctx);

    // Task list written by the Tasks tools.
    if (changed || st.taskDir === undefined) {
      const dir = path.join(config, 'tasks', st.sessionId);
      const entries = (await listDir(dir)).filter((e) => e.isFile() && e.name.endsWith('.json'));
      if (entries.length === 0) st.taskDir = { sig: '', tasks: [] };
      else {
        const stats = await Promise.all(entries.map((e) => statSafe(path.join(dir, e.name))));
        const sig = entries.map((e, i) => `${e.name}:${stats[i]?.mtimeMs ?? 0}`).join('|');
        if (sig !== st.taskDir?.sig) {
          const tasks: TaskItem[] = [];
          const timed: { task: TaskItem; mtimeMs: number }[] = [];
          for (const [i, e] of entries.entries()) {
            const t = await readJsonSafe<Record<string, any>>(path.join(dir, e.name));
            if (!t || t.status === 'deleted') continue;
            const task: TaskItem = {
              id: String(t.id ?? path.basename(e.name, '.json')),
              title: String(t.subject ?? t.title ?? ''),
              activeTitle: typeof t.activeForm === 'string' ? t.activeForm : undefined,
              status: normStatus(t.status),
            };
            tasks.push(task);
            if (stats[i]) timed.push({ task, mtimeMs: stats[i]!.mtimeMs });
          }
          tasks.sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));
          st.taskDir = { sig, tasks };
          st.timer.observeFiles(timed);
        }
      }
    }

    // Live state from Kvali's hooks (optional).
    const liveFile = path.join(ctx.liveDir, 'claude-code', `${st.sessionId}.json`);
    const lst = await statSafe(liveFile);
    if (!lst) st.live = undefined;
    else if (lst.mtimeMs !== st.live?.mtimeMs) {
      const live = await readJsonSafe<LiveState>(liveFile);
      st.live = live ? { ...live, mtimeMs: lst.mtimeMs } : undefined;
    }

    // Heartbeat from Kvali's Claude Code plugin (optional): exact liveness from inside the session.
    const pulseFile = path.join(ctx.liveDir, 'claude-code', `${st.sessionId}.mod.json`);
    const pst = await statSafe(pulseFile);
    if (!pst) st.pulse = undefined;
    else if (pst.mtimeMs !== st.pulse?.mtimeMs) {
      const pulse = await readJsonSafe<PulseFile>(pulseFile);
      st.pulse = pulse && typeof pulse.at === 'number' && typeof pulse.phase === 'string' ? { ...pulse, mtimeMs: pst.mtimeMs } : undefined;
      if (st.pulse?.limits) this.addLimits(st.pulse.limits, ctx.now());
    }

    // Subagent transcripts (tokens only), current layout.
    const now = ctx.now();
    if (now - st.lastSubagentScan >= 5_000) {
      st.lastSubagentScan = now;
      const subDir = path.join(st.projectDir, st.sessionId, 'subagents');
      const dirs = [subDir];
      // A workflow's agents write to subagents/workflows/<run>/.
      for (const run of await listDir(path.join(subDir, 'workflows'))) if (run.isDirectory()) dirs.push(path.join(subDir, 'workflows', run.name));
      for (const dir of dirs) {
        for (const f of await listDir(dir)) {
          if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
          const file = path.join(dir, f.name);
          if (!st.subagents.has(file)) st.subagents.set(file, { tail: new JsonlTail(file) });
        }
      }
    }
    for (const [, sub] of st.subagents) await sub.tail.read((rec) => this.onRecord(st, rec, ctx, true));

    // Background commands: their output is a sign of life, and a server's first lines tell it apart.
    for (const [id, b] of st.background) {
      if (b.kind !== 'command' || !b.outputFile) continue;
      const ost = await statSafe(b.outputFile);
      if (!ost?.isFile()) continue;
      if (ost.mtimeMs > b.startedAt) b.outputAt = ost.mtimeMs;
      if ((b.headRead ?? 0) < Math.min(ost.size, HEAD_BYTES)) {
        const head = await readHeadSafe(b.outputFile, HEAD_BYTES);
        b.headRead = Math.min(ost.size, HEAD_BYTES);
        if (head && SERVING.test(head)) st.background.delete(id);
      }
    }
  }

  /** The subscription's windows (account-wide), as any session's plugin reported them. */
  limits(ctx: AdapterContext): AgentLimits | undefined {
    const windows = this.limitBook.windows(ctx.now());
    return windows.length ? { agent: this.id, agentLabel: this.label, windows } : undefined;
  }

  private addLimits(l: NonNullable<PulseFile['limits']>, now: number): void {
    if (typeof l.at !== 'number' || !Array.isArray(l.windows)) return;
    for (const w of l.windows) {
      if (!w || typeof w.kind !== 'string' || typeof w.percentUsed !== 'number') continue;
      const { label, windowMinutes } = claudeWindowLabel(w.kind);
      const reset = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : w.resetsAt;
      const resetsAt = typeof reset === 'number' && Number.isFinite(reset) ? reset : undefined;
      const series = l.samples?.[w.kind];
      if (Array.isArray(series)) {
        for (const pt of series) {
          if (Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number') this.limitBook.add({ label, usedPercent: pt[1], resetsAt, windowMinutes }, pt[0], now);
        }
      }
      this.limitBook.add({ label, usedPercent: w.percentUsed, resetsAt, windowMinutes }, l.at, now);
    }
  }

  /** Older Claude Code versions wrote subagents as top-level agent-*.jsonl files that reference the parent session. */
  private async readLegacyAgents(ctx: AdapterContext): Promise<void> {
    if (this.legacyAgents.size === 0) return;
    const bySession = new Map<string, ClaudeState>();
    for (const e of this.sessions.values()) bySession.set(e.state.sessionId, e.state);
    for (const [, a] of this.legacyAgents) {
      const res = await a.tail.read((rec) => {
        const sid = (rec as any)?.sessionId;
        const parent = typeof sid === 'string' ? bySession.get(sid) : undefined;
        if (parent) this.onRecord(parent, rec, ctx, true);
      });
      if (res.changed) a.updatedAt = ctx.now();
    }
  }

  private resolveTasks(st: ClaudeState): TaskItem[] {
    const own = st.taskDir?.tasks.filter((t) => !st.foreignTasks.has(t.id)) ?? [];
    if (own.length > 0) return own;
    if (st.tasks.size > 0) {
      return [...st.tasks.values()].sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));
    }
    return st.todos ?? [];
  }

  private toSession(st: ClaudeState, ctx: AdapterContext): AgentSession | undefined {
    if (!st.startedAt) return undefined;
    const now = ctx.now();
    const tasks = this.resolveTasks(st);
    const prog = progressOf(tasks);
    const allDone = prog.total > 0 && prog.done === prog.total;

    let status: AgentSession['status'];
    let detail: string | undefined;
    switch (st.phase) {
      case 'tool':
      case 'working':
        status = 'working';
        break;
      case 'error':
        status = 'error';
        detail = st.errorText;
        break;
      case 'interrupted':
        status = 'idle';
        detail = 'Interrupted';
        break;
      default:
        status = allDone ? 'done' : 'idle';
    }
    // A notification after the turn had ended that set nothing going: it was only shown.
    if (status === 'working' && !st.turnOpen && st.wokeAt === st.phaseAt && now - st.phaseAt > WAKE_GRACE_MS) {
      status = allDone ? 'done' : 'idle';
    }

    let lastSignal = st.updatedAt;
    // Where Kvali's plugin runs in the session its heartbeat is exact; the hooks, kept for Claude
    // Code versions that cannot load the plugin, would only repeat it less exactly.
    const live = st.pulse ? undefined : st.live;
    if (live?.at && live.at >= st.phaseAt - 1_000) {
      lastSignal = Math.max(lastSignal, live.at);
      const type = live.notificationType;
      const waiting =
        live.event === 'PermissionRequest' ||
        (live.event === 'Notification' &&
          (type ? WAITING_NOTIFICATIONS.has(type) : /permission|needs your|waiting for your input/i.test(live.message ?? '')));
      if (waiting) {
        status = 'waiting';
        detail = live.toolName ? `Needs approval: ${live.toolName}` : live.message ? truncate(live.message, 90) : 'Needs your input';
      } else if (live.event === 'StopFailure') {
        status = 'error';
        detail = live.message ? truncate(live.message, 90) : 'Stopped with an error';
      } else if (live.event === 'Stop' && status === 'working') {
        status = allDone ? 'done' : 'idle';
      } else if (live.event === 'UserPromptSubmit' && status !== 'working') {
        status = 'working';
      } else if (live.event === 'SessionEnd') {
        if (status === 'working') status = 'idle';
        detail = 'Session ended';
      }
    }

    // The answer left work running in the background: the session works until each one reports
    // back (Claude Code then wakes it with the result).
    const beat = st.pulse;
    let background: Activity | undefined;
    if (st.background.size > 0) {
      // They end with their session, a monitor at its deadline, and the plugin's count of agents
      // (written after the turn ended) is exact: those it no longer counts were stopped.
      const endedAt = Math.max(live?.event === 'SessionEnd' ? (live.at ?? 0) : 0, beat?.phase === 'ended' ? beat.at : 0);
      const counted = beat && typeof beat.background === 'number' && beat.at >= (st.turnEndedAt ?? 0) - 5_000 ? beat : undefined;
      for (const [id, b] of st.background) {
        if (b.startedAt <= endedAt || (counted?.background === 0 && b.kind === 'agent' && b.startedAt <= counted.at) || (b.until !== undefined && now > b.until)) {
          st.background.delete(id);
        }
      }
      // Transcripts and output silent for as long as a stuck session's: they ended unseen (closed, stopped).
      let lastWrite = st.updatedAt;
      for (const sub of st.subagents.values()) lastWrite = Math.max(lastWrite, sub.tail.modifiedAt);
      for (const b of st.background.values()) lastWrite = Math.max(lastWrite, b.outputAt ?? 0);
      const tasks = [...st.background.values()];
      if (tasks.length > 0 && !st.turnOpen && (status === 'idle' || status === 'done') && now - lastWrite < ctx.staleAfterMs) {
        status = 'working';
        detail = undefined;
        background = {
          kind: tasks.every((t) => t.kind === 'command') ? 'command' : tasks.some((t) => t.kind === 'agent' || t.kind === 'workflow') ? 'subagent' : 'tool',
          label: backgroundLabel(tasks),
          detail: truncate(tasks.map((t) => t.label).filter(Boolean).join(', '), 90) || undefined,
          startedAt: st.turnEndedAt ?? now,
        };
        lastSignal = Math.max(lastSignal, lastWrite);
      }
    }

    // A goal keeps the session going: when the model stops, a check decides whether it is met,
    // and while it is not, the model goes on. No check, or no going on, for a while: the goal
    // paused (an error, a limit, a hook), and Claude Code waits for the person.
    let goalWork: Activity | undefined;
    const goal = st.goal;
    if (goal?.state === 'active' && !background && !st.turnOpen && st.phase !== 'interrupted' && !st.limitStop && (status === 'idle' || status === 'done')) {
      const endedAt = st.turnEndedAt ?? 0;
      const spoke = goal.at >= endedAt;
      const since = spoke ? goal.at : endedAt;
      if (now - since < (spoke ? WAKE_GRACE_MS : GOAL_CHECK_MS)) {
        status = 'working';
        detail = undefined;
        goalWork = spoke
          ? { kind: 'thinking', label: 'Working toward the goal', startedAt: since }
          : { kind: 'other', label: 'Checking the goal', detail: truncate(goal.condition, 90), startedAt: since };
        lastSignal = Math.max(lastSignal, since);
      } else detail ??= 'Goal paused';
    }

    // The plugin's heartbeat is exact: it reports the model's stream and tools as they happen.
    let pulse: AgentSession['pulse'];
    if (beat && beat.at >= st.startedAt && PULSE_ACTIVE.has(beat.phase as PulsePhase)) {
      if (now - beat.at < PULSE_FRESH_MS) {
        pulse = { phase: beat.phase as PulsePhase, since: beat.since, at: beat.at, label: beat.label, detail: beat.detail, lastDataAt: beat.lastDataAt };
        lastSignal = Math.max(lastSignal, beat.at);
        if (beat.phase === 'needs-you') {
          status = 'waiting';
          detail = beat.label ? `Needs you: ${truncate(beat.label, 80)}` : 'Needs your input';
        } else if (status !== 'waiting' && (status !== 'error' || beat.since > st.phaseAt)) {
          // The model works again after an error (a retry, a new prompt): the heartbeat is newer.
          status = 'working';
          detail = undefined;
        }
      } else if (st.updatedAt <= beat.at + PULSE_FRESH_MS && (status === 'working' || status === 'waiting')) {
        // It was working, and both its heartbeat and its transcript went quiet: closed or frozen.
        pulse = { phase: 'gone', since: beat.at, at: beat.at };
        status = 'stale';
        detail = 'Claude Code stopped responding';
      }
    } else if (
      beat &&
      beat.at >= st.startedAt &&
      PULSE_ENDED.has(beat.phase) &&
      status === 'working' &&
      !background &&
      !goalWork &&
      beat.at >= (st.lastModelAt ?? 0) - 2_000 &&
      now - beat.at > PULSE_FRESH_MS
    ) {
      // The plugin saw the turn end, and the model has written nothing since: the transcript
      // only missed the end.
      status = beat.phase === 'error' ? 'error' : allDone ? 'done' : 'idle';
      if (beat.phase === 'interrupted') detail = 'Interrupted';
      else if (beat.phase === 'error') detail = st.errorText ?? 'Stopped with an error';
    }

    if (st.limitStop && status !== 'working' && status !== 'waiting' && status !== 'stale') {
      status = 'idle';
      detail = limitStopText(st.limitStop, now);
    }

    if (status === 'working') {
      const stale = staleness(lastSignal, ctx);
      if (stale) {
        status = 'stale';
        detail = stale;
      }
    }

    // Subagents whose transcripts were written in the last minute, by the files' own times: a
    // transcript read for the first time (Kvali just started) is not a sign of life.
    const activeSubagents = [...st.subagents.values()].filter((s) => s.tail.modifiedAt > 0 && now - s.tail.modifiedAt < 60_000).length;
    const window = /\[1m\]/i.test(st.model ?? '') || st.maxContext > 200_000 ? 1_000_000 : 200_000;
    const ownTitle = st.customTitle || st.aiTitle || st.summary;
    const title = ownTitle || st.firstPrompt || 'Untitled session';

    let activity = status === 'working' ? (background ?? goalWork ?? st.activity) : undefined;
    const loop = status === 'working' || status === 'stale' ? st.loops.current(now) : undefined;
    if (status === 'working' && st.phase === 'tool' && st.open.size > 0) activity = [...st.open.values()].pop();

    return {
      key: `claude-code:${st.sessionId}`,
      agent: 'claude-code',
      agentLabel: this.label,
      id: st.sessionId,
      title: truncate(title, 100),
      titleFromPrompt: !ownTitle && !!st.firstPrompt ? true : undefined,
      projectPath: st.launchCwd ? (findGitRoot(st.launchCwd) ?? st.launchCwd) : undefined,
      cwd: st.launchCwd,
      model: st.model,
      agentVersion: st.version,
      host: st.entrypoint === undefined ? undefined : st.entrypoint === 'cli' ? 'terminal' : /vscode|jetbrains|ide/.test(st.entrypoint) ? 'editor' : 'app',
      ranInEditor: st.ranInEditor || undefined,
      status,
      statusDetail: detail,
      limitStop: st.limitStop && status === 'idle' ? { ...st.limitStop } : undefined,
      startedAt: st.startedAt,
      updatedAt: Math.max(st.updatedAt, live?.at ?? 0),
      tasks,
      activity,
      tokens: { ...st.tokens },
      costUsd: st.pricedAll || st.costUsd > 0 ? st.costUsd : undefined,
      daily: st.daily,
      context: st.context !== undefined ? { used: st.context, window } : undefined,
      activeSubagents: activeSubagents || undefined,
      subagents: this.subagentsOf(st),
      goal: goal ? { condition: goal.condition, state: goal.state, reason: goal.reason, checks: goal.checks || undefined, setAt: goal.setAt, at: goal.at } : undefined,
      turns: st.turns,
      turn: st.turnStartedAt !== undefined ? { steps: st.turnSteps, startedAt: st.turnStartedAt } : undefined,
      current: status === 'working' || status === 'waiting' || status === 'stale' ? st.timer.current(tasks) : undefined,
      loop: loop
        ? {
            label: loop.label,
            detail: loop.detail,
            count: loop.count,
            sameError: loop.sameError,
            since: loop.since,
            tokens: loop.tokensAtStart !== undefined ? totalTokens(st.tokens) - loop.tokensAtStart : undefined,
          }
        : undefined,
      recent: st.recent.slice(0, 5),
      trouble: status === 'working' || status === 'stale' ? st.trouble : undefined,
      pulse,
      pushedByPlugin: beat?.push === true && beat.at >= st.startedAt ? true : undefined,
      sources: [st.file],
    };
  }
}

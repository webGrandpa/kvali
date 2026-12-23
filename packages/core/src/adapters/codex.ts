/**
 * OpenAI Codex adapter (CLI and IDE extension share the same files).
 *
 * Reads $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl (default ~/.codex).
 * Each line is `{ timestamp, type, payload }` where `type` is one of
 * `session_meta`, `turn_context`, `response_item`, `event_msg`, …
 *
 * - Progress: the `update_plan` tool call (`{ plan: [{ step, status }] }`). The tool is off since
 *   Codex 0.152 unless the config turns it on, which Kvali's setup does (hooks/plan-tools.ts).
 * - Tokens: `event_msg/token_count.info.total_token_usage` (running totals).
 * - Plan limits: `event_msg/token_count.rate_limits.primary|secondary`.
 * - Status: `task_started` → working, `task_complete` → idle, or an error when it names one,
 *   `turn_aborted` → interrupted. An open `request_user_input` call is a question on the screen.
 *   That it waits for an approval is not in the file: Kvali's hook in Codex says so
 *   (hooks/approvals.ts).
 *
 * Codex's newer models work in "code mode": they call their tools from short scripts
 * (`custom_tool_call` "exec": `await tools.exec_command({ cmd: "…" })`), and nothing else in the file
 * says what plan a script set. It is read from the script's text (util/js-calls.ts), and Kvali's
 * hook reports it as it was, also when the script worked it out. A script that takes long goes on as
 * a "cell", which the model looks after with `wait`.
 *
 * A subagent writes a file of its own: `session_meta.source.subagent`, with the session it belongs
 * to in `session_id`. It is no session of its own; its tokens, its approval prompts and that it
 * still works count for that session. A forked thread's file repeats the thread it came from, its
 * `session_meta` included, after its own.
 *
 * Compressed rollouts (`.jsonl.zst`) are archives older than 7 days and are skipped.
 *
 * Codex Desktop (originator "Codex Desktop") writes the same files. Its own helper threads, such
 * as the guardian that checks commands under "approve for me", are marked
 * `session_meta.source: { "subagent": … }` and are not sessions of their own. It writes no
 * `user_message` events: the title comes from the person's message among the `response_item`s.
 *
 * A rollout stays in the folder of the day its session began: a session resumed days later
 * (`codex resume`, the TUI's thread list) writes on in an older folder. Those folders are looked
 * through once a minute for files written within the active window.
 */
import path from 'node:path';
import type { AdapterContext, Candidate } from '../adapter.ts';
import { JsonlSessionAdapter, staleness } from '../adapter.ts';
import type { Activity, AgentSession, DailyUsage, RateLimitWindow, TaskItem, TaskStatus, TokenUsage } from '../model.ts';
import { progressOf, totalTokens } from '../model.ts';
import { ApprovalWatch, PlanWatch, type ApprovalWait } from '../hooks/approvals.ts';
import { findGitRoot, listDir, statSafe } from '../util/fs.ts';
import { contentText, firstLine, lookupTable, summarizeCommand, truncate } from '../util/text.ts';
import { TaskTimer } from '../util/task-timer.ts';
import { readCalls } from '../util/js-calls.ts';
import { addTaskDone, addWork, dayKey, parseTime } from '../util/time.ts';
import { LimitBook, type AgentLimits } from '../limits.ts';
import type { LimitStop } from '../util/limit-stop.ts';
import { limitStopText } from '../format.ts';
import { LoopWatch, loopKey } from '../util/loop-watch.ts';

/** What a script that takes long is doing, while the model waits for it. */
interface Cell {
  act: Activity;
  /** The plan it ends with, when it changes the plan as it goes. */
  endPlan?: TaskItem[];
}

interface CodexState {
  file: string;
  id: string;
  /** Its own `session_meta` was read; one that follows belongs to the thread it was forked from. */
  known?: boolean;
  /** For a subagent: the session it works for. */
  rootId?: string;
  /** Codex's own helper (its guardian, a review, a compaction), not an agent the session sent. */
  internal?: boolean;
  /** Forked from another thread: its token counts go on from that thread's, `inherited` once known. */
  forked?: boolean;
  inherited?: Record<string, number>;
  cwd?: string;
  model?: string;
  isSubagent: boolean;
  version?: string;
  /** Who started it: `codex_cli_rs` (the TUI), `codex_vscode`, `codex_exec`, … */
  originator?: string;
  title?: string;
  /** The person's first message among the transcript's items, for Codex Desktop, which writes no `user_message` events. */
  promptTitle?: string;
  startedAt?: number;
  updatedAt: number;
  tokens?: TokenUsage;
  prevTotal: number;
  prevCost: number;
  costUsd?: number;
  daily: Record<string, DailyUsage>;
  context?: { used: number; window?: number };
  rateLimits?: RateLimitWindow[];
  tasks: TaskItem[];
  /** When the plan was last set. */
  tasksAt: number;
  open: Map<string, Activity>;
  /** What tells a freeform tool's call apart from the next, for its loop: its input. */
  callKeys: Map<string, string>;
  /** Open calls that ask the person something. */
  asks: Set<string>;
  /** Open scripts that change the plan more than once: the plan each ends with. */
  endPlans: Map<string, TaskItem[]>;
  /** Scripts that go on while the model waits, by their cell's id; `cellCalls`: the calls that wait, with the cell's id. */
  cells: Map<string, Cell>;
  cellCalls: Map<string, string>;
  /** Commands that go on, by the id Codex gives their session. */
  shells: Map<string, Activity>;
  /** The error of the last command that failed inside the open script. */
  commandError?: string;
  activity?: Activity;
  phase: 'working' | 'idle' | 'interrupted' | 'error';
  phaseAt: number;
  errorText?: string;
  /** The last turn ended on the plan's usage limit. */
  limitStop?: LimitStop;
  /** The last turn proposed a plan (in Plan mode), which waits for the person's word. */
  planProposed?: boolean;
  turns: number;
  turnSteps: number;
  turnStartedAt?: number;
  timer: TaskTimer;
  recent: Activity[];
  /** Actions that keep failing the same way. */
  loops: LoopWatch;
  /** The previous record's time, for the day's work time. */
  lastRecordAt?: number;
  /** Its approval prompt, from Kvali's hook in Codex. */
  approvals: ApprovalWatch;
  waits?: ApprovalWait;
  /** The last plan Kvali's hook reported. */
  plans: PlanWatch;
  /** Codex's reviewer decides approvals ("approve for me"): none waits for the person. */
  autoReview: boolean;
}

/**
 * The failure in a tool's output, or undefined when it worked. Shell output arrives as JSON
 * (`{ output, metadata: { exit_code } }`) or as text that states the exit code.
 */
export function codexFailure(output: unknown): string | undefined {
  let text = typeof output === 'string' ? output : output && typeof output === 'object' ? JSON.stringify(output) : '';
  if (!text) return undefined;
  let code: number | undefined;
  try {
    const j = JSON.parse(text) as { output?: unknown; metadata?: { exit_code?: unknown } };
    if (j && typeof j === 'object' && typeof j.metadata?.exit_code === 'number') {
      code = j.metadata.exit_code;
      if (typeof j.output === 'string') text = j.output;
    }
  } catch {
    // text output
  }
  if (code === undefined) {
    const m = /^(?:Exit code:|Process exited with code)\s*(-?\d+)/m.exec(text);
    if (m) code = Number(m[1]);
  }
  return code !== undefined && code !== 0 ? text : undefined;
}

function planStatus(s: unknown): TaskStatus {
  if (s === 'completed') return 'completed';
  if (s === 'in_progress') return 'in_progress';
  return 'pending';
}

const planTasks = (plan: readonly { step?: unknown; status?: unknown }[]): TaskItem[] =>
  plan.map((item, i) => ({ id: String(i + 1), title: String(item?.step ?? ''), status: planStatus(item?.status) }));

/**
 * The plans a script sets with `update_plan`: the one it sets first, and the one it ends with when
 * it changes the plan as it goes. A plan that is worked out as the script runs is left out, and so
 * is one the script sets in place of another (`if (ok) … else …`).
 */
export function codePlans(js: string): { first?: TaskItem[]; last?: TaskItem[] } {
  const plans = readCalls(js, 'update_plan')
    .filter((c) => !c.instead)
    .map(({ given }) => {
      const plan = given instanceof Map ? (given.get('plan') as unknown) : undefined;
      if (!Array.isArray(plan)) return undefined;
      const items = plan.map((x) => (x instanceof Map ? { step: x.get('step') as unknown, status: x.get('status') as unknown } : {}));
      return items.every((x) => typeof x.step === 'string' && typeof x.status === 'string') ? planTasks(items) : undefined;
    });
  return { first: plans[0], last: plans.length > 1 ? plans[plans.length - 1] : undefined };
}

function windowLabel(minutes: unknown, fallback: string): string {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return fallback;
  if (minutes >= 10_000 && minutes <= 10_200) return 'Weekly';
  if (minutes >= 1_380 && minutes <= 1_500) return 'Daily';
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The usage limit a turn's error reports: "You’ve hit your usage limit. … or try again at 5:24 PM."
 * (another day: "at Dec 24th, 2026 9:05 AM"), in this computer's time.
 */
export function codexLimitStop(error: unknown, windows: readonly RateLimitWindow[] | undefined, at: number): LimitStop | undefined {
  const e = error as { message?: unknown; codex_error_info?: unknown } | undefined;
  if (e?.codex_error_info !== 'usage_limit_exceeded') return undefined;
  const full = windows?.filter((w) => w.usedPercent >= 100 && (w.resetsAt ?? Infinity) > at).sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
  const m = /\btry again at (?:([A-Z][a-z]{2}) (\d{1,2})[a-z]{2}, (\d{4}) )?(\d{1,2}):(\d{2}) (AM|PM)\b/i.exec(String(e.message ?? ''));
  let resetsAt: number | undefined;
  if (m) {
    const day = new Date(at);
    if (m[1]) day.setFullYear(Number(m[3]), Math.max(0, MONTHS.indexOf(m[1])), Number(m[2]));
    resetsAt = day.setHours((Number(m[4]) % 12) + (m[6]!.toUpperCase() === 'PM' ? 12 : 0), Number(m[5]), 0, 0);
  }
  const name = full && `${full.label === '5h' ? '5-hour' : full.label.toLowerCase()} limit`;
  return { at, limit: name ?? 'usage limit', resetsAt: resetsAt ?? full?.resetsAt };
}

/** An error in words: the message inside `{"error":{"message":"…"}}`, or the text itself. */
function errorWords(message: unknown): string {
  const text = typeof message === 'string' ? message.trim() : '';
  if (text.startsWith('{')) {
    const inner = parseArgs(text);
    const said = inner.error?.message ?? inner.message ?? inner.detail;
    if (typeof said === 'string' && said.trim()) return firstLine(said, 120);
  }
  return firstLine(text, 120) || 'Error';
}

/** How a script stands, by the first words of its output, and the cell it goes on as. */
function scriptState(output: unknown): { state: 'completed' | 'running' | 'stopped'; cell?: string } | undefined {
  const part = Array.isArray(output) ? (output[0] as { text?: unknown } | undefined)?.text : output;
  const m = typeof part === 'string' ? /^Script (?:(completed)|(failed|terminated|error)|running with cell ID (\S{1,80}))/.exec(part) : null;
  if (!m) return undefined;
  return m[3] ? { state: 'running', cell: m[3] } : { state: m[1] ? 'completed' : 'stopped' };
}

function parseArgs(raw: unknown): Record<string, any> {
  if (raw && typeof raw === 'object') return raw as Record<string, any>;
  if (typeof raw !== 'string') return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** A JavaScript cell that calls Codex's tools (`tools.exec_command(…)`), as Codex Desktop writes them. */
const CODE_CELL = /\btools\.[A-Za-z_]\w*\s*\(/;

/**
 * The command a code cell runs, for the card: a `cmd: "…"` it passes to a tool, or else the first
 * script it writes out with String.raw`…`. Undefined when the command is built some other way.
 */
export function codeCommand(js: string): string | undefined {
  const lit = /\bcmd\s*:\s*(?:(["'])((?:\\[\s\S]|(?!\1)[^\\])*)\1|`([^`]*)`)/.exec(js);
  if (lit) return lit[3] ?? lit[2]!.replace(/\\[nt]/g, ' ').replace(/\\(["'\\])/g, '$1');
  const raw = /String\.raw\s*`([^`]*)`/.exec(js);
  return raw?.[1];
}

function describeCodeCell(js: string, at: number, shells: ReadonlyMap<string, Activity>): Activity {
  const cmd = summarizeCommand(codeCommand(js));
  const tools = new Set([...js.matchAll(/\btools\.([A-Za-z_]\w*)\s*\(/g)].slice(0, 200).map((m) => m[1]!));
  const names = [...tools].filter((t) => t !== 'update_plan');
  if (names.some((t) => SHELL_TOOLS.test(t))) return { kind: 'command', label: 'Shell', detail: cmd, startedAt: at };
  if (tools.has('apply_patch')) return { kind: 'tool', label: 'Editing files', startedAt: at };
  if (tools.has('write_stdin')) {
    const shell = shells.get(/\bsession_id\s*:\s*(\d+)/.exec(js)?.[1] ?? '');
    if (shell) return { ...shell, startedAt: at };
  }
  if (tools.size && !names.length) return { kind: 'tool', label: 'Updating plan', startedAt: at };
  if (names.length === 1 && !cmd) return describeCodexCall(names[0]!, {}, at);
  return { kind: 'tool', label: 'Running code', detail: cmd, startedAt: at };
}

/** Codex's tools that run a command: `shell` (argv), `shell_command` (one line, PowerShell on Windows), `exec_command`, … */
const SHELL_TOOLS = /^(?:shell|shell_command|exec_command|exec|unified_exec|container\.exec|local_shell)$/;

function describeCodexCall(name: string, args: Record<string, any>, at: number): Activity {
  if (SHELL_TOOLS.test(name)) {
    return { kind: 'command', label: 'Shell', detail: summarizeCommand(args.command ?? args.cmd), startedAt: at };
  }
  if (LABELS[name]) return { ...LABELS[name], startedAt: at };
  // `mcp__github__create_issue`, `github__create_issue`
  const mcp = /^(?:mcp__)?(.+?)__(.+)$/.exec(name);
  return { kind: 'tool', label: mcp ? `${mcp[1]}: ${mcp[2]}` : name, startedAt: at };
}

const LABELS = lookupTable<Pick<Activity, 'kind' | 'label'>>({
  apply_patch: { kind: 'tool', label: 'Editing files' },
  update_plan: { kind: 'tool', label: 'Updating plan' },
  view_image: { kind: 'tool', label: 'Viewing image' },
  request_user_input: { kind: 'tool', label: 'Question' },
  request_user_input_async: { kind: 'tool', label: 'Question' },
  spawn_agent: { kind: 'subagent', label: 'Starting a subagent' },
  followup_task: { kind: 'subagent', label: 'Asking a subagent' },
  wait_agent: { kind: 'subagent', label: 'Waiting for subagents' },
  // Of a script or a command that began before Kvali saw the session; else that one's own label.
  wait: { kind: 'tool', label: 'Waiting for a script' },
  write_stdin: { kind: 'tool', label: 'Waiting for a command' },
});

function setPlan(st: CodexState, tasks: TaskItem[], at: number): void {
  st.tasks = tasks;
  st.tasksAt = at;
  st.timer.observe(tasks, at);
}

/** One more action of the agent's, for the card's list and the step's count. */
function took(st: CodexState, act: Activity): void {
  st.recent.unshift(act);
  if (st.recent.length > 6) st.recent.length = 6;
  st.timer.step();
}

/** The turn is over, and with it every call that was open. */
function closeCalls(st: CodexState, at: number): void {
  for (const a of [...st.open.values(), ...[...st.cells.values()].map((c) => c.act)]) a.endedAt ??= at;
  for (const m of [st.open, st.callKeys, st.asks, st.endPlans, st.cells, st.cellCalls]) m.clear();
}

/** How far back older day folders are looked through for resumed sessions, and how often. */
const RESUMED_DAYS = 90;
const RESUMED_SCAN_MS = 60_000;

export class CodexAdapter extends JsonlSessionAdapter<CodexState> {
  /** The account's plan windows, from every session's readings. */
  private readonly limitBook = new LimitBook();
  /** Rollouts in older day folders that were written lately: sessions resumed since they began. */
  private resumed: string[] = [];
  private resumedAt = -Infinity;
  /** Each session's subagents, by the session's id, as this poll found them. */
  private readonly teams = new Map<string, CodexState[]>();
  /** Rollouts a watched folder said were written: a session resumed in any day's folder shows at once. */
  private readonly written = new Set<string>();

  limits(ctx: AdapterContext): AgentLimits | undefined {
    const windows = this.limitBook.windows(ctx.now());
    return windows.length ? { agent: this.id, agentLabel: this.label, windows } : undefined;
  }

  readonly id = 'codex';
  readonly label = 'Codex';

  watchRoots(ctx: AdapterContext): string[] {
    return [path.join(ctx.env.CODEX_HOME || path.join(ctx.home, '.codex'), 'sessions')];
  }

  override changed(file: string | undefined): void {
    // A rollout, or a new day's folder (its first rollout follows); nothing else is written here.
    if (file && !/^rollout-.*\.jsonl$/.test(path.basename(file)) && /\.[A-Za-z]+$/.test(file)) return;
    super.changed(file);
    if (file && /^rollout-.*\.jsonl$/.test(path.basename(file))) {
      if (this.written.size >= 200) this.written.clear();
      this.written.add(file);
    }
  }

  protected async discover(ctx: AdapterContext): Promise<Candidate[]> {
    const home = ctx.env.CODEX_HOME || path.join(ctx.home, '.codex');
    const root = path.join(home, 'sessions');
    const now = ctx.now();
    const days = Math.max(1, Math.ceil(ctx.activeWindowMs / 86_400_000) + 1);
    const dirs = new Set<string>();
    for (let i = 0; i <= days; i += 1) {
      const d = new Date(now - i * 86_400_000);
      const pad = (n: number) => String(n).padStart(2, '0');
      dirs.add(path.join(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
      dirs.add(path.join(root, String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())));
    }
    const out: Candidate[] = [];
    const seen = new Set<string>();
    for (const dir of dirs) {
      for (const f of await listDir(dir)) {
        if (!f.isFile() || !f.name.startsWith('rollout-') || !f.name.endsWith('.jsonl')) continue;
        const file = path.join(dir, f.name);
        const st = await statSafe(file);
        if (st) {
          out.push({ path: file, mtimeMs: st.mtimeMs });
          seen.add(file);
        }
      }
    }
    // Sessions resumed days after they began write on in their first day's folder.
    if (now - this.resumedAt >= RESUMED_SCAN_MS) {
      this.resumedAt = now;
      const found: string[] = [];
      for (let i = days + 1; i <= RESUMED_DAYS; i += 1) {
        const d = new Date(now - i * 86_400_000);
        const pad = (n: number) => String(n).padStart(2, '0');
        for (const dir of new Set([
          path.join(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())),
          path.join(root, String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())),
        ])) {
          if (dirs.has(dir)) continue;
          for (const f of await listDir(dir)) {
            if (!f.isFile() || !f.name.startsWith('rollout-') || !f.name.endsWith('.jsonl')) continue;
            const file = path.join(dir, f.name);
            const st = await statSafe(file);
            if (st && now - st.mtimeMs < ctx.activeWindowMs) found.push(file);
          }
        }
      }
      this.resumed = found;
    }
    for (const file of [...this.resumed, ...this.written]) {
      if (seen.has(file)) continue;
      seen.add(file);
      const st = await statSafe(file);
      if (st) out.push({ path: file, mtimeMs: st.mtimeMs });
      else this.written.delete(file);
    }
    return out;
  }

  protected createState(file: string): CodexState {
    // "rollout-<time>-<thread id>.jsonl", or "…-<thread id>_<rollout id>.jsonl" for a reverted thread: the thread's id resumes it.
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.jsonl$/i.exec(file);
    const daily: Record<string, DailyUsage> = {};
    return {
      file,
      id: m ? m[1] : path.basename(file, '.jsonl'),
      isSubagent: false,
      updatedAt: 0,
      prevTotal: 0,
      prevCost: 0,
      daily,
      tasks: [],
      tasksAt: 0,
      open: new Map(),
      callKeys: new Map(),
      asks: new Set(),
      endPlans: new Map(),
      cells: new Map(),
      cellCalls: new Map(),
      shells: new Map(),
      phase: 'idle',
      phaseAt: 0,
      turns: 0,
      turnSteps: 0,
      timer: new TaskTimer((at) => addTaskDone(daily, at)),
      recent: [],
      loops: new LoopWatch(),
      approvals: new ApprovalWatch('codex'),
      plans: new PlanWatch(),
      autoReview: false,
    };
  }

  override async poll(ctx: AdapterContext): Promise<AgentSession[]> {
    this.teams.clear();
    const sessions = await super.poll(ctx);
    return sessions.map((s) => withTeam(s, this.teams.get(s.id), ctx));
  }

  protected override async afterRead(st: CodexState, ctx: AdapterContext): Promise<void> {
    st.waits = undefined;
    if (st.isSubagent && st.rootId) this.teams.set(st.rootId, [...(this.teams.get(st.rootId) ?? []), st]);
    if (!st.isSubagent) {
      // What the hook reported is the plan as it was set; the file may only hold the script that did.
      const plan = await st.plans.read(ctx, st.id);
      if (plan && plan.at > st.tasksAt) setPlan(st, planTasks(plan.steps), plan.at);
    }
    if (st.phase !== 'working') return;
    // Codex shows a subagent's prompt in the session's terminal; its hook names the subagent.
    await st.approvals.read(ctx, st.id);
    if (!st.autoReview) st.waits = await st.approvals.waiting(ctx, st.open, st.lastRecordAt ?? 0);
  }

  protected onRecord(st: CodexState, rec: unknown, ctx: AdapterContext): void {
    if (!rec || typeof rec !== 'object') return;
    const o = rec as Record<string, any>;
    const ts = parseTime(o.timestamp) ?? st.updatedAt;
    if (ts) {
      if (st.startedAt === undefined || ts < st.startedAt) st.startedAt = ts;
      if (ts > st.updatedAt) st.updatedAt = ts;
    }
    const p = o.payload;
    if (!p || typeof p !== 'object') return;
    if (ts) {
      // The agent's own items (calls, their output, reasoning, replies) close a stretch of its work.
      const agentWrote = o.type === 'response_item' && !(p.type === 'message' && p.role === 'user');
      if (agentWrote) addWork(st.daily, st.lastRecordAt, ts);
      if (st.lastRecordAt === undefined || ts > st.lastRecordAt) st.lastRecordAt = ts;
    }

    switch (o.type) {
      case 'session_meta': {
        // A forked thread's file goes on with a copy of the thread it came from: its first is its own.
        if (st.known) return;
        st.known = true;
        if (typeof p.id === 'string') st.id = p.id;
        if (typeof p.cwd === 'string') st.cwd = p.cwd;
        if (typeof p.cli_version === 'string') st.version = p.cli_version;
        if (typeof p.originator === 'string') st.originator = p.originator;
        else if (typeof p.source === 'string') st.originator = p.source;
        if (p.parent_thread_id || p.agent_role || p.agent_nickname) st.isSubagent = true;
        // Codex Desktop's guardian ({ "subagent": { "other": "guardian" } }), reviews, spawned agents.
        if (p.source && typeof p.source === 'object' && 'subagent' in p.source) st.isSubagent = true;
        st.internal = st.isSubagent && !(p.source?.subagent && typeof p.source.subagent === 'object' && 'thread_spawn' in p.source.subagent);
        st.forked = typeof p.forked_from_id === 'string';
        const root = p.session_id ?? p.parent_thread_id;
        if (st.isSubagent && typeof root === 'string' && root !== st.id) st.rootId = root;
        const started = parseTime(p.timestamp);
        if (started) st.startedAt = Math.min(st.startedAt ?? started, started);
        return;
      }
      case 'turn_context':
        if (typeof p.model === 'string') st.model = p.model;
        if (typeof p.cwd === 'string') st.cwd = p.cwd;
        if (p.approvals_reviewer !== undefined) st.autoReview = p.approvals_reviewer !== 'user' && p.approvals_reviewer !== null;
        return;
      case 'event_msg':
        this.onEvent(st, p, ts, ctx);
        return;
      case 'response_item':
        this.onItem(st, p, ts);
        return;
      default:
        return;
    }
  }

  private onEvent(st: CodexState, p: Record<string, any>, ts: number, ctx: AdapterContext): void {
    switch (p.type) {
      case 'task_started':
      case 'turn_started':
        st.phase = 'working';
        st.phaseAt = ts;
        st.turns += 1;
        st.turnSteps = 0;
        st.turnStartedAt = ts;
        st.limitStop = undefined;
        st.planProposed = undefined;
        st.activity = { kind: 'thinking', label: 'Thinking', startedAt: ts };
        return;
      case 'task_complete':
      case 'turn_complete':
        // A failed turn's error stands here (Codex 0.151 and later; 0.130 wrote it nowhere).
        if (p.error && typeof p.error === 'object') this.fail(st, p.error, ts);
        else st.phase = 'idle';
        st.phaseAt = ts;
        closeCalls(st, ts);
        return;
      case 'turn_aborted':
        st.phase = 'interrupted';
        st.phaseAt = ts;
        closeCalls(st, ts);
        st.loops.reset();
        return;
      case 'error':
        this.fail(st, p, ts);
        return;
      case 'item_completed':
        // What a script's command came to, and a plan proposed in Plan mode.
        if (p.item?.type === 'CommandExecution' && typeof p.item.exit_code === 'number' && p.item.exit_code !== 0) st.commandError = `exit ${p.item.exit_code}\n${String(p.item.aggregated_output ?? '')}`;
        else if (p.item?.type === 'Plan') st.planProposed = true;
        return;
      case 'user_message':
        if (typeof p.message === 'string' && p.message.trim()) {
          const said = codexPrompt(p.message);
          if (said) st.title ??= firstLine(said, 100);
          st.loops.reset();
          if (st.phase !== 'working') {
            st.phase = 'working';
            st.phaseAt = ts;
          }
        }
        return;
      case 'agent_message':
        st.activity = { kind: 'message', label: 'Writing a reply', startedAt: ts };
        return;
      case 'token_count':
        this.onTokenCount(st, p, ts, ctx);
        return;
      default:
        return;
    }
  }

  private fail(st: CodexState, error: Record<string, any>, ts: number): void {
    st.phase = 'error';
    st.phaseAt = ts;
    st.errorText = errorWords(error.message);
    st.limitStop = codexLimitStop(error, st.rateLimits, ts);
  }

  private onTokenCount(st: CodexState, p: Record<string, any>, ts: number, ctx: AdapterContext): void {
    const info = p.info;
    if (info?.total_token_usage) {
      const t = info.total_token_usage as Record<string, unknown>;
      if (st.forked) {
        // Older versions copy the other thread's records in as the fork begins, its counts included.
        const copied = ts - (st.startedAt ?? ts) < 1_000;
        const last = (info.last_token_usage ?? t) as Record<string, unknown>;
        if (copied || !st.inherited) st.inherited = Object.fromEntries(Object.keys(t).map((k) => [k, Math.max(0, (Number(t[k]) || 0) - (copied ? 0 : Number(last[k]) || 0))]));
        if (copied) return;
      }
      const count = (k: string): number => Math.max(0, (Number(t[k]) || 0) - (st.inherited?.[k] ?? 0));
      const cached = count('cached_input_tokens');
      const tokens: TokenUsage = {
        input: Math.max(0, count('input_tokens') - cached),
        cacheRead: cached,
        cacheWrite: count('cache_write_input_tokens'),
        output: count('output_tokens'),
        reasoning: count('reasoning_output_tokens'),
      };
      const total = tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
      const cost = ctx.pricing.cost(st.model, {
        input: tokens.input,
        output: tokens.output,
        cacheRead: tokens.cacheRead,
        cacheWrite5m: tokens.cacheWrite,
        cacheWrite1h: 0,
      });
      const bucket = (st.daily[dayKey(ts)] ??= { tokens: 0, costUsd: 0 });
      bucket.tokens += Math.max(0, total - st.prevTotal);
      if (cost !== undefined) bucket.costUsd += Math.max(0, cost - st.prevCost);
      st.prevTotal = total;
      st.prevCost = cost ?? 0;
      st.tokens = tokens;
      st.costUsd = cost;
      const last = info.last_token_usage;
      if (last) {
        const used = Number(last.total_tokens) || Number(last.input_tokens) + Number(last.output_tokens) || 0;
        const window = Number(info.model_context_window) || undefined;
        st.context = { used, window };
      }
    }
    const rl = p.rate_limits;
    if (rl && typeof rl === 'object') {
      const windows: RateLimitWindow[] = [];
      for (const [key, fallback] of [
        ['primary', '5h'],
        ['secondary', 'Weekly'],
      ] as const) {
        const w = rl[key];
        if (!w || typeof w.used_percent !== 'number') continue;
        const resetsAt =
          typeof w.resets_at === 'number'
            ? w.resets_at * 1000
            : typeof w.resets_in_seconds === 'number'
              ? ts + w.resets_in_seconds * 1000
              : undefined;
        windows.push({
          label: windowLabel(w.window_minutes, fallback),
          usedPercent: w.used_percent,
          resetsAt,
          windowMinutes: typeof w.window_minutes === 'number' ? w.window_minutes : undefined,
        });
      }
      if (windows.length) {
        st.rateLimits = windows;
        for (const w of windows) this.limitBook.add(w, ts, ctx.now());
      }
    }
  }

  private onItem(st: CodexState, p: Record<string, any>, ts: number): void {
    switch (p.type) {
      case 'function_call': {
        const name = String(p.name ?? 'tool');
        const args = parseArgs(p.arguments);
        if (name === 'update_plan' && Array.isArray(args.plan)) setPlan(st, planTasks(args.plan), ts);
        let act = describeCodexCall(typeof p.namespace === 'string' && p.namespace.startsWith('mcp__') ? `${p.namespace}__${name}` : name, args, ts);
        // While it waits for a script or a command that goes on, that is what it does.
        const cell = name === 'wait' ? st.cells.get(String(args.cell_id)) : undefined;
        const shell = cell?.act ?? (name === 'write_stdin' ? st.shells.get(String(args.session_id)) : undefined);
        if (shell) act = { ...shell, endedAt: undefined };
        if (typeof p.call_id === 'string') {
          st.open.set(p.call_id, act);
          if (cell) st.cellCalls.set(p.call_id, String(args.cell_id));
          if (name === 'request_user_input') st.asks.add(p.call_id);
        }
        st.activity = act;
        st.turnSteps += 1;
        if (name !== 'update_plan' && !shell) took(st, act);
        return;
      }
      case 'custom_tool_call': {
        // A freeform tool's input is plain text: for a shell, the command (Codex Desktop runs its commands this way).
        const name = String(p.name ?? 'tool');
        const input = typeof p.input === 'string' ? p.input : undefined;
        const code = input !== undefined && CODE_CELL.test(input);
        const act = code ? describeCodeCell(input!, ts, st.shells) : describeCodexCall(name, input !== undefined ? { command: input } : {}, ts);
        if (typeof p.call_id === 'string') {
          st.open.set(p.call_id, act);
          // Its whole input tells one call from the next, also two long scripts that begin alike.
          if (input) st.callKeys.set(p.call_id, `${act.kind === 'command' ? 'command' : name}:${input.slice(0, 2_000)}`);
          if (code && input!.includes('update_plan')) {
            const { first, last } = codePlans(input!);
            if (first) setPlan(st, first, ts);
            if (last) st.endPlans.set(p.call_id, last);
          }
        }
        st.commandError = undefined;
        st.activity = act;
        st.turnSteps += 1;
        if (act.label !== LABELS.update_plan!.label) took(st, act);
        return;
      }
      case 'local_shell_call': {
        const act: Activity = { kind: 'command', label: 'Shell', detail: summarizeCommand(p.action?.command), startedAt: ts };
        if (typeof p.call_id === 'string') st.open.set(p.call_id, act);
        st.activity = act;
        st.turnSteps += 1;
        return;
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        if (typeof p.call_id === 'string') this.onOutput(st, p.call_id, p.output, ts);
        st.activity = { kind: 'thinking', label: 'Thinking', startedAt: ts };
        return;
      }
      case 'web_search_call':
        st.activity = { kind: 'tool', label: 'Searching the web', detail: truncate(String(p.action?.query ?? ''), 70) || undefined, startedAt: ts };
        return;
      case 'reasoning':
        st.activity = { kind: 'thinking', label: 'Thinking', startedAt: ts };
        return;
      case 'message':
        if (p.role === 'user') {
          // Each part on its own: pasted files come as a part of their own, before the request.
          const parts: unknown[] = Array.isArray(p.content) ? p.content : [p.content];
          const said = parts.map((c) => codexPrompt(contentText(Array.isArray(c) ? c : [c]))).find((x) => x !== undefined);
          if (said) {
            st.promptTitle ??= firstLine(said, 100);
            st.loops.reset();
          }
          return;
        }
        if (p.role === 'assistant' && contentText(p.content).trim()) {
          st.activity = { kind: 'message', label: 'Writing a reply', startedAt: ts };
        }
        return;
      default:
        return;
    }
  }

  /** A call's result. A script or a command that goes on is remembered: the model asks for it again. */
  private onOutput(st: CodexState, call: string, output: unknown, ts: number): void {
    const act = st.open.get(call);
    const script = scriptState(output);
    const cellId = st.cellCalls.get(call);
    const cell = cellId !== undefined ? st.cells.get(cellId) : act && { act, endPlan: st.endPlans.get(call) };
    if (script?.state === 'running') {
      if (cell && script.cell) st.cells.set(script.cell, cell);
    } else {
      // The plan it changed on its way holds once it got to its end.
      if (script?.state === 'completed' && cell?.endPlan && st.tasksAt <= (cell.act.startedAt ?? 0)) setPlan(st, cell.endPlan, ts);
      if (cellId !== undefined) st.cells.delete(cellId);
      if (cell) cell.act.endedAt = ts;
      if (act) {
        act.endedAt = ts;
        const failure = codexFailure(output) ?? (script ? st.commandError : undefined);
        st.loops.observe(st.callKeys.get(call) ?? loopKey(act), act, failure, ts, st.tokens ? totalTokens(st.tokens) : undefined);
      }
    }
    if (act?.kind === 'command') {
      const parts = Array.isArray(output) ? output.slice(0, 4).map((p) => (p as { text?: unknown } | null)?.text) : [output];
      const id = parts.map((t) => (typeof t === 'string' ? /(?:running with session ID |"session_id":\s*)(\d{1,12})/.exec(t.slice(0, 2_000))?.[1] : undefined)).find((x) => x);
      if (id) {
        if (st.shells.size >= 50) st.shells.clear();
        st.shells.set(id, act);
      }
    }
    st.commandError = undefined;
    st.open.delete(call);
    st.callKeys.delete(call);
    st.asks.delete(call);
    st.endPlans.delete(call);
    st.cellCalls.delete(call);
  }

  protected toSession(st: CodexState, ctx: AdapterContext): AgentSession | undefined {
    if (!st.startedAt || st.isSubagent) return undefined;
    const prog = progressOf(st.tasks);
    let status: AgentSession['status'];
    let detail: string | undefined;
    switch (st.phase) {
      case 'working':
        status = 'working';
        break;
      case 'error':
        // Stopped at the plan's limit, it can go on once that resets: no failure of the session's.
        status = st.limitStop ? 'idle' : 'error';
        detail = st.limitStop ? limitStopText(st.limitStop, ctx.now()) : st.errorText;
        break;
      case 'interrupted':
        status = 'idle';
        detail = 'Interrupted';
        break;
      default:
        status = prog.total > 0 && prog.done === prog.total ? 'done' : 'idle';
    }
    const asked = st.asks.size ? st.open.get([...st.asks][0]!) : undefined;
    if (status === 'working' && st.waits) {
      status = 'waiting';
      detail = `Needs approval: ${st.waits.label}`;
    } else if (status === 'working' && asked) {
      status = 'waiting';
      detail = 'Asked you a question';
    } else if (st.phase === 'idle' && st.planProposed) {
      // Nothing tells whether you have answered it since, so it does not count as waiting for you.
      detail = 'Plan ready for your review';
    } else if (status === 'working') {
      const stale = staleness(st.updatedAt, ctx);
      if (stale) {
        status = 'stale';
        detail = stale;
      }
    }
    const activity = status === 'waiting' ? (st.waits ? st.waits.act : asked) : status === 'working' ? ([...st.open.values()].pop() ?? st.activity) : undefined;
    return {
      key: `codex:${st.id}`,
      agent: 'codex',
      agentLabel: this.label,
      id: st.id,
      title: st.title ?? st.promptTitle ?? 'Untitled session',
      titleFromPrompt: (st.title ?? st.promptTitle) !== undefined ? true : undefined,
      projectPath: st.cwd ? (findGitRoot(st.cwd) ?? st.cwd) : undefined,
      cwd: st.cwd,
      model: st.model,
      agentVersion: st.version,
      host: codexHost(st.originator),
      status,
      statusDetail: detail,
      startedAt: st.startedAt,
      updatedAt: st.updatedAt,
      tasks: st.tasks,
      activity,
      tokens: st.tokens ? { ...st.tokens } : undefined,
      costUsd: st.costUsd,
      daily: st.daily,
      context: st.context,
      rateLimits: st.rateLimits,
      turns: st.turns,
      turn: st.turnStartedAt !== undefined ? { steps: st.turnSteps, startedAt: st.turnStartedAt } : undefined,
      current: status === 'working' || status === 'stale' ? st.timer.current(st.tasks) : undefined,
      loop: loopOf(st, status, ctx.now()),
      limitStop: st.phase === 'error' ? st.limitStop : undefined,
      recent: st.recent.slice(0, 5),
      sources: [st.file],
    };
  }
}

/** The session with its subagents: what they used, and that they work or wait for you while it may have nothing to do. */
function withTeam(s: AgentSession, team: readonly CodexState[] | undefined, ctx: AdapterContext): AgentSession {
  if (!team) return s;
  const daily: Record<string, DailyUsage> = { ...s.daily };
  let { tokens, costUsd, updatedAt, status, statusDetail, activity } = s;
  for (const m of team) {
    if (m.tokens) {
      const sum = { ...(tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }) };
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const) sum[k] = (sum[k] ?? 0) + (m.tokens[k] ?? 0);
      tokens = sum;
    }
    if (m.costUsd !== undefined) costUsd = (costUsd ?? 0) + m.costUsd;
    for (const [day, u] of Object.entries(m.daily)) daily[day] = { ...daily[day], tokens: (daily[day]?.tokens ?? 0) + u.tokens, costUsd: (daily[day]?.costUsd ?? 0) + u.costUsd };
  }
  const active = team.filter((m) => m.phase === 'working' && !m.internal && !staleness(m.updatedAt, ctx));
  const asking = active.find((m) => m.waits);
  if (asking) {
    status = 'waiting';
    statusDetail = `Needs approval: ${asking.waits!.label}`;
    activity = asking.waits!.act;
  } else if (active.length && (status === 'stale' || ((status === 'idle' || status === 'done') && !statusDetail))) {
    status = 'working';
    statusDetail = undefined;
    activity = { ...LABELS.wait_agent!, startedAt: Math.min(...active.map((m) => m.phaseAt)) };
  }
  if (active.length) updatedAt = Math.max(updatedAt, ...active.map((m) => m.updatedAt));
  return { ...s, tokens, costUsd, daily, updatedAt, status, statusDetail, activity, activeSubagents: active.length || undefined };
}

/**
 * The person's own words in a user message, or undefined for what Codex writes there itself: its
 * context (`<environment_context>`, `<user_instructions>`, AGENTS.md). From an editor, the request
 * follows the editor's context ("# Context from my IDE setup: … ## My request for Codex:").
 */
export function codexPrompt(text: string): string | undefined {
  let t = text.trim();
  const req = /^#{1,3}\s*My request for Codex:?[ \t]*$/im.exec(t);
  if (req) t = t.slice(req.index + req[0].length).trim();
  // Codex's own headings over what it adds: "# Context from my IDE setup:", "# Files pasted by the user:", …
  else if (/^#\s*(?:Context from my IDE setup|[^\n]*\bby the user)\b[^\n]*$/im.test(t.split('\n', 1)[0] ?? '')) return undefined;
  if (!t || t.startsWith('<') || /^#\s*AGENTS\.md\b/i.test(t)) return undefined;
  return t;
}

/** Where a session runs, by the program that started it: `codex_cli_rs`, `codex_vscode`, `Codex Desktop`, `codex_exec`, … */
function codexHost(originator: string | undefined): AgentSession['host'] {
  if (originator === undefined) return undefined;
  if (/desktop/i.test(originator)) return 'app';
  if (/vscode|ide/.test(originator)) return 'editor';
  if (/exec|mcp|sdk/.test(originator)) return 'app';
  return 'terminal';
}

function loopOf(st: CodexState, status: AgentSession['status'], now: number): AgentSession['loop'] {
  const l = status === 'working' || status === 'stale' ? st.loops.current(now) : undefined;
  if (!l) return undefined;
  return {
    label: l.label,
    detail: l.detail,
    count: l.count,
    sameError: l.sameError,
    since: l.since,
    tokens: l.tokensAtStart !== undefined && st.tokens ? totalTokens(st.tokens) - l.tokensAtStart : undefined,
  };
}

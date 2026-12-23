/**
 * Qwen Code adapter.
 *
 * Each session is one JSONL file, `<base>/projects/<project>/chats/<session id>.jsonl`, where
 * `<base>` is `QWEN_RUNTIME_DIR`, `QWEN_HOME` or `~/.qwen` (older versions wrote to
 * `<base>/tmp/<project>/chats/`). Lines are records `{type, subtype?, timestamp, cwd, message, …}`:
 *
 * - `user`, `assistant` and `tool_result` hold the conversation, in Gemini's format (`parts` with
 *   `text`, `functionCall`, `functionResponse`) and, on replies, `usageMetadata`.
 * - `system` records say what else happened: `custom_title`, `turn_result`, `parent_session`,
 *   `goal_state`, and `ui_telemetry` with the lifecycle of each model request and tool call.
 * - `<session id>.runtime.json` beside it names the process that serves the session.
 *
 * - Status: a tool call that waits for approval is recorded like one that runs. Sessions of an
 *   editor or a daemon also record a `tool_lifecycle` "started" event when it begins: the gap
 *   before it is the approval prompt. The terminal records no such event (0.31): there a command
 *   that is not among the running processes, or an edit that takes this long, waits for a yes.
 * - Progress: the latest `todo_write` call (`{ todos: [{ id, content, status }] }`). The tool is
 *   off unless Qwen Code's settings turn it on (hooks/plan-tools.ts).
 * - Tools offered on demand are called through `tool_call` (`{ name, arguments }`).
 * - Records of subagents (`isSidechain`, `agentId`) are not the session's own.
 */
import os from 'node:os';
import path from 'node:path';
import { JsonlSessionAdapter, staleness, type AdapterContext, type Candidate } from '../adapter.ts';
import type { Activity, AgentSession, DailyUsage, SessionGoal, SubagentRun, TaskItem, TaskStatus, TokenUsage } from '../model.ts';
import { emptyTokens, progressOf, totalTokens } from '../model.ts';
import { findGitRoot, listDir, readJsonSafe, statSafe } from '../util/fs.ts';
import { LoopWatch, loopKey } from '../util/loop-watch.ts';
import { TaskTimer } from '../util/task-timer.ts';
import { contentText, errorMessage, firstLine, inFolder, stripInjectedTags, summarizeCommand, truncate } from '../util/text.ts';
import { addTaskDone, addWork, dayKey, parseTime } from '../util/time.ts';

interface OpenCall {
  name: string;
  act: Activity;
  /** Its execution began: a `tool_lifecycle` record, or the running command, said so. */
  started: boolean;
  /** Since when its command was not among the running processes. */
  absentAt?: number;
  /** The plan it writes, once Qwen Code has taken it. */
  todos?: TaskItem[];
}

export interface QwenState {
  file: string;
  id: string;
  cwd?: string;
  version?: string;
  model?: string;
  startedAt?: number;
  updatedAt: number;
  /** Set with `/rename`, or made by Qwen Code from the conversation. */
  customTitle?: string;
  firstPrompt?: string;
  /** The session that started this one (`create_sub_session`). */
  parent?: string;
  /** Which integration started it, when not the terminal: an editor, a daemon. */
  source?: string;
  /** The person's (or a trigger's) message has no final reply yet. */
  turnOpen: boolean;
  open: Map<string, OpenCall>;
  /** This session records when each tool call starts to run. */
  lifecycle: boolean;
  /** The call that waits for a yes, in a session that does not. */
  asks?: OpenCall;
  /** `plan`, `default`, `auto-edit`, `auto` or `yolo`. */
  mode?: string;
  stopped: boolean;
  /** The last model request failed; a retry clears it. */
  failed?: { message: string; at: number };
  tokens: TokenUsage;
  costUsd: number;
  priced: boolean;
  daily: Record<string, DailyUsage>;
  context?: { used: number; window?: number };
  tasks: TaskItem[];
  timer: TaskTimer;
  loops: LoopWatch;
  recent: Activity[];
  turn?: { steps: number; startedAt: number };
  turns: number;
  /** The subagents of the latest request, by the call that started them. */
  runs: Map<string, SubagentRun>;
  goal?: SessionGoal;
  lastRecordAt?: number;
  pid?: number;
  /** Whether the process in the runtime file is there, when it can be told. */
  alive?: boolean;
  aliveCheckedAt: number;
}

const SHELL = 'run_shell_command';
const EDITS = new Set(['edit', 'write_file', 'notebook_edit']);
const ASKS = new Set(['ask_user_question', 'ask_user_question_async', 'wait_for_user_input', 'exit_plan_mode', 'team_plan_approval', 'propose_goal']);
/** A call recorded and not started for this long waits for the person; `auto` mode's own check takes longer. */
const APPROVAL_AFTER_MS = 3_000;
const AUTO_APPROVAL_AFTER_MS = 15_000;
/** A failed request that is not retried within this ended the turn. */
const RETRY_WAIT_MS = 5_000;
const MAX_RUNS = 8;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function todoStatus(s: unknown): TaskStatus {
  return s === 'completed' ? 'completed' : s === 'in_progress' ? 'in_progress' : 'pending';
}

function toolAct(name: string, args: Record<string, any>, at: number, cwd: string | undefined): Activity {
  const d = (v: unknown) => (typeof v === 'string' && v ? truncate(v, 80) : undefined);
  const f = (v: unknown) => d(inFolder(v, cwd));
  switch (name) {
    case SHELL:
      return { kind: 'command', label: 'Shell', detail: summarizeCommand(args.command), startedAt: at };
    case 'read_file':
    case 'zoom_image':
      return { kind: 'tool', label: 'Read', detail: f(args.file_path ?? args.absolute_path), startedAt: at };
    case 'write_file':
      return { kind: 'tool', label: 'Write', detail: f(args.file_path), startedAt: at };
    case 'edit':
    case 'notebook_edit':
      return { kind: 'tool', label: 'Edit', detail: f(args.file_path ?? args.notebook_path), startedAt: at };
    case 'grep_search':
    case 'glob':
      return { kind: 'tool', label: 'Search', detail: d(args.pattern), startedAt: at };
    case 'list_directory':
      return { kind: 'tool', label: 'List files', detail: f(args.path), startedAt: at };
    case 'web_fetch':
      return { kind: 'tool', label: 'Fetch', detail: d(args.url), startedAt: at };
    case 'web_search':
      return { kind: 'tool', label: 'Web search', detail: d(args.query), startedAt: at };
    case 'agent':
      return { kind: 'subagent', label: 'Subagent', detail: d(args.description), startedAt: at };
    case 'todo_write':
      return { kind: 'tool', label: 'Update plan', startedAt: at };
    case 'skill':
      return { kind: 'tool', label: 'Skill', detail: d(args.skill ?? args.name), startedAt: at };
    case 'monitor':
      return { kind: 'command', label: 'Monitor', detail: d(args.description) ?? summarizeCommand(args.command), startedAt: at };
    case 'exec':
      return { kind: 'tool', label: 'Running code', startedAt: at };
    case 'tool_search':
      return { kind: 'tool', label: 'Look up a tool', startedAt: at };
    case 'exit_plan_mode':
      return { kind: 'tool', label: 'Plan', startedAt: at };
    case 'ask_user_question':
    case 'ask_user_question_async':
    case 'wait_for_user_input':
      return { kind: 'tool', label: 'Question', startedAt: at };
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
      return { kind: 'tool', label: mcp ? `${mcp[1]}: ${mcp[2]}` : name, startedAt: at };
    }
  }
}

/** Why a finished call failed, if it did. A command that exits non-zero is recorded as a success. */
function failureOf(name: string, status: unknown, response: any): string | undefined {
  const text = str(response?.error) ?? errorMessage(response?.error) ?? str(response?.output) ?? '';
  if (status === 'error') return text.slice(-600) || 'Tool error';
  if (name !== SHELL) return undefined;
  const m = /^Exit Code:[ \t]*(-?\d+)/im.exec(text);
  return m && Number(m[1]) !== 0 ? text.slice(-600) : undefined;
}

function goalOf(payload: any, at: number): SessionGoal | undefined {
  const g = payload?.snapshot?.goal;
  const condition = str(g?.objective);
  if (!condition) return undefined;
  const state = g.status === 'complete' ? 'met' : g.status === 'active' || g.status === 'paused' ? 'active' : 'failed';
  return {
    condition,
    state,
    reason: g.status === 'paused' ? 'Paused' : g.status === 'usage_limited' ? 'Its token budget is used' : g.status === 'blocked' ? 'Blocked' : undefined,
    checks: num(g.turnCount) || undefined,
    setAt: parseTime(g.createdAt) ?? at,
    at,
  };
}

export function createQwenState(file: string): QwenState {
  const daily: Record<string, DailyUsage> = {};
  return {
    file,
    id: path.basename(file, '.jsonl'),
    updatedAt: 0,
    turnOpen: false,
    open: new Map(),
    lifecycle: false,
    stopped: false,
    tokens: emptyTokens(),
    costUsd: 0,
    priced: false,
    daily,
    tasks: [],
    timer: new TaskTimer((at) => addTaskDone(daily, at)),
    loops: new LoopWatch(),
    recent: [],
    turns: 0,
    runs: new Map(),
    aliveCheckedAt: 0,
  };
}

function closeCall(st: QwenState, id: string, at: number, status?: SubagentRun['status']): OpenCall | undefined {
  const call = st.open.get(id);
  st.open.delete(id);
  if (call) call.act.endedAt ??= at;
  const run = st.runs.get(id);
  if (run && status && !run.background) {
    run.status = status;
    run.endedAt = at;
  }
  return call;
}

/** Folds one record into the state. `price` estimates a request's cost at API prices. */
export function applyQwenRecord(st: QwenState, rec: unknown, price: (model: string | undefined, u: TokenUsage) => number | undefined): void {
  if (!rec || typeof rec !== 'object') return;
  const r = rec as Record<string, any>;
  if (r.isSidechain === true || typeof r.agentId === 'string') return;
  const at = parseTime(r.timestamp) ?? st.updatedAt;
  if (at) {
    if (st.startedAt === undefined || at < st.startedAt) st.startedAt = at;
    if (at > st.updatedAt) st.updatedAt = at;
  }
  if (typeof r.cwd === 'string' && r.cwd) st.cwd = r.cwd;
  if (typeof r.version === 'string') st.version = r.version;
  const parts: any[] = Array.isArray(r.message?.parts) ? r.message.parts : [];
  const work = () => {
    addWork(st.daily, st.lastRecordAt, at);
    st.lastRecordAt = Math.max(st.lastRecordAt ?? 0, at);
  };

  switch (r.type) {
    case 'user': {
      const mode = str(r.executionContext?.approvalMode);
      if (mode) st.mode = mode;
      if (typeof r.executionContext?.modelId === 'string') st.model = r.executionContext.modelId;
      // Messages between agents, and notices not handed to the model yet, start no turn.
      if (r.subtype === 'agent_message' || r.subtype === 'agent_mention' || (r.subtype === 'notification' && !r.deliveredTurn)) return;
      const person = r.subtype === undefined || r.subtype === 'mid_turn_user_message';
      st.turnOpen = true;
      st.stopped = false;
      st.failed = undefined;
      st.lastRecordAt = Math.max(st.lastRecordAt ?? 0, at);
      if (!person) return;
      const text = stripInjectedTags(contentText(parts.filter((p) => p?.thought !== true))).trim();
      if (text && !st.firstPrompt && !text.startsWith('/')) st.firstPrompt = firstLine(text, 100);
      st.turns += 1;
      st.turn = { steps: 0, startedAt: at };
      st.loops.reset();
      if (st.goal && st.goal.state !== 'active') st.goal = undefined;
      for (const [id, run] of st.runs) if (run.status !== 'running') st.runs.delete(id);
      return;
    }
    case 'assistant': {
      work();
      st.failed = undefined;
      st.stopped = false;
      if (typeof r.model === 'string') st.model = r.model;
      const u = r.usageMetadata;
      if (u && typeof u === 'object') {
        const prompt = num(u.promptTokenCount);
        const cacheRead = Math.min(prompt, num(u.cachedContentTokenCount));
        const reasoning = num(u.thoughtsTokenCount);
        // Providers differ on whether the reply's count includes its reasoning: the total tells.
        const output = Math.max(num(u.candidatesTokenCount), num(u.totalTokenCount) - prompt, 0) || reasoning;
        const usage: TokenUsage = { input: prompt - cacheRead, output, cacheRead, cacheWrite: 0, reasoning };
        st.tokens.input += usage.input;
        st.tokens.output += output;
        st.tokens.cacheRead += cacheRead;
        st.tokens.reasoning = (st.tokens.reasoning ?? 0) + reasoning;
        if (prompt) st.context = { used: prompt, window: num(r.contextWindowSize) || undefined };
        const cost = price(st.model, usage);
        if (cost !== undefined) {
          st.priced = true;
          st.costUsd += cost;
        }
        const b = (st.daily[dayKey(at || Date.now())] ??= { tokens: 0, costUsd: 0 });
        b.tokens += totalTokens(usage);
        b.costUsd += cost ?? 0;
      }
      let calls = 0;
      for (const p of parts) {
        const fc = p?.functionCall;
        if (!fc || typeof fc.name !== 'string') continue;
        calls += 1;
        let args = fc.args && typeof fc.args === 'object' ? fc.args : {};
        let name: string = fc.name;
        if (name === 'tool_call' && typeof args.name === 'string') {
          name = args.name;
          args = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
        }
        const id = str(fc.id) ?? `${r.uuid ?? at}:${calls}`;
        const act = toolAct(name, args, at, st.cwd);
        const call: OpenCall = { name, act, started: false };
        st.open.set(id, call);
        if (st.turn) st.turn.steps += 1;
        if (name === 'todo_write') {
          if (Array.isArray(args.todos)) {
            call.todos = args.todos
              .filter((t: any) => typeof t?.content === 'string' && t.content.trim())
              .map((t: any, i: number) => ({ id: str(t.id) ?? String(i + 1), title: t.content.trim(), status: todoStatus(t.status) }));
          }
          continue;
        }
        st.timer.step();
        if (st.recent[0]) st.recent[0].endedAt ??= at;
        st.recent.unshift(act);
        if (st.recent.length > 6) st.recent.length = 6;
        if (name === 'agent') {
          st.runs.set(id, {
            label: truncate(str(args.description) ?? firstLine(String(args.prompt ?? 'Subagent'), 80), 120),
            type: str(args.subagent_type),
            status: 'running',
            background: args.run_in_background === true ? true : undefined,
            startedAt: at,
          });
        }
      }
      st.turnOpen = calls > 0;
      return;
    }
    case 'tool_result': {
      work();
      const status = r.toolCallResult?.status;
      for (const p of parts) {
        const fr = p?.functionResponse;
        const id = str(fr?.id) ?? str(r.toolCallResult?.callId);
        if (!id) continue;
        const call = closeCall(st, id, at, status === 'error' ? 'failed' : status === 'cancelled' ? 'stopped' : 'done');
        if (call?.todos && status !== 'error' && status !== 'cancelled') {
          st.tasks = call.todos;
          st.timer.observe(st.tasks, at);
        }
        if (call && status !== 'cancelled') st.loops.observe(loopKey(call.act), call.act, failureOf(call.name, status, fr?.response), at, totalTokens(st.tokens));
      }
      // Saying no to a tool call, or Esc, ends the turn; anything else goes back to the model.
      st.turnOpen = status !== 'cancelled' || st.open.size > 0;
      st.stopped = status === 'cancelled' && st.open.size === 0;
      return;
    }
    case 'system':
      applySystem(st, r.subtype, r.systemPayload, at);
      return;
    default:
      return;
  }
}

function applySystem(st: QwenState, subtype: unknown, p: any, at: number): void {
  if (!p || typeof p !== 'object') return;
  switch (subtype) {
    case 'custom_title':
      if (typeof p.customTitle === 'string') st.customTitle = p.customTitle.trim() || undefined;
      return;
    case 'parent_session':
      st.parent = str(p.parentSessionId);
      return;
    case 'session_source':
      st.source = str(p.sourceType);
      return;
    case 'session_model':
      if (typeof p.modelId === 'string') st.model = p.modelId;
      return;
    case 'session_approval_mode':
      st.mode = str(p.mode) ?? st.mode;
      return;
    case 'goal_state':
      st.goal = goalOf(p, at);
      return;
    case 'turn_result':
      st.turnOpen = false;
      st.open.clear();
      st.stopped = p.state === 'cancelled';
      // The turn is over: no retry will follow.
      st.failed = p.state === 'error' ? { message: firstLine(str(p.error?.message) ?? 'The turn failed', 140), at: at - RETRY_WAIT_MS } : undefined;
      return;
    case 'notification':
    case 'background_task_completed': {
      const task = p.backgroundTask;
      const run = typeof task?.toolUseId === 'string' ? st.runs.get(task.toolUseId) : undefined;
      if (run) {
        run.status = /fail|error/i.test(String(task.status)) ? 'failed' : /cancel|stop|kill/i.test(String(task.status)) ? 'stopped' : 'done';
        run.endedAt = at;
      }
      return;
    }
    case 'ui_telemetry':
      applyTelemetry(st, p.uiEvent, at);
      return;
    default:
      return;
  }
}

function applyTelemetry(st: QwenState, e: any, at: number): void {
  // A subagent's requests and calls are its own.
  if (!e || typeof e !== 'object' || typeof e.subagentId === 'string' || typeof e.subagent_name === 'string') return;
  switch (e['event.name']) {
    case 'tool_lifecycle': {
      st.lifecycle = true;
      const call = typeof e.callId === 'string' ? st.open.get(e.callId) : undefined;
      if (!call) return;
      if (e.phase === 'started') {
        call.started = true;
        call.act.startedAt = parseTime(e.startedAt) ?? at;
      }
      return;
    }
    case 'request_lifecycle': {
      if (e.phase === 'started') {
        st.failed = undefined;
        return;
      }
      if (e.outcome === 'cancelled' || e.outcome === 'interrupted') {
        // Esc while the model was answering.
        st.turnOpen = false;
        st.stopped = true;
      } else if (e.outcome === 'error') st.failed = { message: st.failed?.message ?? 'The model request failed', at };
      return;
    }
    case 'qwen-code.api_error': {
      const message = errorMessage(e.error_message ?? e.error ?? e.error_type);
      st.failed = { message: firstLine(message ?? 'API error', 140), at };
      return;
    }
    default:
      return;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const CHAT_FILE = /[\\/]chats[\\/][^\\/]+\.jsonl$/;

export class QwenCodeAdapter extends JsonlSessionAdapter<QwenState> {
  readonly id = 'qwen-code';
  readonly label = 'Qwen Code';
  /** Sessions another session started, at work now: parent id → their ids. */
  private readonly children = new Map<string, Set<string>>();

  private bases(ctx: AdapterContext): string[] {
    return [...new Set([ctx.env.QWEN_RUNTIME_DIR, ctx.env.QWEN_HOME, path.join(ctx.home, '.qwen')].filter((d): d is string => !!d))];
  }

  watchRoots(ctx: AdapterContext): string[] {
    return this.bases(ctx).flatMap((b) => [path.join(b, 'projects'), path.join(b, 'tmp')]);
  }

  override changed(file: string | undefined): void {
    // A chat, or a new folder one goes into; not the logs and snapshots beside them.
    if (file && !CHAT_FILE.test(file) && /\.[A-Za-z]+$/.test(file)) return;
    super.changed(file);
  }

  protected async discover(ctx: AdapterContext): Promise<Candidate[]> {
    const now = ctx.now();
    const out: Candidate[] = [];
    for (const root of this.watchRoots(ctx)) {
      for (const project of await listDir(root)) {
        if (!project.isDirectory()) continue;
        const chats = path.join(root, project.name, 'chats');
        for (const f of await listDir(chats)) {
          if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
          const file = path.join(chats, f.name);
          const st = await statSafe(file);
          if (st && now - st.mtimeMs <= ctx.activeWindowMs) out.push({ path: file, mtimeMs: st.mtimeMs });
        }
      }
    }
    return out;
  }

  protected createState(file: string): QwenState {
    return createQwenState(file);
  }

  protected onRecord(st: QwenState, record: unknown, ctx: AdapterContext): void {
    applyQwenRecord(st, record, (model, u) =>
      ctx.pricing.cost(model, { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite5m: u.cacheWrite, cacheWrite1h: 0 }),
    );
  }

  protected override async afterRead(st: QwenState, ctx: AdapterContext): Promise<void> {
    const now = ctx.now();
    if (now - st.aliveCheckedAt >= 5_000) {
      st.aliveCheckedAt = now;
      const info = await readJsonSafe<Record<string, any>>(st.file.replace(/\.jsonl$/, '.runtime.json'), 64 << 10);
      const pid = typeof info?.pid === 'number' ? info.pid : undefined;
      // A process number means nothing on another computer or in another container.
      const here = info?.hostname === undefined || info.hostname === os.hostname();
      st.alive = pid !== undefined && here ? pidAlive(pid) : undefined;
      st.pid = st.alive ? pid : undefined;
    }
    // A session whose process is gone, or unknown, has nobody waiting at its prompt.
    st.asks = st.alive ? await this.askedInTerminal(st, ctx) : undefined;
  }

  protected toSession(st: QwenState, ctx: AdapterContext): AgentSession | undefined {
    if (!st.startedAt || (!st.firstPrompt && !st.turns && !st.customTitle)) return undefined;
    const now = ctx.now();
    const prog = progressOf(st.tasks);
    const open = [...st.open.values()];
    const asking = open.find((c) => ASKS.has(c.name));
    const finished = prog.total > 0 && prog.done === prog.total ? ('done' as const) : ('idle' as const);
    let status: AgentSession['status'];
    let detail: string | undefined;
    let activity: Activity | undefined;
    let trouble: AgentSession['trouble'];
    if (st.failed && now - st.failed.at >= RETRY_WAIT_MS) {
      status = 'error';
      detail = st.failed.message;
    } else if (st.stopped) {
      status = 'idle';
      detail = 'Stopped';
    } else if (!st.turnOpen && !open.length) status = finished;
    else if (st.alive === false) {
      status = finished;
      detail = 'Qwen Code was closed';
    } else if (asking) {
      status = 'waiting';
      detail = asking.name === 'exit_plan_mode' || asking.name === 'team_plan_approval' ? 'Plan ready for your review' : asking.name === 'propose_goal' ? 'Proposed a goal' : 'Asked you a question';
      activity = asking.act;
    } else if (st.asks || this.needsApproval(st, open, now)) {
      const call = st.asks ?? open.find((c) => c.act.kind === 'command') ?? open.find((c) => EDITS.has(c.name)) ?? open[0]!;
      status = 'waiting';
      detail = `Needs approval: ${call.act.label}`;
      activity = call.act;
    } else {
      status = 'working';
      activity = open[open.length - 1]?.act ?? { kind: 'thinking', label: 'Thinking', startedAt: st.lastRecordAt ?? st.updatedAt };
      if (st.failed) trouble = { message: st.failed.message, at: st.failed.at };
      const stale = staleness(st.updatedAt, ctx);
      if (stale) {
        status = 'stale';
        detail = stale;
        activity = undefined;
      }
    }
    if (st.parent) {
      // Started by another session: counted on that session's card, not shown as one of its own.
      const siblings = this.children.get(st.parent) ?? new Set<string>();
      if (status === 'working' || status === 'waiting') siblings.add(st.id);
      else siblings.delete(st.id);
      this.children.set(st.parent, siblings);
      return undefined;
    }
    const loop = status === 'working' || status === 'stale' ? st.loops.current(now) : undefined;
    const runs = [...st.runs.values()];
    const active = runs.filter((x) => x.status === 'running').length + (this.children.get(st.id)?.size ?? 0);
    return {
      key: `qwen-code:${st.id}`,
      agent: 'qwen-code',
      agentLabel: this.label,
      id: st.id,
      title: st.customTitle ? truncate(st.customTitle, 100) : (st.firstPrompt ?? 'Untitled session'),
      titleFromPrompt: !st.customTitle && st.firstPrompt ? true : undefined,
      projectPath: st.cwd ? (findGitRoot(st.cwd) ?? st.cwd) : undefined,
      cwd: st.cwd,
      model: st.model,
      agentVersion: st.version,
      host: st.source === undefined ? 'terminal' : /vscode|ide|zed|jetbrains|editor/i.test(st.source) ? 'editor' : 'app',
      pid: st.pid,
      status,
      statusDetail: detail,
      startedAt: st.startedAt,
      updatedAt: st.updatedAt,
      tasks: st.tasks,
      activity,
      trouble,
      turn: st.turn,
      turns: st.turns,
      current: status === 'working' || status === 'stale' ? st.timer.current(st.tasks) : undefined,
      recent: st.recent.slice(0, 5),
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
      tokens: { ...st.tokens },
      costUsd: st.priced ? st.costUsd : undefined,
      daily: st.daily,
      context: st.context,
      activeSubagents: (status === 'working' || status === 'waiting') && active ? active : undefined,
      subagents: runs.length ? { runs: runs.slice(-MAX_RUNS).map((x) => ({ ...x })), more: Math.max(0, runs.length - MAX_RUNS) } : undefined,
      goal: st.goal,
      sources: [st.file],
    };
  }

  /** Every open call is recorded and none has begun: Qwen Code asks before it runs them. */
  private needsApproval(st: QwenState, open: OpenCall[], now: number): boolean {
    if (!st.lifecycle || !open.length || st.mode === 'yolo' || open.some((c) => c.started)) return false;
    const since = Math.max(...open.map((c) => c.act.startedAt));
    return now - since >= approvalAfter(st);
  }

  /**
   * The call that waits for a yes in a session that does not record when its calls begin: a
   * command that is not running, or an edit, which takes a moment once it is allowed. Of any other
   * tool nothing tells whether it waits or works.
   */
  private async askedInTerminal(st: QwenState, ctx: AdapterContext): Promise<OpenCall | undefined> {
    if (st.lifecycle || st.mode === 'yolo') return undefined;
    const now = ctx.now();
    let asks: OpenCall | undefined;
    for (const c of st.open.values()) {
      if (c.started || now - c.act.startedAt < approvalAfter(st)) continue;
      if (c.name === SHELL) {
        const running = await ctx.running.has(c.act.detail, c.act.startedAt, now);
        c.started = running === true;
        if (running !== false) continue;
        // One that has just ended leaves the list a moment before its result is written.
        if ((c.absentAt ??= now) === now) continue;
      } else if (!EDITS.has(c.name)) continue;
      asks ??= c;
    }
    return asks;
  }
}

const approvalAfter = (st: QwenState): number => (st.mode === 'auto' ? AUTO_APPROVAL_AFTER_MS : APPROVAL_AFTER_MS);

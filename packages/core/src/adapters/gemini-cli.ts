/**
 * Gemini CLI adapter.
 *
 * Reads <runtime>/tmp/<project>/chats/session-*.jsonl, where <runtime> is ~/.gemini
 * (or ~/.cache/.gemini under the macOS sandbox). `<runtime>/tmp/<project>/.project_root`
 * holds the project's absolute path. Older versions wrote one `.json` file per session.
 *
 * The JSONL format is append-only: message records (`{id, type, ...}`), `$patch`
 * records that update earlier messages, `$set` metadata updates and `$rewindTo`.
 *
 * - Progress: the latest `write_todos` tool call (`{ todos: [{ description, status }] }`), which only
 *   Gemini 2 models have; or the task tracker (`tracker_create_task`, `tracker_update_task`, …), an
 *   experimental feature that Kvali's setup turns on (hooks/plan-tools.ts). Each of its calls keeps
 *   the whole list as `resultDisplay.todos`.
 * - Status: a call stays `scheduled` in the file while its approval prompt is open; Kvali's hook in
 *   Gemini CLI says that it is (hooks/approvals.ts).
 * - Tokens: `tokens` on each `gemini` message (`input` includes `cached`).
 */
import path from 'node:path';
import type { Adapter, AdapterContext } from '../adapter.ts';
import { SOON_MS, staleness } from '../adapter.ts';
import type { Activity, AgentSession, DailyUsage, TaskItem, TaskStatus, TokenUsage } from '../model.ts';
import { emptyTokens, progressOf } from '../model.ts';
import { ApprovalWatch } from '../hooks/approvals.ts';
import { listDir, readTextSafe, statSafe } from '../util/fs.ts';
import { JsonlTail } from '../util/jsonl.ts';
import { contentText, firstLine, inFolder, summarizeCommand, truncate } from '../util/text.ts';
import { addTaskDone, addWork, dayKey, parseTime } from '../util/time.ts';

type Msg = Record<string, any>;

interface GeminiState {
  file: string;
  projectPath?: string;
  sessionId?: string;
  summary?: string;
  startTime?: number;
  lastUpdated?: number;
  kind?: string;
  messages: Map<string, Msg>;
  /** The person stopped the turn, or refused its calls: Gemini CLI says so, then takes the end of the turn back. */
  stopped?: boolean;
  dirty: boolean;
  cached?: AgentSession;
  /** The last reply's calls without a result. */
  pending: Map<string, Activity>;
  approvals: ApprovalWatch;
}

const PENDING_TOOL = new Set(['scheduled', 'validating', 'executing']);

function todoStatus(s: unknown): TaskStatus {
  switch (s) {
    case 'completed':
      return 'completed';
    case 'in_progress':
      return 'in_progress';
    case 'cancelled':
      return 'cancelled';
    case 'blocked':
      return 'blocked';
    default:
      return 'pending';
  }
}

/** A tool call as the card shows it. While it is only scheduled, its `description` is the tool's, not the call's. */
/** An entry of the task tracker's list: "  task: Write the fix (8028e7)", deeper for a part of the one above. */
const TRACKED = /^( *)(?:epic|task|bug): ([\s\S]*) \(([0-9a-f]{6})\)$/;

/**
 * The task tracker's plan. Its list is sorted by status; `made` gives the order the tasks were
 * created in. A task that has parts is only their heading: the parts are the steps.
 */
export function trackedTasks(todos: readonly Msg[], made: readonly string[]): TaskItem[] {
  const rows = todos.flatMap((t) => {
    const m = TRACKED.exec(String(t?.description ?? ''));
    return m ? [{ depth: m[1]!.length, id: m[3]!, title: m[2]!, status: todoStatus(t.status) }] : [];
  });
  const place = (id: string): number => (made.includes(id) ? made.indexOf(id) : made.length);
  return rows
    .filter((r, i) => !(rows[i + 1] && rows[i + 1]!.depth > r.depth))
    .sort((a, b) => place(a.id) - place(b.id))
    .map(({ id, title, status }) => ({ id, title, status }));
}

function callActivity(c: Msg, at: number, folder: string | undefined): Activity {
  const shell = c.name === 'run_shell_command';
  const a: Msg = c.args && typeof c.args === 'object' ? c.args : {};
  const about = shell ? summarizeCommand(a.command) : c.status === 'scheduled' ? [a.file_path, a.path, a.pattern, a.query, a.url].find((x) => typeof x === 'string') : undefined;
  const detail = inFolder(about, folder) ?? (c.status !== 'scheduled' && typeof c.description === 'string' ? c.description : undefined);
  return { kind: shell ? 'command' : 'tool', label: String(c.displayName ?? c.name), detail: detail ? truncate(detail, 80) : undefined, startedAt: parseTime(c.timestamp) ?? at };
}

/** What the person wrote; `displayContent` is it as typed, before Gemini CLI added the files it names. */
const promptText = (m: Msg): string => (contentText(m.displayContent) || contentText(m.content)).trim();

/** Context that Gemini CLI sends in the person's name, before their first prompt. */
const isOwnContext = (m: Msg): boolean => m.type === 'user' && /^<(session|hook)_context>/.test(promptText(m));

/** Newer versions also record a tool's result as a message of the person's. */
const isToolResult = (m: Msg): boolean => m.type === 'user' && Array.isArray(m.content) && m.content.some((p: unknown) => !!p && typeof p === 'object' && 'functionResponse' in p);

export function applyGeminiRecord(st: GeminiState, rec: unknown): void {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return;
  const r = rec as Record<string, any>;
  st.dirty = true;

  if (typeof r.$rewindTo === 'string') {
    let found = false;
    for (const id of [...st.messages.keys()]) {
      if (id === r.$rewindTo) found = true;
      if (found) st.messages.delete(id);
    }
    if (!found) st.messages.clear();
    return;
  }
  if (r.$patch && typeof r.$patch === 'object') {
    const patch = r.$patch;
    const applyOne = (u: Msg) => {
      const m = typeof u?.id === 'string' ? st.messages.get(u.id) : undefined;
      if (!m) return;
      if ('content' in u) m.content = u.content;
      if (Array.isArray(u.toolCalls) && Array.isArray(m.toolCalls)) {
        for (const tp of u.toolCalls) {
          const tc = m.toolCalls.find((t: Msg) => t.id === tp.id);
          if (tc) Object.assign(tc, tp);
        }
      }
    };
    if (typeof patch.id === 'string') applyOne(patch);
    if (Array.isArray(patch.updates)) patch.updates.forEach(applyOne);
    if (Array.isArray(patch.removeIds)) for (const id of patch.removeIds) st.messages.delete(id);
    return;
  }
  if (typeof r.id === 'string' && typeof r.type === 'string') {
    if (r.type === 'info' && /\bcancell?ed\b/i.test(contentText(r.content))) st.stopped = true;
    else if (!st.messages.has(r.id) && (r.type === 'gemini' || (r.type === 'user' && !isToolResult(r)))) st.stopped = false;
    st.messages.set(r.id, r);
    return;
  }
  const meta = r.$set && typeof r.$set === 'object' ? r.$set : typeof r.sessionId === 'string' ? r : undefined;
  if (!meta) return;
  if (typeof meta.sessionId === 'string') st.sessionId = meta.sessionId;
  if (typeof meta.summary === 'string') st.summary = meta.summary;
  if (typeof meta.kind === 'string') st.kind = meta.kind;
  const start = parseTime(meta.startTime);
  if (start) st.startTime = start;
  const upd = parseTime(meta.lastUpdated);
  if (upd) st.lastUpdated = upd;
  if (Array.isArray(meta.messages)) {
    st.messages.clear();
    for (const m of meta.messages) if (typeof m?.id === 'string') st.messages.set(m.id, m);
  }
}

export class GeminiCliAdapter implements Adapter {
  readonly id = 'gemini-cli';
  readonly label = 'Gemini CLI';

  private readonly tracked = new Map<string, { tail?: JsonlTail; mtimeMs: number; state: GeminiState }>();
  private lastDiscovery = 0;
  /** A chat it does not follow yet changed in a watched folder: look for sessions at once. */
  private soon = false;

  private roots(ctx: AdapterContext): string[] {
    const homes = [ctx.env.GEMINI_CLI_HOME, ctx.home].filter((h): h is string => !!h);
    const out = new Set<string>();
    for (const h of homes) {
      out.add(path.join(h, '.gemini', 'tmp'));
      out.add(path.join(h, '.cache', '.gemini', 'tmp'));
    }
    return [...out];
  }

  watchRoots(ctx: AdapterContext): string[] {
    return this.roots(ctx);
  }

  changed(file: string | undefined): void {
    if (file && this.tracked.has(file)) return;
    // Its chats ("…/chats/session-….json"), or a new folder they go into; not its logs and checkpoints.
    if (file && /\.[A-Za-z]+$/.test(file) && !/^session-.*\.jsonl?$/.test(path.basename(file))) return;
    this.soon = true;
  }

  async poll(ctx: AdapterContext): Promise<AgentSession[]> {
    const now = ctx.now();
    if (this.tracked.size === 0 || now - this.lastDiscovery >= 5_000 || (this.soon && now - this.lastDiscovery >= SOON_MS)) {
      this.lastDiscovery = now;
      this.soon = false;
      await this.discover(ctx);
    }
    const out: AgentSession[] = [];
    for (const [file, t] of this.tracked) {
      if (t.tail) {
        await t.tail.read(
          (rec) => applyGeminiRecord(t.state, rec),
          () => {
            t.state = this.createState(file, t.state);
          },
        );
      } else {
        const st = await statSafe(file);
        if (st && st.mtimeMs !== t.mtimeMs) {
          t.mtimeMs = st.mtimeMs;
          const text = await readTextSafe(file, 64 << 20);
          if (text) {
            try {
              const fresh = this.createState(file, t.state);
              applyGeminiRecord(fresh, { $set: JSON.parse(text) });
              t.state = fresh;
            } catch {
              /* partially written file: retry next poll */
            }
          }
        }
      }
      const s = this.toSession(t.state, ctx);
      if (s) out.push(await this.withApproval(t.state, s, ctx));
    }
    return out;
  }

  /** The session as waiting, while its hook's approval prompt is open. */
  private async withApproval(st: GeminiState, s: AgentSession, ctx: AdapterContext): Promise<AgentSession> {
    if (!st.sessionId || s.status === 'waiting' || s.status === 'error') return s;
    await st.approvals.read(ctx, st.sessionId);
    const since = st.approvals.openSince;
    // Older versions record a call only once it is over: the prompt is then newer than all there is.
    if (since === undefined || (s.status !== 'working' && s.status !== 'stale' && since < s.updatedAt)) return s;
    const w = await st.approvals.waiting(ctx, st.pending, s.updatedAt);
    return w ? { ...s, status: 'waiting', statusDetail: `Needs approval: ${w.label}`, activity: w.act } : s;
  }

  /** `before`: the state of the same file when it is read again from its start. */
  private createState(file: string, before: { projectPath?: string; approvals?: ApprovalWatch }): GeminiState {
    return { file, projectPath: before.projectPath, messages: new Map(), dirty: true, pending: new Map(), approvals: before.approvals ?? new ApprovalWatch('gemini-cli') };
  }

  private async discover(ctx: AdapterContext): Promise<void> {
    const now = ctx.now();
    const found: { file: string; mtimeMs: number; project?: string }[] = [];
    for (const root of this.roots(ctx)) {
      for (const proj of await listDir(root)) {
        if (!proj.isDirectory()) continue;
        const projDir = path.join(root, proj.name);
        const chats = path.join(projDir, 'chats');
        const files = (await listDir(chats)).filter(
          (f) => f.isFile() && f.name.startsWith('session-') && (f.name.endsWith('.jsonl') || f.name.endsWith('.json')),
        );
        if (files.length === 0) continue;
        let project: string | undefined;
        for (const f of files) {
          const file = path.join(chats, f.name);
          const st = await statSafe(file);
          if (!st || now - st.mtimeMs > ctx.activeWindowMs) continue;
          if (project === undefined) project = (await readTextSafe(path.join(projDir, '.project_root'), 8192))?.trim() || '';
          found.push({ file, mtimeMs: st.mtimeMs, project: project || undefined });
        }
      }
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keep = found.slice(0, ctx.maxSessionsPerAgent);
    const keepSet = new Set(keep.map((k) => k.file));
    for (const k of keep) {
      if (this.tracked.has(k.file)) continue;
      // A legacy `.json` session that also has a `.jsonl` twin was migrated; prefer the `.jsonl`.
      if (k.file.endsWith('.json') && keepSet.has(k.file + 'l')) continue;
      this.tracked.set(k.file, {
        tail: k.file.endsWith('.jsonl') ? new JsonlTail(k.file) : undefined,
        mtimeMs: -1,
        state: this.createState(k.file, { projectPath: k.project }),
      });
    }
    for (const file of [...this.tracked.keys()]) if (!keepSet.has(file)) this.tracked.delete(file);
  }

  private toSession(st: GeminiState, ctx: AdapterContext): AgentSession | undefined {
    if (!st.dirty && st.cached) return this.refreshStatus(st.cached, ctx);
    st.dirty = false;
    if (st.kind === 'subagent') return undefined;

    // An `info` without a text holds a tool's picture, in the middle of a turn.
    const msgs = [...st.messages.values()].filter((m) => !isOwnContext(m) && !(m.type === 'info' && !contentText(m.content)));
    if (msgs.length === 0) return undefined;

    const tokens: TokenUsage = emptyTokens();
    const daily: Record<string, DailyUsage> = {};
    let tasks: TaskItem[] = [];
    let title: string | undefined;
    let model: string | undefined;
    let context: number | undefined;
    let startedAt = st.startTime;
    let updatedAt = 0;
    let lastActivity: Activity | undefined;
    let costUsd: number | undefined = 0;
    let prevTs: number | undefined;
    const todoStatusSeen = new Map<string, TaskItem['status']>();
    /** The task tracker's tasks, by their ids, in the order they were created. */
    const made: string[] = [];

    for (const m of msgs) {
      const ts = parseTime(m.timestamp) ?? 0;
      if (ts) {
        if (startedAt === undefined || ts < startedAt) startedAt = ts;
        if (ts > updatedAt) updatedAt = ts;
        // Gemini's own messages and its tools' results close a stretch of its work; the person's do not.
        if (m.type === 'gemini' || isToolResult(m)) addWork(daily, prevTs, ts);
        prevTs = Math.max(prevTs ?? 0, ts);
      }
      if (m.type === 'user' && !title) {
        const text = promptText(m);
        if (text && !text.startsWith('/')) title = firstLine(text, 100);
      }
      if (m.type !== 'gemini') continue;
      if (typeof m.model === 'string') model = m.model;
      const t = m.tokens;
      if (t && typeof t === 'object') {
        const cached = Number(t.cached) || 0;
        const thoughts = Number(t.thoughts) || 0;
        const usage: TokenUsage = {
          input: Math.max(0, (Number(t.input) || 0) - cached) + (Number(t.tool) || 0),
          output: (Number(t.output) || 0) + thoughts,
          cacheRead: cached,
          cacheWrite: 0,
          reasoning: thoughts,
        };
        tokens.input += usage.input;
        tokens.output += usage.output;
        tokens.cacheRead += usage.cacheRead;
        tokens.reasoning = (tokens.reasoning ?? 0) + thoughts;
        context = (Number(t.input) || 0) + (Number(t.tool) || 0);
        const cost = ctx.pricing.cost(m.model ?? model, { ...usage, cacheWrite5m: 0, cacheWrite1h: 0 });
        if (cost === undefined) costUsd = undefined;
        else if (costUsd !== undefined) costUsd += cost;
        const b = (daily[dayKey(ts || ctx.now())] ??= { tokens: 0, costUsd: 0 });
        b.tokens += usage.input + usage.output + usage.cacheRead;
        b.costUsd += cost ?? 0;
      }
      for (const tc of Array.isArray(m.toolCalls) ? m.toolCalls : []) {
        const created = tc?.name === 'tracker_create_task' ? /^Created task ([0-9a-f]{6}):/.exec(String(tc.result?.[0]?.functionResponse?.response?.output ?? ''))?.[1] : undefined;
        if (created && !made.includes(created)) made.push(created);
        if (tc?.name === 'write_todos' && Array.isArray(tc.args?.todos)) {
          tasks = tc.args.todos.map((todo: any, i: number) => ({
            id: String(i + 1),
            title: String(todo?.description ?? ''),
            status: todoStatus(todo?.status),
          }));
        } else if (typeof tc?.name === 'string' && tc.name.startsWith('tracker_') && Array.isArray(tc.resultDisplay?.todos)) {
          tasks = trackedTasks(tc.resultDisplay.todos, made);
        } else continue;
        for (const t of tasks) {
          const before = todoStatusSeen.get(t.title);
          if (t.status === 'completed' && before !== undefined && before !== 'completed' && ts) addTaskDone(daily, ts);
          todoStatusSeen.set(t.title, t.status);
        }
      }
    }

    let lastUser = -1;
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      if (msgs[i].type === 'user' && !isToolResult(msgs[i])) {
        lastUser = i;
        break;
      }
    }
    let turnSteps = 0;
    for (const m of msgs.slice(lastUser + 1)) if (m.type === 'gemini' && Array.isArray(m.toolCalls)) turnSteps += m.toolCalls.length;
    const turn = lastUser >= 0 ? { steps: turnSteps, startedAt: parseTime(msgs[lastUser].timestamp) ?? updatedAt } : undefined;

    const last = msgs[msgs.length - 1];
    st.pending = new Map();
    let phase: 'working' | 'waiting' | 'idle' | 'error' = 'idle';
    let detail: string | undefined;
    if (st.stopped) phase = 'idle';
    else if (last.type === 'user') phase = 'working';
    else if (last.type === 'error') {
      phase = 'error';
      detail = firstLine(contentText(last.content) || 'Error', 120);
    } else if (last.type === 'gemini') {
      const calls: Msg[] = Array.isArray(last.toolCalls) ? last.toolCalls : [];
      st.pending = new Map(
        calls
          .filter((c) => PENDING_TOOL.has(c.status) && !c.result)
          .map((c, i) => [String(c.id ?? i), callActivity(c, updatedAt, st.projectPath)]),
      );
      const awaiting = calls.find((c) => c.status === 'awaiting_approval');
      const pending = calls.find((c) => PENDING_TOOL.has(c.status));
      const lastCall = calls[calls.length - 1];
      if (awaiting) {
        phase = 'waiting';
        detail = `Needs approval: ${awaiting.displayName ?? awaiting.name}`;
      } else if (pending || (lastCall && lastCall.result === undefined)) phase = 'working';
      else if (calls.length > 0) phase = 'working'; // tool results go back to the model next
      if (lastCall) {
        lastActivity = callActivity(lastCall, updatedAt, st.projectPath);
      }
    }

    const tasksProg = progressOf(tasks);
    const session: AgentSession = {
      key: `gemini-cli:${st.sessionId ?? st.file}`,
      agent: 'gemini-cli',
      agentLabel: this.label,
      id: st.sessionId ?? path.basename(st.file),
      title: st.summary ? truncate(st.summary, 100) : (title ?? 'Untitled session'),
      titleFromPrompt: !st.summary && title !== undefined ? true : undefined,
      projectPath: st.projectPath,
      model,
      status: phase === 'idle' && tasksProg.total > 0 && tasksProg.done === tasksProg.total ? 'done' : phase,
      statusDetail: detail,
      startedAt: startedAt ?? updatedAt,
      updatedAt: Math.max(updatedAt, st.lastUpdated ?? 0),
      tasks,
      activity: lastActivity,
      turn,
      tokens,
      costUsd,
      daily,
      context: context !== undefined ? { used: context, window: 1_048_576 } : undefined,
      host: 'terminal',
      sources: [st.file],
    };
    st.cached = session;
    return this.refreshStatus(session, ctx);
  }

  /** Re-evaluates time-based status (staleness) without re-folding messages. */
  private refreshStatus(s: AgentSession, ctx: AdapterContext): AgentSession {
    if (s.status !== 'working') return s.status === 'waiting' ? s : { ...s, activity: undefined };
    const stale = staleness(s.updatedAt, ctx);
    return stale ? { ...s, status: 'stale', statusDetail: stale, activity: undefined } : s;
  }
}

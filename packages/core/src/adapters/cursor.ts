/**
 * Cursor adapter: the editor's agent and the terminal agent. Cursor became Grok Build in December
 * 2026; the editor kept its folders, and the terminal agent moved to `~/.grok`.
 *
 * The editor keeps every conversation in one SQLite database,
 * `<user data>/Cursor/User/globalStorage/state.vscdb`, which can be many gigabytes:
 *
 * - `composerHeaders` (a table since 3.12; before, the `composer.composerHeaders` key of
 *   `ItemTable`): one row per conversation, with its name, folder and whether it waits for you
 *   (`hasBlockingPendingActions`).
 * - `cursorDiskKV`: `composerData:<id>` (the conversation's own data: to-dos, context, and its
 *   agent state as base64 protobuf) and `bubbleId:<id>:<bubble>` (each message and tool call).
 *
 * Its `status` field says what was last saved, not what happens now, so a conversation works when
 * its latest run is open, a tool is `loading`, or its rows keep changing. Kvali looks rows up by
 * key or key range, never by scanning, and reads only those above; the same database holds the
 * editor's sign-in, which it does not touch.
 *
 * The terminal agents keep one database per session with the same agent state:
 * `~/.grok/agent-host/sessions/<id>/session.sqlite` (Grok Build) and
 * `~/.cursor/chats/<folder's md5>/<id>/store.db` (Cursor CLI).
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolated, staleness, type Adapter, type AdapterContext } from '../adapter.ts';
import type { Activity, AgentSession, DailyUsage, SessionGoal, SubagentRun, TaskItem, TaskStatus, TokenUsage } from '../model.ts';
import { emptyTokens, progressOf, totalTokens } from '../model.ts';
import { editorUserDataDirs } from '../util/editors.ts';
import { findGitRoot, listDir, readJsonSafe, readTailSafe, statSafe } from '../util/fs.ts';
import { LoopWatch, loopKey } from '../util/loop-watch.ts';
import { protoFields, protoHex, protoText } from '../util/protobuf.ts';
import { ReadOnlyDb, sqliteModule } from '../util/sqlite.ts';
import { TaskTimer } from '../util/task-timer.ts';
import { firstLine, stripInjectedTags, summarizeCommand, truncate } from '../util/text.ts';
import { addTaskDone, addWork, dayKey, parseTime } from '../util/time.ts';

type Json = Record<string, any>;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function parse(v: unknown): Json | undefined {
  if (v && typeof v === 'object' && !(v instanceof Uint8Array)) return v as Json;
  const text = v instanceof Uint8Array ? protoText(v) : v;
  if (typeof text !== 'string' || !text) return undefined;
  try {
    const o = JSON.parse(text);
    return o && typeof o === 'object' ? o : undefined;
  } catch {
    return undefined;
  }
}

function todoStatus(s: unknown): TaskStatus {
  const t = String(s ?? '').toLowerCase();
  return t.includes('complete') ? 'completed' : t.includes('progress') ? 'in_progress' : t.includes('cancel') ? 'cancelled' : 'pending';
}

function todosOf(list: unknown): TaskItem[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((t) => typeof t?.content === 'string' && t.content.trim())
    .map((t, i) => ({ id: str(t.id) ?? String(i + 1), title: t.content.trim(), status: todoStatus(t.status) }));
}

/** A to-do call's list on top of the one before: `merge` changes the items it names and keeps the rest. */
function mergeTodos(before: TaskItem[], args: Json): TaskItem[] {
  if (Array.isArray(args.finalTodos)) return todosOf(args.finalTodos);
  if (!Array.isArray(args.todos)) return before;
  if (args.merge !== true) return todosOf(args.todos);
  const out = new Map(before.map((t) => [t.id, t]));
  for (const t of args.todos) {
    const id = str(t?.id);
    if (!id) continue;
    const old = out.get(id);
    const title = str(t.content)?.trim() ?? old?.title;
    if (title) out.set(id, { id, title, status: t.status !== undefined ? todoStatus(t.status) : (old?.status ?? 'pending') });
  }
  return [...out.values()];
}

/** One name per tool: the editor's `run_terminal_command_v2` and the terminal's `Shell` are the same. */
const plain = (name: string): string => name.toLowerCase().replace(/_v\d+$/, '').replace(/[_\s-]/g, '');
const SHELLS = new Set(['shell', 'bash', 'runterminalcommand', 'runterminalcmd']);
const TODOS = new Set(['todowrite', 'updatetodos']);
const ASKS = new Set(['askquestion', 'askuserquestion', 'askfollowupquestion']);

function toolAct(name: string, args: Json, at: number): Activity {
  const d = (...vs: unknown[]) => {
    const v = vs.find((x) => typeof x === 'string' && x);
    return typeof v === 'string' ? truncate(v.replace(/\s+/g, ' ').trim(), 80) : undefined;
  };
  const file = () => d(args.path, args.targetFile, args.target_file, args.relativeWorkspacePath, args.filePath, args.file_path);
  const t = plain(name);
  if (SHELLS.has(t)) return { kind: 'command', label: 'Shell', detail: summarizeCommand(args.command), startedAt: at };
  if (TODOS.has(t)) return { kind: 'tool', label: 'Update plan', startedAt: at };
  if (ASKS.has(t)) return { kind: 'tool', label: 'Question', startedAt: at };
  switch (t) {
    case 'read':
    case 'readfile':
      return { kind: 'tool', label: 'Read', detail: file(), startedAt: at };
    case 'write':
    case 'writefile':
      return { kind: 'tool', label: 'Write', detail: file(), startedAt: at };
    case 'edit':
    case 'editfile':
    case 'strreplace':
    case 'searchreplace':
    case 'applypatch':
    case 'editnotebook':
      return { kind: 'tool', label: 'Edit', detail: file(), startedAt: at };
    case 'delete':
    case 'deletefile':
      return { kind: 'tool', label: 'Delete', detail: file(), startedAt: at };
    case 'grep':
    case 'rg':
    case 'ripgrep':
    case 'ripgreprawsearch':
    case 'glob':
    case 'globfilesearch':
    case 'codebasesearch':
    case 'semanticsearch':
    case 'semanticsearchfull':
      return { kind: 'tool', label: 'Search', detail: d(args.pattern, args.query, args.globPattern, args.glob_pattern), startedAt: at };
    case 'ls':
    case 'listdir':
      return { kind: 'tool', label: 'List files', detail: d(args.path, args.directoryPath, args.targetDirectory, args.target_directory), startedAt: at };
    case 'websearch':
      return { kind: 'tool', label: 'Web search', detail: d(args.searchTerm, args.search_term, args.query), startedAt: at };
    case 'webfetch':
    case 'fetch':
      return { kind: 'tool', label: 'Fetch', detail: d(args.url), startedAt: at };
    case 'task':
      return { kind: 'subagent', label: 'Subagent', detail: d(args.description), startedAt: at };
    case 'createplan':
      return { kind: 'tool', label: 'Plan', startedAt: at };
    case 'readlints':
      return { kind: 'tool', label: 'Read lints', startedAt: at };
    default: {
      const mcp = Array.isArray(args.tools) ? args.tools[0] : undefined;
      if (typeof mcp?.name === 'string') return { kind: 'tool', label: truncate(mcp.serverName ? `${mcp.serverName}: ${mcp.name}` : mcp.name, 80), startedAt: at };
      return { kind: 'tool', label: truncate(name.replace(/^mcp[_-]+/, ''), 80), startedAt: at };
    }
  }
}

/** The person's own words in a message: what `<user_query>` holds, without the context around it. */
export function cursorPrompt(text: string): string | undefined {
  const a = text.indexOf('<user_query>');
  if (a !== -1) {
    const b = text.indexOf('</user_query>', a);
    return text.slice(a + 12, b === -1 ? undefined : b).trim() || undefined;
  }
  const t = stripInjectedTags(text).trim();
  return !t || t.startsWith('<') ? undefined : t;
}

/** What an agent state (`agent.v1.ConversationStateStructure`) says, with the ids of the blobs it points to. */
export interface AgentState {
  /** Blob ids: the messages of the prompt, each a JSON `{role, content}`. */
  messages: string[];
  /** Blob ids: the to-do items. */
  todos: string[];
  context?: { used: number; window?: number };
  /** The latest run: `running`, `completed`, `failed` or `interrupted`. */
  run?: { status: 'running' | 'completed' | 'failed' | 'interrupted'; startedAt?: number; finishedAt?: number };
  goal?: { objective: string; status: number; checks: number };
  subagents: (Pick<SubagentRun, 'label' | 'status' | 'background' | 'endedAt'> & { call: string })[];
}

const RUN_STATUS = [undefined, 'running', 'completed', 'failed', 'interrupted'] as const;
const SUBAGENT_STATUS = [undefined, 'running', 'running', 'done', 'failed', 'stopped'] as const;

export function readAgentState(buf: Uint8Array): AgentState | undefined {
  const fields = protoFields(buf);
  if (!fields?.length) return undefined;
  const st: AgentState = { messages: [], todos: [], subagents: [] };
  const sub = (b: Uint8Array | undefined) => (b ? (protoFields(b) ?? []) : []);
  for (const f of fields) {
    if (!f.bytes) continue;
    switch (f.no) {
      case 1:
        if (f.bytes.length === 32) st.messages.push(protoHex(f.bytes));
        break;
      case 3:
        if (f.bytes.length === 32) st.todos.push(protoHex(f.bytes));
        break;
      case 5: {
        const t = sub(f.bytes);
        const used = t.find((x) => x.no === 1)?.num ?? 0;
        if (used) st.context = { used, window: t.find((x) => x.no === 2)?.num || undefined };
        break;
      }
      case 30: {
        // A map entry: the tool call that started the subagent, and how it goes.
        const run = sub(sub(f.bytes).find((x) => x.no === 2)?.bytes);
        const get = (no: number) => run.find((x) => x.no === no);
        const code = get(4)?.num ?? 0;
        const status = SUBAGENT_STATUS[code];
        if (status) {
          st.subagents.push({
            call: protoText(get(1)?.bytes) ?? '',
            label: truncate(protoText(get(5)?.bytes)?.trim() || 'Subagent', 120),
            status,
            background: code === 2 ? true : undefined,
            endedAt: get(9)?.num || undefined,
          });
        }
        break;
      }
      case 32: {
        const g = sub(f.bytes);
        const objective = protoText(g.find((x) => x.no === 3)?.bytes)?.trim();
        if (objective) st.goal = { objective, status: g.find((x) => x.no === 4)?.num ?? 0, checks: g.find((x) => x.no === 8)?.num ?? 0 };
        break;
      }
      case 52: {
        const r = sub(f.bytes);
        const status = RUN_STATUS[r.find((x) => x.no === 2)?.num ?? 0];
        if (status) st.run = { status, startedAt: r.find((x) => x.no === 3)?.num || undefined, finishedAt: r.find((x) => x.no === 4)?.num || undefined };
        break;
      }
      default:
        break;
    }
  }
  return st;
}

/** `agent.v1.TodoItem` */
function todoBlob(buf: Uint8Array): TaskItem | undefined {
  const f = protoFields(buf);
  const text = (no: number) => protoText(f?.find((x) => x.no === no)?.bytes);
  const title = text(2)?.trim();
  if (!title) return undefined;
  const status = (['pending', 'pending', 'in_progress', 'completed', 'cancelled'] as const)[f?.find((x) => x.no === 3)?.num ?? 0] ?? 'pending';
  return { id: text(1) || title, title, status };
}

function goalOf(g: AgentState['goal'], at: number): SessionGoal | undefined {
  // Active, paused, complete; a cleared goal is not shown.
  if (!g || g.status < 1 || g.status > 3) return undefined;
  return { condition: g.objective, state: g.status === 3 ? 'met' : 'active', reason: g.status === 2 ? 'Paused' : undefined, checks: g.checks || undefined, setAt: at, at };
}

interface Tool {
  name: string;
  act: Activity;
  /** Its call has no result yet. */
  open: boolean;
  /** Waits for the person's answer: a question. */
  asks: boolean;
  failure?: string;
  /** A to-do call's arguments. */
  todos?: Json;
}

interface Step {
  id: string;
  user: boolean;
  at: number;
  order: number;
  text?: string;
  tool?: Tool;
  model?: string;
  tokens?: TokenUsage;
}

/** What a conversation's steps say, in order. */
interface Fold {
  prompt?: string;
  startedAt?: number;
  lastAt: number;
  model?: string;
  turns: number;
  turn?: { steps: number; startedAt: number };
  recent: Activity[];
  tokens?: TokenUsage;
  daily: Record<string, DailyUsage>;
  tasks: TaskItem[];
  timer: TaskTimer;
  loops: LoopWatch;
  /** The last step is the person's message: nothing came back yet. */
  unanswered: boolean;
  /** The last step is a tool call: the model goes on from its result. */
  midway: boolean;
  open?: Tool;
  /** When each tool call came, for the steps taken on the current task. */
  toolTimes: number[];
}

/** A plan whose list is kept apart from the conversation: Kvali times its steps as it sees them change. */
interface Plan {
  tasks: TaskItem[];
  at: number;
  timer: TaskTimer;
  /** When steps were finished, for the day's count. */
  done: number[];
}

function planAt(before: Plan | undefined, tasks: TaskItem[], at: number): Plan {
  const done = before?.done ?? [];
  const plan: Plan = { tasks, at, done, timer: before?.timer ?? new TaskTimer((t) => done.push(t)) };
  plan.timer.observe(tasks, at);
  return plan;
}

function fold(steps: Iterable<Step>, plan: Plan | undefined): Fold {
  const daily: Record<string, DailyUsage> = {};
  const f: Fold = {
    lastAt: 0,
    turns: 0,
    recent: [],
    daily,
    tasks: plan?.tasks ?? [],
    timer: plan?.timer ?? new TaskTimer((at) => addTaskDone(daily, at)),
    loops: new LoopWatch(),
    unanswered: false,
    midway: false,
    toolTimes: [],
  };
  for (const at of plan?.done ?? []) addTaskDone(daily, at);
  let prev: number | undefined;
  for (const s of [...steps].sort((a, b) => a.at - b.at || a.order - b.order)) {
    if (s.at) {
      if (f.startedAt === undefined || s.at < f.startedAt) f.startedAt = s.at;
      f.lastAt = Math.max(f.lastAt, s.at, s.tool?.act.endedAt ?? 0);
    }
    if (s.model) f.model = s.model;
    if (s.user) {
      const text = s.text ? cursorPrompt(s.text) : undefined;
      if (text && !f.prompt) f.prompt = firstLine(text, 100);
      f.turns += 1;
      f.turn = { steps: 0, startedAt: s.at };
      f.loops.reset();
      f.unanswered = true;
      f.midway = false;
      f.open = undefined;
      prev = s.at || prev;
      continue;
    }
    f.unanswered = false;
    f.midway = !!s.tool;
    addWork(daily, prev, s.at);
    prev = Math.max(prev ?? 0, s.at);
    if (s.tokens) {
      const t = (f.tokens ??= emptyTokens());
      t.input += s.tokens.input;
      t.output += s.tokens.output;
      const b = (daily[dayKey(s.at || Date.now())] ??= { tokens: 0, costUsd: 0 });
      b.tokens += totalTokens(s.tokens);
    }
    const tool = s.tool;
    f.open = tool?.open ? tool : undefined;
    if (!tool) continue;
    if (f.turn) f.turn.steps += 1;
    if (tool.todos) {
      if (!plan) {
        f.tasks = mergeTodos(f.tasks, tool.todos);
        f.timer.observe(f.tasks, s.at);
      }
      continue;
    }
    if (!plan) f.timer.step();
    else f.toolTimes.push(s.at);
    if (f.recent[0]) f.recent[0].endedAt ??= s.at || undefined;
    f.recent.unshift({ ...tool.act });
    if (f.recent.length > 6) f.recent.length = 6;
    if (!tool.open) f.loops.observe(loopKey(tool.act), tool.act, tool.failure, tool.act.endedAt ?? s.at);
  }
  return f;
}

function currentStep(f: Fold): AgentSession['current'] {
  const cur = f.timer.current(f.tasks);
  return cur && f.toolTimes.length ? { ...cur, steps: f.toolTimes.filter((at) => at >= cur.startedAt).length } : cur;
}

/** A `bubbleId:` row: a message or a tool call. */
export function readBubble(id: string, order: number, b: Json): Step {
  const t = b.toolFormerData;
  const at = parseTime(b.createdAt) ?? parseTime(b.timingInfo?.clientStartTime) ?? 0;
  const step: Step = { id, user: b.type === 1, at, order, model: str(b.modelInfo?.modelName) };
  if (step.user) {
    step.text = str(b.text)?.slice(0, 20_000);
    return step;
  }
  const input = num(b.tokenCount?.inputTokens);
  const output = num(b.tokenCount?.outputTokens);
  if (input || output) step.tokens = { input, output, cacheRead: 0, cacheWrite: 0 };
  if (t && typeof t === 'object' && typeof t.name === 'string' && t.name) {
    const args = parse(t.params) ?? parse(t.rawArgs) ?? {};
    const started = parseTime(t.additionalData?.startedAtMs) ?? at;
    const status = String(t.status ?? '').toLowerCase();
    const open = status === 'loading' || status === 'running' || status === 'pending' || status === 'streaming';
    const act = toolAct(t.name, args, started);
    const result = typeof t.result === 'string' ? t.result : '';
    let failure: string | undefined;
    if (status === 'error') failure = str(t.error) ?? errorText(t.error) ?? (result.slice(-600) || 'Tool error');
    else if (!open && act.kind === 'command') {
      const code = /"exitCode(?:V2)?"\s*:\s*(-?\d+)/.exec(result);
      if (code && Number(code[1]) !== 0) failure = result.slice(-600);
    }
    step.tool = {
      name: t.name,
      act,
      open,
      asks: ASKS.has(plain(t.name)),
      failure,
      todos: TODOS.has(plain(t.name)) ? { ...(parse(t.rawArgs) ?? args), ...(Array.isArray(parse(t.result)?.finalTodos) ? { finalTodos: parse(t.result)!.finalTodos } : {}) } : undefined,
    };
  }
  return step;
}

const errorText = (e: unknown): string | undefined => (e && typeof e === 'object' ? (str((e as Json).clientVisibleErrorMessage) ?? str((e as Json).message)) : undefined);

/** After a tool's result the model may think this long before it writes again. */
const QUIET_MS = 45_000;
/** A reply that stopped growing for this long is the last one. */
const REPLY_QUIET_MS = 15_000;
/** The same, where the saved state still has the run open: it can be saved before the run's end. */
const RUN_QUIET_MS = 5 * 60_000;
const RUN_REPLY_QUIET_MS = 60_000;
/** Conversations looked at again and again: those that changed this recently. */
const WARM_MS = 15 * 60_000;
/** Messages and tool calls read of a conversation at first: fewer of one that rests. */
const MAX_BUBBLES = 400;
const RESTING_BUBBLES = 60;
const MAX_ROW = 16 << 20;
/** Reading is synchronous: after this long the editor gets a turn. */
const YIELD_MS = 25;

interface Composer {
  id: string;
  header?: Json;
  headerAt: number;
  archived: boolean;
  subagent: boolean;
  /** The saved row's version (row id, length), to see it change without reading it. */
  version?: string;
  checkedAt: number;
  readAt: number;
  name?: string;
  cwd?: string;
  model?: string;
  createdAt?: number;
  context?: { used: number; window?: number };
  plan?: Plan;
  state?: AgentState;
  steps: Map<string, Step>;
  /** The newest step's own time. */
  stepAt: number;
  lastRow: number;
  /** When Kvali saw it change. */
  changedAt: number;
  fold?: Fold;
  /** The editor's own record of the turn's end (`agent-transcripts`), when it keeps one. */
  transcript?: { file?: string; lookedAt: number; mtimeMs: number; endedAt?: number; failed?: boolean };
}

/** Folder of a workspace as a header or the conversation names it. */
function folderOf(o: Json | undefined): string | undefined {
  const uri = o?.workspaceIdentifier?.uri;
  const p = str(uri?.fsPath) ?? (uri?.scheme === undefined || uri?.scheme === 'file' ? str(uri?.path) : undefined);
  if (p) return p;
  const external = str(uri?.external) ?? (typeof uri === 'string' ? uri : undefined);
  if (external?.startsWith('file://')) {
    try {
      return fileURLToPath(external);
    } catch {
      return undefined;
    }
  }
  return str(o?.trackedGitRepos?.[0]?.repoPath);
}

function decodeState(v: unknown): AgentState | undefined {
  if (typeof v !== 'string' || v.length < 8) return undefined;
  const text = v.startsWith('~') ? v.slice(1) : v;
  if (!/^[A-Za-z0-9+/_=-]+$/.test(text)) return undefined;
  return readAgentState(Buffer.from(text, 'base64'));
}

const activeAt = (c: Composer): number => Math.max(c.headerAt, c.changedAt, c.stepAt);

/** One editor's database. */
class EditorStore {
  readonly file: string;
  private db: ReadOnlyDb | undefined;
  private headersTable: Set<string> | undefined;
  private hasItems = false;
  private readonly composers = new Map<string, Composer>();
  private headerJson: string | undefined;
  private lastRow = 0;
  private lastOpen = -Infinity;
  private lastQuery = -Infinity;
  /** Not a write-ahead log: a read and the editor's write get in each other's way, so read seldom. */
  private slow = false;

  constructor(file: string) {
    this.file = file;
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  private open(now: number): ReadOnlyDb | undefined {
    if (this.db) return this.db;
    if (now - this.lastOpen < 30_000) return undefined;
    this.lastOpen = now;
    const db = ReadOnlyDb.open(this.file, 100);
    if (!db) return undefined;
    const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => String(r.name)));
    if (!tables.has('cursorDiskKV')) {
      db.close();
      return undefined;
    }
    this.hasItems = tables.has('ItemTable');
    this.headersTable = tables.has('composerHeaders') ? new Set(db.all('PRAGMA table_info("composerHeaders")').map((c) => String(c.name))) : undefined;
    this.slow = String(db.get('PRAGMA journal_mode')?.journal_mode ?? 'wal').toLowerCase() !== 'wal';
    this.lastRow = Math.max(0, num(db.get('SELECT max(rowid) AS n FROM cursorDiskKV')?.n) - 3_000);
    this.db = db;
    return db;
  }

  async poll(ctx: AdapterContext): Promise<Composer[]> {
    const now = ctx.now();
    const db = this.open(now);
    if (!db) return [];
    if ((db.changed() && now - this.lastQuery >= (this.slow ? 5_000 : 0)) || now - this.lastQuery >= 10_000) {
      this.lastQuery = now;
      await this.query(db, ctx);
    }
    return [...this.composers.values()];
  }

  private entry(id: string): Composer {
    let c = this.composers.get(id);
    if (!c) {
      c = { id, headerAt: 0, archived: false, subagent: false, checkedAt: -Infinity, readAt: -Infinity, steps: new Map(), stepAt: 0, lastRow: 0, changedAt: 0 };
      this.composers.set(id, c);
    }
    return c;
  }

  private header(id: string, o: Json, at: number, archived: boolean, subagent: boolean): void {
    const c = this.entry(id);
    c.header = o;
    c.headerAt = at;
    c.archived = archived;
    c.subagent = subagent;
  }

  private async query(db: ReadOnlyDb, ctx: AdapterContext): Promise<void> {
    const now = ctx.now();
    const since = now - ctx.activeWindowMs;
    const limit = ctx.maxSessionsPerAgent * 2;
    if (this.headersTable) {
      const have = this.headersTable;
      if (have.has('composerId') && have.has('value') && have.has('lastUpdatedAt')) {
        const cols = ['composerId', 'value', 'lastUpdatedAt', 'checkpointAt', 'isArchived', 'isSubagent'].filter((c) => have.has(c));
        const when = have.has('checkpointAt') ? 'max(ifnull(lastUpdatedAt, 0), ifnull(checkpointAt, 0))' : 'lastUpdatedAt';
        for (const r of db.all(`SELECT ${cols.join(', ')} FROM composerHeaders WHERE ${when} >= ? ORDER BY ${when} DESC LIMIT ?`, since, limit)) {
          this.header(String(r.composerId), parse(r.value) ?? {}, Math.max(num(r.lastUpdatedAt), num(r.checkpointAt)), num(r.isArchived) === 1, num(r.isSubagent) === 1);
        }
      }
    } else if (this.hasItems) {
      const text = db.get("SELECT CAST(value AS TEXT) AS v FROM ItemTable WHERE key = 'composer.composerHeaders'")?.v;
      if (typeof text === 'string' && text !== this.headerJson) {
        this.headerJson = text;
        const all = parse(text)?.allComposers;
        for (const h of Array.isArray(all) ? all : []) {
          const at = Math.max(num(h?.lastUpdatedAt), num(h?.createdAt));
          if (typeof h?.composerId === 'string' && at >= since) this.header(h.composerId, h, at, h.isArchived === true, h.isSubagent === true || !!h.subagentInfo);
        }
      }
    }
    // Conversations written since the last look: the list above can be behind.
    const top = num(db.get('SELECT max(rowid) AS n FROM cursorDiskKV')?.n);
    if (top > this.lastRow) {
      for (const r of db.all("SELECT key FROM cursorDiskKV WHERE rowid > ? AND +key >= 'composerData:' AND +key < 'composerData;'", this.lastRow)) this.entry(String(r.key).slice(13)).checkedAt = -Infinity;
      this.lastRow = top;
    }
    // The week's card counts whole conversations; the panel needs only where a resting one stopped.
    const week = ctx.activeWindowMs > 2 * 86_400_000;
    let turn = performance.now();
    for (const c of [...this.composers.values()]) {
      if (c.archived || c.subagent) continue;
      const warm = now - activeAt(c) < WARM_MS;
      if (!warm && now - c.checkedAt < 30_000) continue;
      c.checkedAt = now;
      this.read(db, c, now, warm || week ? MAX_BUBBLES : RESTING_BUBBLES);
      if (performance.now() - turn < YIELD_MS) continue;
      await new Promise((r) => setImmediate(r));
      turn = performance.now();
      if (this.db !== db) return; // closed meanwhile
    }
    const all = [...this.composers.values()].sort((a, b) => activeAt(b) - activeAt(a));
    all.forEach((c, i) => {
      if (i >= limit || activeAt(c) < since) this.composers.delete(c.id);
    });
  }

  private read(db: ReadOnlyDb, c: Composer, now: number, most: number): void {
    const key = `composerData:${c.id}`;
    const row = db.get('SELECT rowid AS r, length(value) AS n FROM cursorDiskKV WHERE key = ?', key);
    if (!row) return;
    const version = `${row.r}:${row.n}`;
    const first = c.version === undefined;
    let changed = false;
    // A row rewritten in place at the same length looks the same: a busy one is read again now and then.
    if (version !== c.version || (now - activeAt(c) < 60_000 && now - c.readAt >= 5_000)) {
      c.readAt = now;
      const d = num(row.n) <= MAX_ROW ? parse(db.get('SELECT CAST(value AS TEXT) AS v FROM cursorDiskKV WHERE key = ?', key)?.v) : undefined;
      if (d) changed = this.data(db, c, d, now);
      changed ||= version !== c.version;
      c.version = version;
    }
    const lo = `bubbleId:${c.id}:`;
    // Read through the key's index (the "+" keeps the row id out of the plan): a whole-table walk could take minutes.
    const rows = db.all('SELECT rowid AS r FROM cursorDiskKV WHERE key >= ? AND key < ? AND +rowid > ? ORDER BY +rowid DESC LIMIT ?', lo, `bubbleId:${c.id};`, c.lastRow, most);
    for (const r of rows.reverse()) {
      const id = num(r.r);
      c.lastRow = Math.max(c.lastRow, id);
      const b = db.get('SELECT key, CASE WHEN length(value) <= ? THEN CAST(value AS TEXT) END AS v FROM cursorDiskKV WHERE rowid = ?', MAX_ROW, id);
      const o = parse(b?.v);
      if (!o || typeof b?.key !== 'string') continue;
      const bubble = b.key.slice(lo.length);
      const old = c.steps.get(bubble);
      // A rewritten row gets a new row id: it keeps its place.
      const step = readBubble(bubble, old?.order ?? id, o);
      if (!step.at) step.at = old?.at ?? (first ? 0 : now);
      if (step.tool && !step.tool.open) step.tool.act.endedAt = old?.tool?.act.endedAt ?? (first ? undefined : now);
      c.steps.set(bubble, step);
      c.stepAt = Math.max(c.stepAt, Math.min(step.at, now));
      changed = true;
    }
    if (c.steps.size > MAX_BUBBLES * 2) for (const k of [...c.steps.keys()].slice(0, c.steps.size - MAX_BUBBLES)) c.steps.delete(k);
    if (!changed) return;
    c.fold = undefined;
    // What was there before Kvali looked says by its own times when it happened.
    if (!first) c.changedAt = now;
  }

  /** Takes the conversation's own data; says whether anything Kvali shows changed. */
  private data(db: ReadOnlyDb, c: Composer, d: Json, now: number): boolean {
    const seen = () => JSON.stringify([c.name, c.plan?.tasks, c.context, c.state?.run, c.state?.messages.length]);
    const before = seen();
    c.name = str(d.name) ?? c.name;
    c.cwd = folderOf(d) ?? c.cwd;
    c.model = str(d.modelConfig?.modelName) ?? c.model;
    c.createdAt = parseTime(d.createdAt) ?? c.createdAt;
    if (d.isArchived === true) c.archived = true;
    if (d.subagentInfo && typeof d.subagentInfo === 'object') c.subagent = true;
    c.state = decodeState(d.conversationState) ?? c.state;
    if (num(d.contextTokensUsed)) c.context = { used: d.contextTokensUsed, window: num(d.contextTokenLimit) || undefined };
    else if (c.state?.context) c.context = c.state.context;
    let tasks = todosOf(d.todos);
    if (!tasks.length && c.state?.todos.length) {
      tasks = c.state.todos
        .slice(0, 200)
        .map((id) => db.get('SELECT value AS v FROM cursorDiskKV WHERE key = ?', `agentKv:blob:${id}`)?.v)
        .map((v) => (v instanceof Uint8Array ? todoBlob(v) : undefined))
        .filter((t): t is TaskItem => !!t);
    }
    if (tasks.length && JSON.stringify(tasks) !== JSON.stringify(c.plan?.tasks)) c.plan = planAt(c.plan, tasks, c.version === undefined ? c.headerAt || now : now);
    return before !== seen();
  }
}

interface AgentFile {
  file: string;
  kind: 'grok' | 'cursor';
  mtimeMs: number;
  session?: { id: string; title?: string; cwd?: string; model?: string; startedAt?: number; updatedAt: number; state?: AgentState; archived?: boolean };
  /** The steps of each message, by its blob's id. */
  messages: Map<string, Step[]>;
  plan?: Plan;
  fold?: Fold;
}

/** The steps of one message `{role, content}`: a prompt, or the calls it makes. Results are matched later. */
function readMessage(id: string, order: number, m: Json): { steps: Step[]; results: { call: string; failure?: string }[] } {
  const parts: Json[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
  const steps: Step[] = [];
  const results: { call: string; failure?: string }[] = [];
  parts.forEach((p, i) => {
    const step: Step = { id: `${id}:${i}`, user: false, at: 0, order: order + i / 1_000 };
    if (p?.type === 'text' && m.role === 'user' && typeof p.text === 'string') steps.push({ ...step, user: true, text: p.text.slice(0, 20_000) });
    else if (p?.type === 'text' && m.role === 'assistant') steps.push(step);
    else if (p?.type === 'tool-call' && typeof p.toolName === 'string') {
      const args = parse(p.args) ?? parse(p.input) ?? {};
      steps.push({
        ...step,
        id: str(p.toolCallId) ?? step.id,
        tool: { name: p.toolName, act: toolAct(p.toolName, args, 0), open: true, asks: ASKS.has(plain(p.toolName)), todos: TODOS.has(plain(p.toolName)) ? args : undefined },
      });
    } else if (p?.type === 'tool-result' && typeof p.toolCallId === 'string') {
      const text = typeof p.result === 'string' ? p.result : JSON.stringify(p.result ?? p.output ?? '');
      const code = /(?:exit code:?\s*|"exitCode"\s*:\s*)(-?\d+)/i.exec(text.slice(0, 2_000));
      results.push({ call: p.toolCallId, failure: p.isError === true || (code && Number(code[1]) !== 0) ? text.slice(-600) : undefined });
    }
  });
  return { steps, results };
}

export interface CursorAdapterOptions {
  /** The editor's own `globalStorage` folder, when Kvali runs inside Cursor. */
  extraStorageDirs?: readonly string[];
  platform?: string;
}

export class CursorAdapter implements Adapter {
  readonly id = 'cursor';
  readonly label = 'Cursor';

  private readonly options: CursorAdapterOptions;
  private stores: EditorStore[] = [];
  private readonly agents = new Map<string, AgentFile>();
  private lastLook = -Infinity;
  private lastAgents = -Infinity;
  private warned = false;

  constructor(options: CursorAdapterOptions = {}) {
    this.options = options;
  }

  private grokHomes(ctx: AdapterContext): string[] {
    return [...new Set([ctx.env.GROK_HOME, path.join(ctx.home, '.grok')].filter((d): d is string => !!d))];
  }

  private cursorHome(ctx: AdapterContext): string {
    return ctx.env.CURSOR_DATA_DIR?.trim() || path.join(ctx.home, '.cursor');
  }

  private async databases(ctx: AdapterContext): Promise<string[]> {
    const dirs = new Set(editorUserDataDirs(ctx.home, ctx.env, this.options.platform).filter((d) => path.basename(d) === 'Cursor'));
    // Cursor Nightly and other channels keep a folder of their own beside it.
    for (const d of [...dirs]) for (const e of await listDir(path.dirname(d))) if (e.isDirectory() && /^(?:Cursor|Grok Build)(?:$|[ -])/.test(e.name)) dirs.add(path.join(path.dirname(d), e.name));
    const files = new Set([...dirs].map((d) => path.join(d, 'User', 'globalStorage', 'state.vscdb')));
    for (const s of this.options.extraStorageDirs ?? []) if (/[\\/](?:Cursor|Grok Build)[^\\/]*[\\/]/.test(s)) files.add(path.join(s, 'state.vscdb'));
    return [...files];
  }

  async searchPaths(ctx: AdapterContext): Promise<string[]> {
    return [...(await this.databases(ctx)), ...this.grokHomes(ctx).map((h) => path.join(h, 'agent-host', 'sessions')), path.join(this.cursorHome(ctx), 'chats')];
  }

  async poll(ctx: AdapterContext): Promise<AgentSession[]> {
    const now = ctx.now();
    if (now - this.lastLook >= 30_000) {
      this.lastLook = now;
      const files: string[] = [];
      for (const f of await this.databases(ctx)) if (await statSafe(f)) files.push(f);
      if (files.length && !sqliteModule()) {
        if (!this.warned) ctx.log(`${this.label}: this runtime has no built-in SQLite (node:sqlite, Node 22.13+), so its sessions cannot be read here.`);
        this.warned = true;
        return [];
      }
      for (const s of this.stores) if (!files.includes(s.file)) s.close();
      this.stores = files.map((f) => this.stores.find((s) => s.file === f) ?? new EditorStore(f));
    }
    const out: AgentSession[] = [];
    for (const store of this.stores) {
      const list = (await isolated(ctx, `[cursor] ${store.file}`, () => store.poll(ctx))) ?? [];
      for (const c of list) {
        const s = await isolated(ctx, `[cursor] conversation ${c.id}`, () => this.editorSession(store, c, ctx));
        if (s) out.push(s);
      }
    }
    if (now - this.lastAgents >= 1_000) {
      this.lastAgents = now;
      await this.readAgents(ctx);
    }
    for (const a of this.agents.values()) {
      const s = await isolated(ctx, `[cursor] ${a.file}`, () => this.agentSession(a, ctx));
      if (s) out.push(s);
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, ctx.maxSessionsPerAgent);
  }

  dispose(): void {
    for (const s of this.stores) s.close();
    this.stores = [];
    this.agents.clear();
    this.lastLook = -Infinity;
  }

  private async editorSession(store: EditorStore, c: Composer, ctx: AdapterContext): Promise<AgentSession | undefined> {
    if (c.archived || c.subagent || c.version === undefined) return undefined;
    c.fold ??= fold(c.steps.values(), c.plan);
    const f = c.fold;
    const h = c.header;
    const name = str(h?.name) ?? c.name;
    if (!f.turns && !name) return undefined; // opened and never used
    const now = ctx.now();
    const updatedAt = Math.max(c.changedAt, f.lastAt, Math.min(c.headerAt, now));
    if (now - updatedAt > ctx.activeWindowMs) return undefined;
    const prog = progressOf(f.tasks);
    const finished = prog.total > 0 && prog.done === prog.total ? ('done' as const) : ('idle' as const);
    const quiet = now - updatedAt;
    const run = c.state?.run;
    // The run that belongs to the latest message; the state saved before it says nothing about it.
    const current = run && (run.startedAt === undefined || !f.turn?.startedAt || run.startedAt >= f.turn.startedAt - 60_000) ? run : undefined;
    let status: AgentSession['status'];
    let detail: string | undefined;
    let activity: Activity | undefined;
    if (h?.hasBlockingPendingActions === true) {
      status = 'waiting';
      const call = f.open ?? [...c.steps.values()].filter((s) => s.tool?.open).pop()?.tool;
      detail = !call ? 'Waiting for you' : call.asks ? 'Asked you a question' : `Needs approval: ${call.act.label}`;
      activity = call?.act;
    } else if (f.open?.asks) {
      status = 'waiting';
      detail = 'Asked you a question';
      activity = f.open.act;
    } else {
      const between = f.midway || f.unanswered;
      const open = f.open
        ? true
        : current?.status === 'running'
          ? quiet < (between ? RUN_QUIET_MS : RUN_REPLY_QUIET_MS)
          : !current && (f.unanswered ? quiet < 2 * 60_000 : c.changedAt > 0 && quiet < (between ? QUIET_MS : REPLY_QUIET_MS));
      const ended = open ? await this.turnEnded(c, ctx) : undefined;
      if (open && !(ended && ended.at >= (f.turn?.startedAt ?? 0) && !f.unanswered)) {
        status = 'working';
        activity = f.open?.act ?? { kind: 'thinking', label: 'Thinking', startedAt: f.lastAt || updatedAt };
        const stale = staleness(updatedAt, ctx);
        if (stale) {
          status = 'stale';
          detail = stale;
          activity = undefined;
        }
      } else if (current?.status === 'failed' || ended?.failed) {
        status = 'error';
        detail = 'The turn ended with an error';
      } else {
        status = finished;
        if (current?.status === 'interrupted') detail = 'Stopped';
        else if (h?.hasPendingPlan === true) {
          status = 'waiting';
          detail = 'Plan ready for your review';
        }
      }
    }
    return this.session({
      id: c.id,
      label: this.label,
      host: 'editor',
      title: name,
      cwd: folderOf(h) ?? c.cwd,
      model: f.model ?? c.model,
      fold: f,
      state: c.state,
      context: c.context,
      status,
      detail,
      activity,
      startedAt: parseTime(h?.createdAt) ?? c.createdAt ?? f.startedAt ?? updatedAt,
      updatedAt,
      source: store.file,
      now,
    });
  }

  /**
   * When the turn ended, by the transcript the editor keeps beside the conversation
   * (`~/.cursor/projects/<project>/agent-transcripts/<id>/<id>.jsonl`): its last line says so.
   */
  private async turnEnded(c: Composer, ctx: AdapterContext): Promise<{ at: number; failed: boolean } | undefined> {
    if (!/^[A-Za-z0-9-]{8,80}$/.test(c.id)) return undefined;
    const now = ctx.now();
    const t = (c.transcript ??= { lookedAt: -Infinity, mtimeMs: -1 });
    if (!t.file && now - t.lookedAt >= 30_000) {
      t.lookedAt = now;
      const root = path.join(this.cursorHome(ctx), 'projects');
      for (const p of (await listDir(root)).slice(0, 500)) {
        for (const f of [path.join(root, p.name, 'agent-transcripts', c.id, `${c.id}.jsonl`), path.join(root, p.name, 'agent-transcripts', `${c.id}.jsonl`)]) if (await statSafe(f)) t.file ??= f;
        if (t.file) break;
      }
    }
    if (!t.file) return undefined;
    const st = await statSafe(t.file);
    if (!st) return undefined;
    if (st.mtimeMs !== t.mtimeMs) {
      t.mtimeMs = st.mtimeMs;
      const last = parse(await lastLine(t.file));
      t.endedAt = last?.type === 'turn_ended' ? st.mtimeMs : undefined;
      t.failed = last?.status === 'error';
    }
    return t.endedAt !== undefined ? { at: t.endedAt, failed: t.failed === true } : undefined;
  }

  /** The terminal agents' sessions: reads those whose database changed. */
  private async readAgents(ctx: AdapterContext): Promise<void> {
    if (!sqliteModule()) return;
    const now = ctx.now();
    const found: { file: string; kind: AgentFile['kind']; mtimeMs: number }[] = [];
    const add = async (file: string, kind: AgentFile['kind']) => {
      const [db, wal] = await Promise.all([statSafe(file), statSafe(`${file}-wal`)]);
      const mtimeMs = db ? Math.max(db.mtimeMs, wal?.size ? wal.mtimeMs : 0) : 0;
      if (mtimeMs && now - mtimeMs <= ctx.activeWindowMs) found.push({ file, kind, mtimeMs });
    };
    for (const home of this.grokHomes(ctx)) {
      const root = path.join(home, 'agent-host', 'sessions');
      for (const d of await listDir(root)) if (d.isDirectory()) await add(path.join(root, d.name, 'session.sqlite'), 'grok');
    }
    const chats = path.join(this.cursorHome(ctx), 'chats');
    for (const p of await listDir(chats)) {
      if (!p.isDirectory()) continue;
      for (const d of await listDir(path.join(chats, p.name))) if (d.isDirectory()) await add(path.join(chats, p.name, d.name, 'store.db'), 'cursor');
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keep = found.slice(0, ctx.maxSessionsPerAgent);
    const files = new Set(keep.map((k) => k.file));
    for (const f of [...this.agents.keys()]) if (!files.has(f)) this.agents.delete(f);
    for (const k of keep) {
      let a = this.agents.get(k.file);
      if (!a) {
        a = { file: k.file, kind: k.kind, mtimeMs: -1, messages: new Map() };
        this.agents.set(k.file, a);
      }
      if (a.mtimeMs === k.mtimeMs) continue;
      const first = a.mtimeMs < 0;
      a.mtimeMs = k.mtimeMs;
      await isolated(ctx, `[cursor] ${k.file}`, () => this.readAgent(a, first, now));
    }
  }

  private async readAgent(a: AgentFile, first: boolean, now: number): Promise<void> {
    const dir = path.dirname(a.file);
    const side = await readJsonSafe<Json>(path.join(dir, 'meta.json'), 256 << 10);
    const db = ReadOnlyDb.open(a.file, 100);
    if (!db) return;
    try {
      const item = (key: string) => parse(db.get('SELECT CAST(value AS TEXT) AS v FROM ItemTable WHERE key = ?', key)?.v);
      const grok = a.kind === 'grok';
      const blob = (id: string): Uint8Array | undefined => {
        const v = grok ? db.get('SELECT value AS v FROM cursorDiskKV WHERE key = ?', `agentKv:blob:${id}`)?.v : db.get('SELECT data AS v FROM blobs WHERE id = ?', id)?.v;
        return v instanceof Uint8Array ? v : typeof v === 'string' ? Buffer.from(v) : undefined;
      };
      const manifest = grok ? item('agentHost:sessionManifest') : undefined;
      const listing = grok ? item('agentHost:listingProjection') : undefined;
      let meta: Json | undefined;
      if (!grok) {
        const v = db.get("SELECT value AS v FROM meta WHERE key = '0'")?.v;
        const text = v instanceof Uint8Array ? protoText(v) : typeof v === 'string' ? v : undefined;
        meta = parse(text && /^[0-9a-f]+$/i.test(text) ? Buffer.from(text, 'hex').toString('utf8') : text);
      }
      const root = str(grok ? (manifest?.latestRootBlobIdHex ?? side?.latestRootBlobIdHex) : meta?.latestRootBlobId);
      const bytes = root && /^[0-9a-f]{16,128}$/i.test(root) ? blob(root) : undefined;
      const state = bytes ? readAgentState(bytes) : undefined;
      const updatedAt = Math.min(now, Math.max(num(listing?.updatedAtMs), num(side?.updatedAtMs), a.mtimeMs));
      // Each message is read once; the newest say what the session does.
      const messages = new Map<string, Step[]>();
      const results: { call: string; failure?: string }[] = [];
      let cwd = str(side?.workspacePaths?.[0]);
      (state?.messages ?? []).forEach((id, i, list) => {
        // The first few hold the folder and the request; a long session's middle is left out.
        if (i > 8 && i < list.length - MAX_BUBBLES) return;
        const buf = blob(id);
        const m = buf && buf.length <= MAX_ROW ? parse(buf) : undefined;
        if (!m) return;
        if (!cwd && m.role === 'user') cwd = workspacePath(m, grok ? undefined : path.basename(path.dirname(dir)));
        const r = readMessage(id, i, m);
        const at = a.messages.get(id)?.[0]?.at ?? (first ? 0 : now);
        for (const s of r.steps) {
          s.at = at;
          if (s.tool) s.tool.act.startedAt = at || updatedAt;
        }
        messages.set(id, r.steps);
        results.push(...r.results);
      });
      const calls = new Map([...messages.values()].flat().map((s) => [s.id, s]));
      for (const r of results) {
        const tool = calls.get(r.call)?.tool;
        if (!tool) continue;
        tool.open = false;
        tool.failure = r.failure;
      }
      const tasks = (state?.todos ?? []).slice(0, 200).map((id) => blob(id)).map((b) => (b ? todoBlob(b) : undefined)).filter((t): t is TaskItem => !!t);
      if (tasks.length && JSON.stringify(tasks) !== JSON.stringify(a.plan?.tasks)) a.plan = planAt(a.plan, tasks, updatedAt);
      a.messages = messages;
      a.fold = undefined;
      a.session = {
        id: str(side?.sessionId) ?? str(manifest?.sessionId) ?? str(meta?.agentId) ?? path.basename(dir),
        title: str(listing?.title) ?? str(side?.title) ?? (/^New (?:Agent|Chat)$/i.test(String(meta?.name ?? '')) ? undefined : str(meta?.name)),
        cwd: cwd ?? a.session?.cwd,
        model: str(item('agentHost:turnModel')?.modelId) ?? str(meta?.lastUsedModel),
        startedAt: parseTime(side?.createdAtMs) ?? parseTime(manifest?.createdAtMs) ?? parseTime(meta?.createdAt),
        updatedAt,
        state,
        archived: side?.isArchived === true,
      };
    } finally {
      db.close();
    }
  }

  private agentSession(a: AgentFile, ctx: AdapterContext): AgentSession | undefined {
    const s = a.session;
    if (!s || s.archived) return undefined;
    a.fold ??= fold([...a.messages.values()].flat(), a.plan);
    const f = a.fold;
    if (!f.turns) return undefined;
    const now = ctx.now();
    const run = s.state?.run;
    const prog = progressOf(f.tasks);
    const quiet = now - s.updatedAt;
    let status: AgentSession['status'] = prog.total > 0 && prog.done === prog.total ? 'done' : 'idle';
    let detail: string | undefined;
    let activity: Activity | undefined;
    const busy = run ? run.status === 'running' : (f.open !== undefined || f.unanswered) && quiet < 10 * 60_000;
    if (busy && f.open?.asks) {
      status = 'waiting';
      detail = 'Asked you a question';
      activity = f.open.act;
    } else if (busy) {
      status = 'working';
      activity = f.open?.act ?? { kind: 'thinking', label: 'Thinking', startedAt: s.updatedAt };
      const stale = staleness(s.updatedAt, ctx);
      if (stale) {
        status = 'stale';
        detail = stale;
        activity = undefined;
      }
    } else if (run?.status === 'failed') {
      status = 'error';
      detail = 'The turn ended with an error';
    } else if (run?.status === 'interrupted') detail = 'Stopped';
    const startedAt = s.startedAt ?? s.updatedAt;
    return this.session({
      id: s.id,
      label: a.kind === 'grok' ? 'Grok Build' : this.label,
      host: 'terminal',
      title: s.title,
      cwd: s.cwd,
      model: s.model ?? f.model,
      // Its messages carry no times: the run says when the turn began.
      fold: f.turn ? { ...f, turn: { ...f.turn, startedAt: run?.startedAt ?? (f.turn.startedAt || startedAt) } } : f,
      state: s.state,
      context: s.state?.context,
      status,
      detail,
      activity,
      startedAt,
      updatedAt: s.updatedAt,
      source: a.file,
      now,
    });
  }

  private session(x: {
    id: string;
    label: string;
    host: AgentSession['host'];
    title?: string;
    cwd?: string;
    model?: string;
    fold: Fold;
    state?: AgentState;
    context?: { used: number; window?: number };
    status: AgentSession['status'];
    detail?: string;
    activity?: Activity;
    startedAt: number;
    updatedAt: number;
    source: string;
    now: number;
  }): AgentSession {
    const f = x.fold;
    const live = x.status === 'working' || x.status === 'stale';
    const loop = live ? f.loops.current(x.now) : undefined;
    const runs: SubagentRun[] = (x.state?.subagents ?? []).map(({ call: _call, ...r }) => ({ ...r, startedAt: f.turn?.startedAt ?? x.startedAt }));
    const active = runs.filter((r) => r.status === 'running').length;
    return {
      key: `cursor:${x.id}`,
      agent: 'cursor',
      agentLabel: x.label,
      id: x.id,
      title: x.title ? truncate(x.title, 100) : (f.prompt ?? 'Untitled session'),
      titleFromPrompt: !x.title && f.prompt ? true : undefined,
      projectPath: x.cwd ? (findGitRoot(x.cwd) ?? x.cwd) : undefined,
      cwd: x.cwd,
      model: x.model && x.model !== 'default' ? x.model : undefined,
      host: x.host,
      status: x.status,
      statusDetail: x.detail,
      startedAt: x.startedAt,
      updatedAt: x.updatedAt,
      tasks: f.tasks,
      activity: x.activity,
      turn: f.turn,
      turns: f.turns,
      current: live ? currentStep(f) : undefined,
      recent: f.recent.slice(0, 5),
      loop: loop ? { label: loop.label, detail: loop.detail, count: loop.count, sameError: loop.sameError, since: loop.since } : undefined,
      tokens: f.tokens ? { ...f.tokens } : undefined,
      daily: Object.keys(f.daily).length ? f.daily : undefined,
      context: x.context,
      activeSubagents: live && active ? active : undefined,
      subagents: runs.length ? { runs: runs.slice(-8), more: Math.max(0, runs.length - 8) } : undefined,
      goal: goalOf(x.state?.goal, x.updatedAt),
      sources: [x.source],
    };
  }
}

/** The last complete line of a file, from its last 64 KB. */
async function lastLine(file: string): Promise<string | undefined> {
  return (await readTailSafe(file))?.trimEnd().split('\n').pop();
}

/** The folder a session of the Cursor CLI ran in, which its first message names; its own folder is that path's MD5. */
function workspacePath(m: Json, md5: string | undefined): string | undefined {
  const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('\n') : '';
  const p = /^\s*Workspace Path:[ \t]*(\S.*?)[ \t]*$/m.exec(text.slice(0, 20_000))?.[1];
  if (!p || !path.isAbsolute(p)) return undefined;
  return !md5 || createHash('md5').update(p).digest('hex') === md5 ? p : undefined;
}

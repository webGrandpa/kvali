/**
 * VS Code's "Local" Copilot chats: the ones that run in the editor itself, not on the Copilot
 * CLI's runtime (those are in `~/.copilot`, see copilot.ts).
 *
 * VS Code saves each to `<user data>/User/workspaceStorage/<hash>/chatSessions/<id>.jsonl`, and
 * those of a window without a folder to `User/globalStorage/emptyWindowChatSessions/`. The file is
 * a log of changes to one JSON object: `{kind: 0, v}` the whole object, `{kind: 1, k, v}` set the
 * value at the path `k`, `{kind: 2, k, v, i}` push to the array at `k` (cut to `i` first), and
 * `{kind: 3, k}` delete. Older versions keep the object in one `.json` file.
 *
 * VS Code writes it about once a minute, so what Kvali shows of these chats can be a minute old.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolated, staleness, type AdapterContext } from '../adapter.ts';
import type { Activity, AgentSession, DailyUsage, TaskItem, TaskStatus, TokenUsage } from '../model.ts';
import { emptyTokens, progressOf, totalTokens } from '../model.ts';
import { editorUserDataDirs } from '../util/editors.ts';
import { findGitRoot, listDir, readJsonSafe, readTextSafe, statSafe } from '../util/fs.ts';
import { JsonlTail } from '../util/jsonl.ts';
import { TaskTimer } from '../util/task-timer.ts';
import { basename, contentText, errorMessage, firstLine, summarizeCommand, truncate } from '../util/text.ts';
import { addTaskDone, dayKey, parseTime } from '../util/time.ts';

type Json = Record<string, any>;

/** VS Code and the builds of it that run Copilot. */
const APPS = new Set(['Code', 'Code - Insiders', 'Code - OSS', 'VSCodium', 'VSCodium - Insiders']);
/** A chat's first line holds all of it. */
const MAX_FILE = 64 << 20;

/** A part of a reply, as much of it as Kvali needs: a tool call, or anything else. */
export interface ChatPart {
  tool?: {
    act: Activity;
    /** Not over yet. */
    open: boolean;
    /** Nobody and no setting has allowed it yet. */
    unconfirmed: boolean;
    asks: boolean;
    todos?: TaskItem[];
  };
}

export interface ChatRequest {
  id: string;
  at: number;
  text?: string;
  model?: string;
  parts: ChatPart[];
  /** `ResponseModelState`: 0 pending, 1 complete, 2 cancelled, 3 failed, 4 needs your input. */
  state?: number;
  endedAt?: number;
  elapsedMs?: number;
  error?: string;
  context?: { used: number; window?: number };
  promptTokens?: number;
  tokens?: TokenUsage;
  /** Started by VS Code, not by the person. */
  system?: boolean;
}

export interface ChatState {
  id?: string;
  title?: string;
  createdAt?: number;
  folder?: string;
  requests: ChatRequest[];
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function fileOf(uri: unknown): string | undefined {
  const o = uri && typeof uri === 'object' ? (uri as Json) : undefined;
  if (o && (o.scheme === undefined || o.scheme === 'file')) return str(o.fsPath) ?? str(o.path);
  const text = str(uri) ?? str(o?.external);
  if (!text?.startsWith('file://')) return undefined;
  try {
    return fileURLToPath(text);
  } catch {
    return undefined;
  }
}

/** A message with links to files ("Reading [](file:///work/a.ts#1-20)") as words: the files' names in their place. */
function words(message: unknown): { text: string; files: string[] } {
  const raw = typeof message === 'string' ? message : str((message as Json | undefined)?.value) ?? '';
  const files: string[] = [];
  const text = raw
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, (_all, label: string, target: string) => {
      const name = label || basename(target.split(/[#?]/)[0] ?? '');
      let shown = name;
      try {
        shown = decodeURIComponent(name);
      } catch {
        // as it is
      }
      if (/^file:/.test(target)) files.push(shown);
      return shown;
    })
    .replace(/[`*]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { text, files };
}

const LABELS: [RegExp, string, Activity['kind']][] = [
  [/terminal|runinterminal/i, 'Shell', 'command'],
  [/todo/i, 'Update plan', 'tool'],
  [/ask_?questions?/i, 'Question', 'tool'],
  [/subagent/i, 'Subagent', 'subagent'],
  [/read_?file|viewimage|readproject/i, 'Read', 'tool'],
  [/create_?(?:file|directory|new)/i, 'Write', 'tool'],
  [/replace_?string|multireplace|insert_?edit|apply_?patch|edit_?(?:file|notebook)/i, 'Edit', 'tool'],
  [/find_?|_search|searchcodebase|searchworkspace|githubtext/i, 'Search', 'tool'],
  [/list_?dir/i, 'List files', 'tool'],
  [/fetch/i, 'Fetch', 'tool'],
  [/run_?tests/i, 'Run tests', 'command'],
  [/geterrors|get_errors/i, 'Check errors', 'tool'],
];

function readPart(p: any): ChatPart {
  if (p?.kind !== 'toolInvocationSerialized') return {};
  const id = String(p.toolId ?? 'tool');
  const data: Json = p.toolSpecificData && typeof p.toolSpecificData === 'object' ? p.toolSpecificData : {};
  const said = words(p.invocationMessage);
  const [, label, kind] = LABELS.find(([re]) => re.test(id)) ?? [undefined, said.text ? truncate(said.text, 80) : id.replace(/^mcp_/, ''), 'tool' as const];
  const c = data.commandLine;
  const command = data.kind === 'terminal' ? (str(c?.forDisplay) ?? str(c?.userEdited) ?? str(c?.toolEdited) ?? str(c?.original) ?? str(data.command)) : undefined;
  const detail = command
    ? summarizeCommand(command)
    : data.kind === 'subagent'
      ? str(data.description)
      : said.files.length
        ? said.files.join(', ')
        : label === said.text || label === 'Update plan' || label === 'Question'
          ? undefined
          : said.text || undefined;
  const startedAt = parseTime(p.startedAt) ?? 0;
  const endedAt = parseTime(p.completedAt);
  const todos: TaskItem[] | undefined =
    data.kind === 'todoList' && Array.isArray(data.todoList)
      ? data.todoList
          .filter((t: any) => typeof t?.title === 'string' && t.title.trim())
          .map((t: any, i: number) => ({ id: String(t.id ?? i + 1), title: t.title.trim(), status: todoStatus(t.status) }))
      : undefined;
  return {
    tool: {
      act: { kind, label, detail: detail ? truncate(detail, 80) : undefined, startedAt, ...(endedAt ? { endedAt } : {}) },
      // `isComplete` is written as true for every call; its summary says otherwise.
      open: !endedAt && p.summary?.kind === 'incomplete',
      unconfirmed: p.isConfirmed === undefined || p.isConfirmed === null,
      asks: label === 'Question',
      todos,
    },
  };
}

function todoStatus(s: unknown): TaskStatus {
  return s === 'completed' ? 'completed' : s === 'in-progress' ? 'in_progress' : 'pending';
}

const readParts = (v: unknown): ChatPart[] => (Array.isArray(v) ? v.map(readPart) : []);

/** Takes one property of a request; the ones Kvali has no use for are left out. */
function setRequest(r: ChatRequest, key: string, v: any): void {
  switch (key) {
    case 'requestId':
      r.id = String(v ?? '');
      return;
    case 'timestamp':
      r.at = parseTime(v) ?? 0;
      return;
    case 'message':
      r.text = (str(v) ?? str(v?.text) ?? contentText(v?.parts))?.slice(0, 4_000);
      return;
    case 'modelId':
      r.model = str(v)?.replace(/^copilot\//, '');
      return;
    case 'response':
      r.parts = readParts(v);
      return;
    case 'modelState':
      r.state = typeof v?.value === 'number' ? v.value : undefined;
      r.endedAt = parseTime(v?.completedAt);
      return;
    case 'isCanceled': // before 1.10x, instead of `modelState`
      if (v === true) r.state = 2;
      return;
    case 'result':
      r.error = v?.errorDetails ? firstLine(errorMessage(v.errorDetails) ?? 'The request failed', 140) : undefined;
      return;
    case 'elapsedMs':
      r.elapsedMs = num(v) || undefined;
      return;
    case 'promptTokens':
      r.promptTokens = num(v) || undefined;
      return;
    case 'contextUsage':
      r.context = num(v?.currentTokens) ? { used: v.currentTokens, window: num(v.tokenLimit) || undefined } : undefined;
      return;
    case 'modelTotals': {
      r.tokens = undefined;
      for (const t of Array.isArray(v) ? v : []) {
        const u = (r.tokens ??= emptyTokens());
        const cached = Math.min(num(t?.inputTokens), num(t?.cachedTokens));
        u.input += num(t?.inputTokens) - cached;
        u.cacheRead += cached;
        u.output += num(t?.outputTokens);
      }
      return;
    }
    case 'isSystemInitiated':
      r.system = v === true;
      return;
    default:
      return;
  }
}

function readRequest(v: any): ChatRequest {
  const r: ChatRequest = { id: '', at: 0, parts: [] };
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) setRequest(r, k, x);
  return r;
}

function setChat(st: ChatState, key: string, v: any): void {
  switch (key) {
    case 'sessionId':
      st.id = str(v);
      return;
    case 'customTitle':
      st.title = str(v)?.trim() || undefined;
      return;
    case 'creationDate':
      st.createdAt = parseTime(v);
      return;
    case 'workingDirectory':
      st.folder = fileOf(v);
      return;
    case 'requests':
      st.requests = Array.isArray(v) ? v.map(readRequest) : [];
      return;
    default:
      return;
  }
}

export function readChat(v: unknown): ChatState {
  const st: ChatState = { requests: [] };
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) setChat(st, k, x);
  return st;
}

/** Applies one line of the log. */
export function applyChatEntry(st: ChatState, entry: unknown): void {
  const e = entry as { kind?: unknown; k?: unknown; v?: unknown; i?: unknown } | undefined;
  if (e?.kind === 0) {
    const fresh = readChat(e.v);
    for (const k of Object.keys(st) as (keyof ChatState)[]) delete st[k];
    Object.assign(st, fresh);
    return;
  }
  const k = Array.isArray(e?.k) ? (e.k as (string | number)[]) : [];
  if (!e || !k.length) return;
  if (k[0] !== 'requests') {
    if (k.length === 1 && e.kind !== 2) setChat(st, String(k[0]), e.kind === 3 ? undefined : e.v);
    return;
  }
  const cut = (list: unknown[]) => {
    if (typeof e.i === 'number' && e.i >= 0 && e.i < list.length) list.length = e.i;
  };
  if (k.length === 1) {
    if (e.kind === 2) {
      cut(st.requests);
      if (Array.isArray(e.v)) st.requests.push(...e.v.map(readRequest));
    } else setChat(st, 'requests', e.kind === 3 ? undefined : e.v);
    return;
  }
  const i = Number(k[1]);
  if (!Number.isInteger(i) || i < 0 || i > st.requests.length) return;
  if (k.length === 2) {
    if (e.kind === 1) st.requests[i] = readRequest(e.v);
    return;
  }
  const r = st.requests[i];
  if (!r) return;
  const key = String(k[2]);
  if (key === 'response' && e.kind === 2) {
    cut(r.parts);
    if (Array.isArray(e.v)) r.parts.push(...e.v.map(readPart));
  } else if (key === 'response' && k.length === 4 && e.kind === 1) {
    const j = Number(k[3]);
    if (Number.isInteger(j) && j >= 0 && j <= r.parts.length) r.parts[j] = readPart(e.v);
  } else if (key === 'message' && k[3] === 'text') r.text = str(e.v)?.slice(0, 4_000);
  else if (k.length === 3) setRequest(r, key, e.kind === 3 ? undefined : e.v);
}

interface Tracked {
  file: string;
  folder?: string;
  state: ChatState;
  tail?: JsonlTail;
  mtimeMs: number;
}

export interface VsCodeChatOptions {
  /** More `globalStorage` folders of editors, besides the usual places: Kvali's own editor's. */
  extraStorageDirs?: readonly string[];
  platform?: string;
}

export class VsCodeChats {
  private readonly options: VsCodeChatOptions;
  private readonly tracked = new Map<string, Tracked>();
  private readonly folders = new Map<string, string | undefined>();
  private lastDiscovery = -Infinity;

  constructor(options: VsCodeChatOptions = {}) {
    this.options = options;
  }

  /** `<user data>/User` of each VS Code. */
  private userDirs(ctx: AdapterContext): string[] {
    const portable = ctx.env.VSCODE_PORTABLE ? path.join(ctx.env.VSCODE_PORTABLE, 'user-data') : undefined;
    const dirs = editorUserDataDirs(ctx.home, ctx.env, this.options.platform).filter((d) => d === portable || APPS.has(path.basename(d)));
    const own = (this.options.extraStorageDirs ?? []).filter((d) => path.basename(d) === 'globalStorage').map((d) => path.dirname(d));
    // Kvali's own editor counts when it is a VS Code: a portable one lives anywhere.
    return [...new Set([...dirs.map((d) => path.join(d, 'User')), ...own.filter((d) => !/[\\/](?:Cursor|Windsurf|Antigravity|Trae|Kiro|Void)\b/i.test(d))])];
  }

  async searchPaths(ctx: AdapterContext): Promise<string[]> {
    const out: string[] = [];
    for (const u of this.userDirs(ctx)) if (await statSafe(u)) out.push(path.join(u, 'workspaceStorage'));
    return out;
  }

  /** The folder a `workspaceStorage/<hash>` belongs to. */
  private async folderOf(dir: string): Promise<string | undefined> {
    if (!this.folders.has(dir)) {
      const w = await readJsonSafe<Json>(path.join(dir, 'workspace.json'), 64 << 10);
      const file = fileOf(w?.workspace) ?? fileOf(w?.configuration);
      this.folders.set(dir, fileOf(w?.folder) ?? (file ? path.dirname(file) : undefined));
    }
    return this.folders.get(dir);
  }

  private async discover(ctx: AdapterContext): Promise<void> {
    const now = ctx.now();
    const found: { file: string; folder?: string; mtimeMs: number }[] = [];
    const look = async (dir: string, folder?: () => Promise<string | undefined>) => {
      for (const f of await listDir(dir)) {
        if (!f.isFile() || !/\.jsonl?$/.test(f.name)) continue;
        const file = path.join(dir, f.name);
        const st = await statSafe(file);
        if (st && st.size && now - st.mtimeMs <= ctx.activeWindowMs) found.push({ file, folder: await folder?.(), mtimeMs: st.mtimeMs });
      }
    };
    for (const user of this.userDirs(ctx)) {
      await look(path.join(user, 'globalStorage', 'emptyWindowChatSessions'));
      const root = path.join(user, 'workspaceStorage');
      for (const w of await listDir(root)) if (w.isDirectory()) await look(path.join(root, w.name, 'chatSessions'), () => this.folderOf(path.join(root, w.name)));
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    // A chat saved in the old format and then in the new one: the log is the current one.
    const logs = new Set(found.filter((f) => f.file.endsWith('.jsonl')).map((f) => f.file));
    const keep = found.filter((f) => f.file.endsWith('.jsonl') || !logs.has(`${f.file}l`)).slice(0, ctx.maxSessionsPerAgent);
    const files = new Set(keep.map((f) => f.file));
    for (const f of [...this.tracked.keys()]) if (!files.has(f)) this.tracked.delete(f);
    for (const f of keep) {
      if (this.tracked.has(f.file)) continue;
      this.tracked.set(f.file, { file: f.file, folder: f.folder, state: { requests: [] }, tail: f.file.endsWith('.jsonl') ? new JsonlTail(f.file, { maxLine: MAX_FILE }) : undefined, mtimeMs: -1 });
    }
  }

  async poll(ctx: AdapterContext): Promise<AgentSession[]> {
    const now = ctx.now();
    if (now - this.lastDiscovery >= 10_000) {
      this.lastDiscovery = now;
      await this.discover(ctx);
    }
    const out: AgentSession[] = [];
    for (const t of this.tracked.values()) {
      const s = await isolated(ctx, `[copilot] ${path.basename(t.file)}`, async () => {
        if (t.tail) {
          await t.tail.read(
            (e) => applyChatEntry(t.state, e),
            () => {
              t.state = { requests: [] };
            },
          );
          t.mtimeMs = t.tail.modifiedAt;
        } else {
          const st = await statSafe(t.file);
          if (st && st.mtimeMs !== t.mtimeMs) {
            t.mtimeMs = st.mtimeMs;
            const text = await readTextSafe(t.file, MAX_FILE);
            if (text) t.state = readChat(JSON.parse(text));
          }
        }
        return chatSession(t, ctx);
      });
      if (s) out.push(s);
    }
    return out;
  }
}

function chatSession(t: Tracked, ctx: AdapterContext): AgentSession | undefined {
  const st = t.state;
  const last = st.requests[st.requests.length - 1];
  if (!last) return undefined;
  const now = ctx.now();
  const saved = Math.min(now, Math.max(0, t.mtimeMs));
  const daily: Record<string, DailyUsage> = {};
  const timer = new TaskTimer((at) => addTaskDone(daily, at));
  let tasks: TaskItem[] = [];
  let tokens: TokenUsage | undefined;
  const recent: Activity[] = [];
  for (const r of st.requests) {
    const end = r.endedAt ?? (r.at && r.elapsedMs ? r.at + r.elapsedMs : undefined);
    if (end && r.elapsedMs) {
      const b = (daily[dayKey(end)] ??= { tokens: 0, costUsd: 0 });
      b.activeMs = (b.activeMs ?? 0) + r.elapsedMs;
    }
    if (r.tokens) {
      const u = (tokens ??= emptyTokens());
      u.input += r.tokens.input;
      u.output += r.tokens.output;
      u.cacheRead += r.tokens.cacheRead;
      (daily[dayKey(end ?? r.at ?? now)] ??= { tokens: 0, costUsd: 0 }).tokens += totalTokens(r.tokens);
    }
    for (const p of r.parts) {
      if (!p.tool) continue;
      const at = p.tool.act.startedAt || r.at;
      if (p.tool.todos) {
        tasks = p.tool.todos;
        timer.observe(tasks, at);
        continue;
      }
      timer.step();
      recent.unshift(p.tool.act.startedAt ? p.tool.act : { ...p.tool.act, startedAt: at });
      if (recent.length > 5) recent.length = 5;
    }
  }
  const prog = progressOf(tasks);
  const running = last.state === 0 || last.state === 4;
  const tool = [...last.parts].reverse().find((p) => p.tool)?.tool;
  const updatedAt = running ? Math.max(saved, last.at) : Math.max(last.endedAt ?? 0, last.at + (last.elapsedMs ?? 0)) || saved;
  let status: AgentSession['status'] = prog.total > 0 && prog.done === prog.total ? 'done' : 'idle';
  let detail: string | undefined;
  let activity: Activity | undefined;
  if (last.state === 4) {
    status = 'waiting';
    detail = tool?.asks ? 'Asked you a question' : tool?.unconfirmed ? `Needs approval: ${tool.act.label}` : 'Waiting for you';
    activity = tool?.act;
  } else if (running) {
    status = 'working';
    activity = tool?.open ? tool.act : { kind: 'thinking', label: 'Thinking', startedAt: saved };
    const stale = staleness(updatedAt, ctx);
    if (stale) {
      status = 'stale';
      detail = stale;
      activity = undefined;
    }
  } else if (last.state === 2) detail = 'Stopped';
  else if (last.state === 3) {
    status = 'error';
    detail = last.error ?? 'The request failed';
  }
  const id = st.id ?? path.basename(t.file).replace(/\.jsonl?$/, '');
  const prompt = st.requests.find((r) => !r.system && r.text?.trim())?.text;
  const folder = st.folder ?? t.folder;
  return {
    key: `copilot:${id}`,
    agent: 'copilot',
    agentLabel: 'Copilot',
    id,
    title: st.title ? truncate(st.title, 100) : prompt ? firstLine(prompt, 100) : 'Untitled session',
    titleFromPrompt: !st.title && prompt ? true : undefined,
    projectPath: folder ? (findGitRoot(folder) ?? folder) : undefined,
    cwd: folder,
    model: last.model && last.model !== 'auto' ? last.model : undefined,
    host: 'editor',
    status,
    statusDetail: detail,
    startedAt: st.createdAt ?? st.requests[0]!.at ?? updatedAt,
    updatedAt,
    tasks,
    activity,
    turn: { steps: last.parts.filter((p) => p.tool && !p.tool.todos).length, startedAt: last.at || updatedAt },
    turns: st.requests.length,
    current: status === 'working' || status === 'stale' ? timer.current(tasks) : undefined,
    recent,
    tokens,
    daily,
    context: last.context ?? (last.promptTokens ? { used: last.promptTokens } : undefined),
    sources: [t.file],
  };
}

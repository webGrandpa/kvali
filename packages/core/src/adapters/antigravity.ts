/**
 * Google Antigravity agent adapter.
 *
 * Each conversation lives in <brain>/<conversation-id>/ where <brain> is
 * ~/.gemini/antigravity-ide/brain (current IDE) or ~/.gemini/antigravity/brain (older builds):
 *
 *   task.md                               the agent's task list (markdown checklist)
 *   task.md.metadata.json                 { artifactType, summary, updatedAt }
 *   .system_generated/logs/transcript.jsonl   one line per step:
 *       { step_index, source, type, status, created_at, content, tool_calls: [{ name, args }],
 *         model, input_tokens, output_tokens, cache_read_tokens }   (the model's steps, newer versions)
 *   .system_generated/subagents/<conversation-id>.json   a subagent it started: { subagentDescriptor: { typeName, role } }
 *
 * The Antigravity CLI (`agy`) keeps its data in ~/.gemini/antigravity, and beside the brain a
 * conversation_summaries.db (SQLite) with each conversation's title, run status
 * (CASCADE_RUN_STATUS_IDLE / RUNNING / BUSY / CANCELING), workspace and parent. Kvali reads it
 * read-only where the runtime has SQLite, for the title, an exact status and the project.
 *
 * Tool call args are JSON-encoded strings and include a human readable `toolAction`
 * ("Running pnpm check-types"), which becomes the session's current activity. Tokens come from
 * the model's steps where the transcript records them (older versions record none). A subagent's
 * conversation is part of its parent's card: its tokens count there, and it is listed there.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Adapter, AdapterContext } from '../adapter.ts';
import { SOON_MS, isolated } from '../adapter.ts';
import type { Activity, AgentSession, DailyUsage, SubagentRun, TaskItem, TokenUsage } from '../model.ts';
import { addTokens, emptyTokens, progressOf, totalTokens } from '../model.ts';
import { parseChecklist } from '../util/checklist.ts';
import { findGitRoot, isWithin, listDir, readJsonSafe, readTextSafe, statSafe } from '../util/fs.ts';
import { JsonlTail } from '../util/jsonl.ts';
import { ReadOnlyDb, sqliteModule } from '../util/sqlite.ts';
import { errorMessage, firstLine, truncate } from '../util/text.ts';
import { TaskTimer } from '../util/task-timer.ts';
import { addTaskDone, addWork, dayKey, parseTime } from '../util/time.ts';

const ASK_TOOLS = new Set(['ask_permission', 'ask_question', 'request_feedback', 'notify_user']);
const PATH_ARGS: Record<string, number> = {
  Cwd: 5,
  DirectoryPath: 2,
  SearchDirectory: 2,
  SearchPath: 1,
  AbsolutePath: 1,
  TargetFile: 1,
  File: 1,
};
/** A step that is not followed by anything for this long means the agent stopped. */
const PAUSED_AFTER_MS = 5 * 60_000;

interface Step {
  type: string;
  status: string;
  source: string;
  at: number;
  tools: string[];
}

interface AgState {
  id: string;
  dir: string;
  tail: JsonlTail;
  startedAt?: number;
  updatedAt: number;
  lastStep?: Step;
  activity?: Activity;
  pendingAsk?: string;
  firstInput?: string;
  model?: string;
  error?: string;
  votes: Map<string, number>;
  project?: string;
  projectVotesAt: number;
  task?: { mtimeMs: number; title?: string; tasks: TaskItem[]; summary?: string };
  steps: number;
  turnSteps: number;
  turnStartedAt?: number;
  timer: TaskTimer;
  recent: Activity[];
  /** Work time, finished steps and tokens per day. */
  daily: Record<string, DailyUsage>;
  lastStepAt?: number;
  /** Tokens of the model's steps, where the transcript records them. */
  tokens?: TokenUsage;
  costUsd: number;
  pricedAll: boolean;
  /** The latest model call's context: its input, cached or not. */
  context?: number;
  /** The model the latest step ran on, as the transcript names it. */
  stepModel?: string;
  /** The subagents it started: conversation id → their role and kind. */
  subagentDir?: { mtimeMs: number; list: { id: string; role?: string; type?: string }[] };
}

/** A conversation as the CLI's conversation_summaries.db has it. */
interface Summary {
  title?: string;
  /** IDLE, RUNNING, BUSY, CANCELING (without CASCADE_RUN_STATUS_). */
  status?: string;
  /** Idle, with work of its own still going on. */
  notFullyIdle: boolean;
  killed: boolean;
  parentId?: string;
  workspace?: string;
  /** When the summary was last written. */
  at?: number;
}

const RUNNING_STATES = new Set(['RUNNING', 'BUSY', 'CANCELING']);
/** Subagents a card lists. */
const RUNS_SHOWN = 5;

/** "2026-11-29 12:30:15.542331+00:00", as the summaries store times; its zero time is no time. */
function summaryTime(v: unknown): number | undefined {
  if (typeof v !== 'string' || !/^(19|20|21)\d\d-/.test(v)) return undefined;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? undefined : ms;
}

/** The first workspace of a summary, as a path: `["file:///Users/me/app"]` → `/Users/me/app`. */
function workspaceOf(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.startsWith('[')) return undefined;
  try {
    const first = (JSON.parse(v) as unknown[]).find((u): u is string => typeof u === 'string' && u.startsWith('file://'));
    return first ? fileURLToPath(first) : undefined;
  } catch {
    return undefined;
  }
}

/** A count from a transcript line: a number, or digits in a string. */
function count(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && /^\d{1,15}$/.test(v)) return Number(v);
  return 0;
}

function decodeArg(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!s.startsWith('"') && !s.startsWith('{') && !s.startsWith('[')) return v;
  try {
    return JSON.parse(s);
  } catch {
    return v;
  }
}

function argmax(m: Map<string, number>): string | undefined {
  let best: string | undefined;
  let bestW = -1;
  for (const [k, w] of m) {
    // On a tie prefer the shorter path (a repository over one of its folders).
    if (w > bestW || (w === bestW && best !== undefined && k.length < best.length)) {
      best = k;
      bestW = w;
    }
  }
  return best;
}

function commonAncestor(dirs: string[]): string | undefined {
  if (!dirs.length) return undefined;
  const split = dirs.map((d) => d.split(path.sep));
  const first = split[0];
  let n = first.length;
  for (const parts of split) {
    let i = 0;
    while (i < n && i < parts.length && parts[i] === first[i]) i += 1;
    n = i;
  }
  const joined = first.slice(0, n).join(path.sep);
  return joined || undefined;
}

export function inferProject(votes: Map<string, number>, home?: string): string | undefined {
  if (votes.size === 0) return undefined;
  let total = 0;
  for (const w of votes.values()) total += w;

  const byGit = new Map<string, number>();
  let gitWeight = 0;
  for (const [dir, w] of votes) {
    const root = findGitRoot(dir);
    if (!root) continue;
    byGit.set(root, (byGit.get(root) ?? 0) + w);
    gitWeight += w;
  }
  if (gitWeight * 2 >= total) return argmax(byGit);

  // No repository: take the common ancestor of folders carrying ≥ 10% of the activity,
  // unless that collapses to something too generic such as the home directory.
  const strong = [...votes].filter(([, w]) => w * 10 >= total).map(([d]) => d);
  const anc = commonAncestor(strong);
  const tooGeneric =
    !anc ||
    anc.split(path.sep).filter(Boolean).length < 2 ||
    (home !== undefined && (isWithin(home, anc) || path.dirname(anc) === home));
  return tooGeneric ? argmax(votes) : anc;
}

function humanize(tool: string): string {
  const map: Record<string, string> = {
    view_file: 'Reading a file',
    list_dir: 'Listing a directory',
    grep_search: 'Searching code',
    run_command: 'Running a command',
    write_to_file: 'Writing a file',
    replace_file_content: 'Editing a file',
    multi_replace_file_content: 'Editing a file',
    search_web: 'Searching the web',
    invoke_subagent: 'Running subagents',
    browser_subagent: 'Using the browser',
  };
  return map[tool] ?? tool.replace(/_/g, ' ');
}

export class AntigravityAdapter implements Adapter {
  readonly id = 'antigravity';
  readonly label = 'Antigravity';

  private readonly tracked = new Map<string, AgState>();
  private lastDiscovery = 0;
  /** A conversation it does not follow yet changed in a watched folder: look for sessions at once. */
  private soon = false;
  private readonly extraBrainDirs: readonly string[];

  constructor(extraBrainDirs: readonly string[] = []) {
    this.extraBrainDirs = extraBrainDirs;
  }

  brainDirs(ctx: AdapterContext): string[] {
    const g = path.join(ctx.home, '.gemini');
    return [path.join(g, 'antigravity-ide', 'brain'), path.join(g, 'antigravity', 'brain'), ...this.extraBrainDirs];
  }

  watchRoots(ctx: AdapterContext): string[] {
    return this.brainDirs(ctx);
  }

  changed(file: string | undefined): void {
    if (file && [...this.tracked.keys()].some((dir) => file === dir || file.startsWith(dir + path.sep))) return;
    this.soon = true;
  }

  async poll(ctx: AdapterContext): Promise<AgentSession[]> {
    const now = ctx.now();
    if (this.tracked.size === 0 || now - this.lastDiscovery >= 5_000 || (this.soon && now - this.lastDiscovery >= SOON_MS)) {
      this.lastDiscovery = now;
      this.soon = false;
      await this.discover(ctx);
    }
    const states = [...this.tracked.values()];
    const read = new Set<AgState>();
    for (const st of states) {
      const ok = await isolated(ctx, `[antigravity] ${st.id}`, async () => {
        await st.tail.read(
          (rec) => this.onStep(st, rec, ctx),
          () => {
            Object.assign(st, this.blank(st.id, st.dir), { tail: st.tail });
          },
        );
        await this.readTask(st);
        await this.readSubagents(st);
        return true;
      });
      if (ok) read.add(st);
    }
    await isolated(ctx, '[antigravity] conversation summaries', async () => this.readSummaries(ctx, states));

    // A subagent's conversation belongs to its parent's card.
    const parentOf = new Map<string, string>();
    for (const st of states) for (const c of st.subagentDir?.list ?? []) if (c.id !== st.id) parentOf.set(c.id, st.id);
    for (const st of states) {
      const parent = this.summaryOf(st)?.parentId;
      if (parent && parent !== st.id) parentOf.set(st.id, parent);
    }
    const byId = new Map(states.map((st) => [st.id, st]));
    const out: AgentSession[] = [];
    for (const st of states) {
      if (!read.has(st) || parentOf.has(st.id)) continue;
      const children = states.filter((c) => parentOf.get(c.id) === st.id && read.has(c));
      const s = await isolated(ctx, `[antigravity] ${st.id}`, async () => this.toSession(st, ctx, children, byId));
      if (s) out.push(s);
    }
    return out;
  }

  /** Per app data folder (the brain's parent): the CLI's conversation summaries, read-only. */
  private readonly summaries = new Map<string, { db?: ReadOnlyDb; triedAt: number; queriedAt: number; columns?: Set<string>; rows: Map<string, Summary> }>();

  private summaryOf(st: AgState): Summary | undefined {
    return this.summaries.get(path.dirname(path.dirname(st.dir)))?.rows.get(st.id);
  }

  private async readSummaries(ctx: AdapterContext, states: AgState[]): Promise<void> {
    const now = ctx.now();
    const byApp = new Map<string, string[]>();
    for (const st of states) {
      const app = path.dirname(path.dirname(st.dir));
      byApp.set(app, [...(byApp.get(app) ?? []), st.id]);
    }
    for (const [app, entry] of this.summaries) {
      if (!byApp.has(app)) {
        entry.db?.close();
        this.summaries.delete(app);
      }
    }
    for (const [app, ids] of byApp) {
      let entry = this.summaries.get(app);
      if (!entry) this.summaries.set(app, (entry = { triedAt: 0, queriedAt: 0, rows: new Map() }));
      if (!entry.db) {
        if (now - entry.triedAt < 30_000 && entry.triedAt) continue;
        entry.triedAt = now;
        const file = path.join(app, 'conversation_summaries.db');
        if (!sqliteModule() || !(await statSafe(file))) continue;
        entry.db = ReadOnlyDb.open(file);
        entry.columns = entry.db?.schema().get('conversation_summaries');
        if (!entry.db || !entry.columns?.has('conversation_id')) {
          entry.db?.close();
          entry.db = undefined;
          continue;
        }
      }
      const db = entry.db;
      if (!db.changed() && now - entry.queriedAt < 15_000) continue;
      entry.queriedAt = now;
      const cols = ['conversation_id', 'title', 'status', 'not_fully_idle', 'killed', 'parent_conversation_id', 'workspace_uris', 'last_modified_time'].filter((c) => entry!.columns!.has(c));
      const rows = db.all(`SELECT ${cols.join(', ')} FROM conversation_summaries WHERE conversation_id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
      entry.rows.clear();
      for (const r of rows) {
        const id = String(r.conversation_id ?? '');
        if (!id) continue;
        const status = typeof r.status === 'string' ? r.status.replace(/^CASCADE_RUN_STATUS_/, '') : undefined;
        entry.rows.set(id, {
          title: typeof r.title === 'string' && r.title.trim() ? firstLine(r.title, 100) : undefined,
          status: status || undefined,
          notFullyIdle: Number(r.not_fully_idle) === 1 || r.not_fully_idle === true,
          killed: Number(r.killed) === 1 || r.killed === true,
          parentId: typeof r.parent_conversation_id === 'string' && r.parent_conversation_id ? r.parent_conversation_id : undefined,
          workspace: workspaceOf(r.workspace_uris),
          at: summaryTime(r.last_modified_time),
        });
      }
    }
  }

  /** The subagents a conversation started, from `.system_generated/subagents/*.json`. */
  private async readSubagents(st: AgState): Promise<void> {
    const dir = path.join(st.dir, '.system_generated', 'subagents');
    const s = await statSafe(dir);
    if (!s) {
      st.subagentDir = undefined;
      return;
    }
    if (st.subagentDir?.mtimeMs === s.mtimeMs) return;
    const list: { id: string; role?: string; type?: string }[] = [];
    for (const f of (await listDir(dir)).filter((e) => e.isFile() && e.name.endsWith('.json')).slice(0, 50)) {
      const j = await readJsonSafe<Record<string, any>>(path.join(dir, f.name), 64 << 10);
      const id = typeof j?.conversationId === 'string' ? j.conversationId : path.basename(f.name, '.json');
      const d = j?.subagentDescriptor && typeof j.subagentDescriptor === 'object' ? j.subagentDescriptor : {};
      list.push({
        id,
        role: typeof d.role === 'string' && d.role.trim() ? truncate(d.role.trim(), 60) : undefined,
        type: typeof d.typeName === 'string' && d.typeName.trim() ? truncate(d.typeName.trim(), 40) : undefined,
      });
    }
    st.subagentDir = { mtimeMs: s.mtimeMs, list };
  }

  private blank(id: string, dir: string): AgState {
    const daily: Record<string, DailyUsage> = {};
    return {
      id,
      dir,
      tail: new JsonlTail(path.join(dir, '.system_generated', 'logs', 'transcript.jsonl')),
      updatedAt: 0,
      votes: new Map(),
      projectVotesAt: -1,
      steps: 0,
      turnSteps: 0,
      timer: new TaskTimer((at) => addTaskDone(daily, at)),
      recent: [],
      daily,
      costUsd: 0,
      pricedAll: true,
    };
  }

  private async discover(ctx: AdapterContext): Promise<void> {
    const now = ctx.now();
    const found: { dir: string; id: string; mtimeMs: number }[] = [];
    for (const brain of this.brainDirs(ctx)) {
      for (const d of await listDir(brain)) {
        if (!d.isDirectory() || !/^[0-9a-f-]{36}$/i.test(d.name)) continue;
        const dir = path.join(brain, d.name);
        const stats = await Promise.all([
          statSafe(path.join(dir, '.system_generated', 'logs', 'transcript.jsonl')),
          statSafe(path.join(dir, 'task.md')),
        ]);
        const mtimeMs = Math.max(...stats.map((s) => s?.mtimeMs ?? 0));
        if (mtimeMs && now - mtimeMs <= ctx.activeWindowMs) found.push({ dir, id: d.name, mtimeMs });
      }
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keep = found.slice(0, ctx.maxSessionsPerAgent);
    const keepSet = new Set(keep.map((k) => k.dir));
    for (const k of keep) if (!this.tracked.has(k.dir)) this.tracked.set(k.dir, this.blank(k.id, k.dir));
    for (const dir of [...this.tracked.keys()]) if (!keepSet.has(dir)) this.tracked.delete(dir);
  }

  private onStep(st: AgState, rec: unknown, ctx: AdapterContext): void {
    if (!rec || typeof rec !== 'object') return;
    const o = rec as Record<string, any>;
    const at = parseTime(o.created_at) ?? st.updatedAt;
    st.steps += 1;
    const type = String(o.type ?? '');
    if (at) {
      if (st.startedAt === undefined || at < st.startedAt) st.startedAt = at;
      if (at > st.updatedAt) st.updatedAt = at;
      // The agent's own steps close a stretch of its work; the person's input does not.
      if (type !== 'USER_INPUT') addWork(st.daily, st.lastStepAt, at);
      if (st.lastStepAt === undefined || at > st.lastStepAt) st.lastStepAt = at;
    }
    const status = String(o.status ?? '');
    const source = String(o.source ?? '');
    const tools: string[] = [];
    const gemini = path.join(ctx.home, '.gemini');
    const running = st.recent[0];
    if (running && running.endedAt === undefined && status !== 'RUNNING') running.endedAt = at;

    for (const tc of Array.isArray(o.tool_calls) ? o.tool_calls : []) {
      const name = String(tc?.name ?? '');
      if (!name) continue;
      tools.push(name);
      const args = (tc.args && typeof tc.args === 'object' ? tc.args : {}) as Record<string, unknown>;
      const action = decodeArg(args.toolAction);
      const cmd = decodeArg(args.CommandLine);
      st.activity = {
        kind: name === 'run_command' ? 'command' : name === 'invoke_subagent' ? 'subagent' : 'tool',
        label: typeof action === 'string' && action ? truncate(action, 70) : humanize(name),
        detail: typeof cmd === 'string' ? truncate(cmd, 80) : undefined,
        startedAt: at,
      };
      if (!ASK_TOOLS.has(name)) {
        st.recent.unshift(st.activity);
        if (st.recent.length > 6) st.recent.length = 6;
        st.timer.step();
      }
      for (const [key, weight] of Object.entries(PATH_ARGS)) {
        const v = decodeArg(args[key]);
        if (typeof v !== 'string' || !path.isAbsolute(v) || isWithin(v, gemini)) continue;
        const dir = key === 'Cwd' || key === 'DirectoryPath' || key === 'SearchDirectory' ? v : path.dirname(v);
        st.votes.set(dir, (st.votes.get(dir) ?? 0) + weight);
      }
    }

    // The model's steps carry their tokens (the Antigravity CLI and newer versions).
    if (typeof o.model === 'string' && o.model.trim()) st.stepModel = truncate(o.model.trim(), 80);
    const usage: TokenUsage = { input: count(o.input_tokens), output: count(o.output_tokens), cacheRead: count(o.cache_read_tokens), cacheWrite: 0 };
    if (usage.input + usage.output + usage.cacheRead > 0) {
      st.tokens ??= emptyTokens();
      addTokens(st.tokens, usage);
      st.context = usage.input + usage.cacheRead;
      const cost = ctx.pricing.cost(st.stepModel ?? st.model, { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite5m: 0, cacheWrite1h: 0 });
      if (cost === undefined) st.pricedAll = false;
      else st.costUsd += cost;
      const day = (st.daily[dayKey(at || ctx.now())] ??= { tokens: 0, costUsd: 0 });
      day.tokens += totalTokens(usage);
      day.costUsd += cost ?? 0;
    }

    if (type === 'USER_INPUT' && typeof o.content === 'string') this.onUserInput(st, o.content, source, gemini);
    if (type === 'USER_INPUT' && source === 'USER_EXPLICIT') {
      st.turnSteps = 0;
      st.turnStartedAt = at;
    }
    st.turnSteps += tools.length;
    if (type === 'ERROR_MESSAGE') st.error = firstLine(errorMessage(o.content) ?? errorMessage(o.error) ?? 'Error', 120);
    else if (source === 'MODEL') st.error = undefined;

    st.pendingAsk = undefined;
    if (type === 'PLANNER_RESPONSE') {
      const ask = tools.find((t) => ASK_TOOLS.has(t));
      if (ask) st.pendingAsk = ask === 'ask_permission' ? 'Needs your permission' : 'Waiting for your answer';
      if (tools.length === 0) st.activity = undefined;
    } else if (type === 'ASK_QUESTION' && status !== 'DONE') {
      st.pendingAsk = 'Waiting for your answer';
    }
    st.lastStep = { type, status, source, at, tools };
  }

  /**
   * A user turn looks like:
   *   <USER_REQUEST>the prompt</USER_REQUEST>
   *   <ADDITIONAL_METADATA>… Active Document: /abs/path/file.ts (LANGUAGE_TS) …</ADDITIONAL_METADATA>
   *   <USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from X to Gemini 3.1 Pro (High). …</USER_SETTINGS_CHANGE>
   */
  private onUserInput(st: AgState, content: string, source: string, gemini: string): void {
    const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content)?.[1] ?? content.replace(/<[A-Z_]+>[\s\S]*?<\/[A-Z_]+>/g, '');
    if (source === 'USER_EXPLICIT' && !st.firstInput && request.trim()) st.firstInput = firstLine(request, 100);
    const model = /`Model Selection` from .*? to (.+?)\.(?:\s|$)/.exec(content)?.[1];
    if (model) st.model = model.trim();
    const doc = /Active Document: (\/[^\n]+?)(?: \([A-Z_]+\))?\s*$/m.exec(content)?.[1];
    if (doc && path.isAbsolute(doc) && !isWithin(doc, gemini)) {
      const dir = path.dirname(doc);
      st.votes.set(dir, (st.votes.get(dir) ?? 0) + 1);
    }
  }

  private async readTask(st: AgState): Promise<void> {
    const file = path.join(st.dir, 'task.md');
    const s = await statSafe(file);
    if (!s) {
      st.task = undefined;
      return;
    }
    if (st.task?.mtimeMs === s.mtimeMs) return;
    const md = await readTextSafe(file, 1 << 20);
    const parsed = md ? parseChecklist(md) : undefined;
    const meta = await readJsonSafe<Record<string, unknown>>(path.join(st.dir, 'task.md.metadata.json'));
    st.task = {
      mtimeMs: s.mtimeMs,
      title: (parsed?.title !== undefined ? withoutTrackerSuffix(parsed.title) : undefined) || undefined,
      tasks: parsed?.tasks ?? [],
      summary: typeof meta?.summary === 'string' ? meta.summary : undefined,
    };
    st.timer.observe(st.task.tasks, s.mtimeMs);
    if (s.mtimeMs > st.updatedAt) st.updatedAt = s.mtimeMs;
    st.startedAt ??= s.mtimeMs;
  }

  /**
   * The project is inferred from the paths the agent touched: the git repository most of
   * them live in, or else the common ancestor of the frequently used folders.
   */
  private projectOf(st: AgState, home: string): string | undefined {
    if (st.projectVotesAt === st.steps) return st.project;
    st.projectVotesAt = st.steps;
    st.project = inferProject(st.votes, home);
    return st.project;
  }

  /** Its status: from its last steps, made exact by the CLI's run status where that is as new. */
  private statusOf(st: AgState, ctx: AdapterContext): { status: AgentSession['status']; detail?: string } {
    const now = ctx.now();
    const prog = progressOf(st.task?.tasks ?? []);
    const allDone = prog.total > 0 && prog.done === prog.total;
    const last = st.lastStep;
    const age = now - st.updatedAt;

    let status: AgentSession['status'] = allDone ? 'done' : 'idle';
    let detail: string | undefined;
    if (last) {
      if (st.pendingAsk) {
        status = 'waiting';
        detail = st.pendingAsk;
      } else if (last.status === 'RUNNING') {
        status = age < ctx.staleAfterMs ? 'working' : 'stale';
      } else if (last.type === 'ERROR_MESSAGE' || last.status === 'ERROR') {
        status = 'error';
        detail = st.error;
      } else if (last.type === 'PLANNER_RESPONSE' && last.tools.length === 0) {
        status = allDone ? 'done' : 'idle';
      } else if (age < PAUSED_AFTER_MS) {
        status = 'working';
      } else {
        if (!allDone) detail = 'Paused';
      }
    }
    // The CLI writes each conversation's run status as it changes. Where it was written after the
    // last step, it knows better than the time since that step: idle the moment the run ends,
    // working while a long step runs.
    const sum = this.summaryOf(st);
    if (sum?.status && sum.at !== undefined && sum.at >= st.updatedAt - 2_000 && status !== 'waiting' && status !== 'error') {
      if (RUNNING_STATES.has(sum.status) || sum.notFullyIdle) {
        const quiet = now - Math.max(st.updatedAt, sum.at);
        status = quiet < ctx.staleAfterMs ? 'working' : 'stale';
        detail = undefined;
      } else if (sum.status === 'IDLE') {
        status = allDone ? 'done' : 'idle';
        detail = sum.killed ? 'Stopped' : undefined;
      }
    }
    if (status === 'stale') detail = `No activity for ${Math.round(age / 60_000)}m`;
    return { status, detail };
  }

  private toSession(st: AgState, ctx: AdapterContext, children: readonly AgState[] = [], byId: ReadonlyMap<string, AgState> = new Map()): AgentSession | undefined {
    if (!st.startedAt) return undefined;
    const now = ctx.now();
    const tasks = st.task?.tasks ?? [];
    const { status, detail } = this.statusOf(st, ctx);
    const sum = this.summaryOf(st);

    const current = tasks.find((t) => t.status === 'in_progress');
    let activity = status === 'working' ? st.activity : undefined;
    if (status === 'working' && !activity) activity = { kind: 'thinking', label: 'Planning', startedAt: st.updatedAt };

    // Its subagents' conversations count toward it.
    let tokens = st.tokens ? { ...st.tokens } : undefined;
    let costUsd = st.costUsd;
    let priced = st.pricedAll;
    for (const c of children) {
      if (!c.tokens) continue;
      tokens ??= emptyTokens();
      addTokens(tokens, c.tokens);
      costUsd += c.costUsd;
      priced &&= c.pricedAll;
    }
    const runs: SubagentRun[] = [];
    const listed = new Set<string>();
    for (const sub of st.subagentDir?.list ?? []) {
      const c = byId.get(sub.id);
      listed.add(sub.id);
      if (c) runs.push(this.runOf(c, ctx, sub.role, sub.type));
    }
    for (const c of children) if (!listed.has(c.id)) runs.push(this.runOf(c, ctx));
    runs.sort((a, b) => a.startedAt - b.startedAt);

    const model = st.stepModel ?? st.model;
    const project = sum?.workspace ? (findGitRoot(sum.workspace) ?? sum.workspace) : this.projectOf(st, ctx.home);
    const title = sum?.title || st.task?.title || st.firstInput || current?.title || 'Antigravity conversation';
    return {
      key: `antigravity:${st.id}`,
      agent: 'antigravity',
      agentLabel: this.label,
      id: st.id,
      title,
      titleFromPrompt: !sum?.title && !st.task?.title && !!st.firstInput ? true : undefined,
      projectPath: project,
      model,
      turn: st.turnStartedAt !== undefined ? { steps: st.turnSteps, startedAt: st.turnStartedAt } : undefined,
      current: status === 'working' || status === 'waiting' ? st.timer.current(tasks) : undefined,
      recent: st.recent.slice(0, 5),
      status,
      statusDetail: detail,
      startedAt: st.startedAt,
      updatedAt: Math.max(st.updatedAt, ...children.map((c) => c.updatedAt)),
      tasks,
      activity,
      tokens,
      costUsd: tokens && (priced || costUsd > 0) ? costUsd : undefined,
      context: st.context !== undefined ? { used: st.context, window: /gemini/i.test(model ?? '') ? 1_048_576 : undefined } : undefined,
      daily: Object.keys(st.daily).length ? st.daily : undefined,
      subagents: runs.length ? { runs: runs.slice(-RUNS_SHOWN), more: Math.max(0, runs.length - RUNS_SHOWN) } : undefined,
      sources: [path.join(st.dir, 'task.md'), st.tail.path],
    };
  }

  /** A subagent's conversation as its parent's card lists it. */
  private runOf(c: AgState, ctx: AdapterContext, role?: string, type?: string): SubagentRun {
    const { status } = this.statusOf(c, ctx);
    const running = status === 'working' || status === 'waiting';
    return {
      label: role || this.summaryOf(c)?.title || c.firstInput || type || 'Subagent',
      type,
      status: running ? 'running' : status === 'error' ? 'failed' : 'done',
      startedAt: c.startedAt ?? c.updatedAt,
      endedAt: running ? undefined : c.updatedAt,
      tokens: c.tokens ? totalTokens(c.tokens) : undefined,
    };
  }

}

/** "Fix the cart — Task Tracker" → "Fix the cart", read without a regex that long titles could slow down. */
function withoutTrackerSuffix(title: string): string {
  const s = title.trim();
  if (!s.toLowerCase().endsWith('task tracker')) return s;
  const rest = s.slice(0, -'task tracker'.length).trimEnd();
  return /[—–-]$/.test(rest) ? rest.slice(0, -1).trim() : s;
}

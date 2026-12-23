/**
 * Aider adapter.
 *
 * Aider keeps no list of its sessions. It appends each one to `.aider.chat.history.md` in the
 * project's git root (or the folder it runs in, outside a repository), so Kvali looks there in
 * the open workspace folders, in the repositories directly inside them, and in the home folder.
 * `AIDER_CHAT_HISTORY_FILE` names another file.
 *
 * The file is markdown, written as the conversation goes:
 *
 *     # aider chat started at 2026-12-23 14:05:11
 *     > Main model: anthropic/claude-sonnet-5-5 with diff edit format
 *     #### the person's request
 *     The reply, once it is complete.
 *     > Tokens: 4.2k sent, 512 received. Cost: $0.02 message, $0.05 session.
 *     > Applied edit to src/app.py
 *     > Commit 1a2b3c4 feat: add a wishlist
 *
 * Lines Aider writes itself end in two spaces, which tells them from a reply's own headings and
 * quotes. There are no times but the start's, so the rest are taken from when Kvali sees the file
 * grow. A question ("Run shell command?") is written once it is answered; while it is open, the
 * last line is the command or the file it asks about, which the reply named just before.
 *
 * The file lies in the project, so a repository can bring one along. It is read only where it is
 * itself in the folder (never through a link), and one that came with a clone, whose sessions
 * ended long before the file's date, shows nothing.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { isolated, staleness, type Adapter, type AdapterContext } from '../adapter.ts';
import type { Activity, AgentSession, DailyUsage, TokenUsage } from '../model.ts';
import { emptyTokens, totalTokens } from '../model.ts';
import { findGitRoot, listDir, readTailSafe, statSafe } from '../util/fs.ts';
import { JsonlTail } from '../util/jsonl.ts';
import { firstLine, summarizeCommand, truncate } from '../util/text.ts';
import { addWork, dayKey } from '../util/time.ts';

const HISTORY = '.aider.chat.history.md';
/** What the person typed, each entry after its time: `# 2026-12-23 14:05:11.123456`. */
const INPUTS = '.aider.input.history';
const DAY_MS = 24 * 3_600_000;
/** What is read of a long history at first: its latest sessions. */
const HEAD_BYTES = 4 << 20;
/** Repositories looked at inside a workspace folder. */
const MAX_REPOS = 200;
/** After a reply Aider edits, commits and lints: quiet for this long, the turn is over. */
const SETTLE_MS = 4_000;
/** A command or a file it asks about stays the last line for this long. */
const ASK_MS = 2_000;
/** A command with no output ends without a word: where the system cannot tell, it counts as over after this. */
const COMMAND_MS = 2 * 60_000;

/** One run of Aider (`# aider chat started at …`). */
export interface AiderRun {
  startedAt: number;
  /** When its lines were last seen to grow; its start, for what was there before Kvali looked. */
  lastAt: number;
  version?: string;
  model?: string;
  prompt?: string;
  /** The person's message being read: its lines follow each other. */
  inPrompt: boolean;
  turns: number;
  turn?: { steps: number; startedAt: number };
  /** `reply`: the model answers. `after`: it answered, and Aider applies it. `command`: a command runs. */
  phase: 'idle' | 'reply' | 'after' | 'command';
  stopped: boolean;
  error?: string;
  retry?: { message: string; at: number };
  /** Commands and files the last reply named: what a question can be about. */
  named: Map<string, 'command' | 'file'>;
  fence?: 'shell' | 'other';
  /** The question that is open, by what it asks about. */
  asks?: { what: 'command' | 'file'; about: string };
  activity?: Activity;
  recent: Activity[];
  tokens: TokenUsage;
  costUsd: number;
  priced: boolean;
  daily: Record<string, DailyUsage>;
}

function newRun(startedAt: number): AiderRun {
  return { startedAt, lastAt: startedAt, inPrompt: false, turns: 0, phase: 'idle', stopped: false, named: new Map(), recent: [], tokens: emptyTokens(), costUsd: 0, priced: false, daily: {} };
}

const START = /^# aider chat started at (\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\s*$/;
const FENCE = /^\s*(?:```|~~~)/;
const SHELL_FENCE = /^\s*(?:```|~~~)(?:bash|sh|shell|zsh|fish|ksh|csh|tcsh|cmd|batch|powershell|ps1|console|terminal)\s*$/i;
/** Slash commands whose words go to the model, and those that run something. */
const ASK_COMMANDS = /^\/(?:ask|code|architect|context|help)\s+(\S.*)$/s;
const RUN_COMMANDS = /^(?:\/(?:run|test|git)\s+|!)(\S.*)$/s;

const amount = (n: string | undefined, unit: string | undefined): number => (n ? Math.round(Number(n) * (unit === 'M' ? 1e6 : unit === 'k' ? 1e3 : 1)) : 0);
const count = (line: string, what: string): number => {
  const m = new RegExp(`([\\d.]+)([kM])? ${what}`).exec(line);
  return amount(m?.[1], m?.[2]);
};

function begin(run: AiderRun, at: number, act: Activity): void {
  if (run.recent[0]) run.recent[0].endedAt ??= at;
  run.recent.unshift(act);
  if (run.recent.length > 6) run.recent.length = 6;
  if (run.turn) run.turn.steps += 1;
}

/** Folds one line into its run. `at`: when it was seen. */
export function applyAiderLine(run: AiderRun, raw: string, at: number, price: (model: string | undefined, u: TokenUsage) => number | undefined): void {
  const line = raw.replace(/\r$/, '');
  const own = line.endsWith('  ');
  // A blank line may belong to the next run's heading.
  if (line.trim()) run.lastAt = Math.max(run.lastAt, at);

  if (own && line.startsWith('####')) {
    const text = line.slice(4).trim();
    if (run.inPrompt) return; // the message's next line
    run.inPrompt = true;
    run.fence = undefined;
    const asked = ASK_COMMANDS.exec(text)?.[1] ?? (text.startsWith('/') || text.startsWith('!') || text === '<blank>' ? undefined : text);
    const command = RUN_COMMANDS.exec(text)?.[1];
    run.asks = undefined;
    run.stopped = false;
    if (asked === undefined && command === undefined) {
      run.phase = 'idle'; // /add, /tokens, /model, …: done at once
      run.activity = undefined;
      return;
    }
    run.error = undefined;
    run.retry = undefined;
    run.turns += 1;
    run.turn = { steps: 0, startedAt: at };
    if (asked !== undefined) {
      run.prompt ??= firstLine(asked, 100);
      run.phase = 'reply';
      run.named.clear();
      run.activity = { kind: 'thinking', label: 'Thinking', startedAt: at };
    } else {
      run.phase = 'command';
      run.activity = { kind: 'command', label: 'Shell', detail: summarizeCommand(command), startedAt: at };
      begin(run, at, run.activity);
    }
    return;
  }
  run.inPrompt = false;

  const cost = /^(?:> )?(?:Tokens: .*?)?Cost: \$([\d.]+) message, \$([\d.]+) session\.\s*$/.exec(line);
  if (own && (cost || line.startsWith('> Tokens: '))) {
    if (cost) {
      // Aider prices what it knows; the session's total is its own.
      const b = (run.daily[dayKey(at)] ??= { tokens: 0, costUsd: 0 });
      b.costUsd += Number(cost[1]) || 0;
      run.costUsd = Number(cost[2]) || run.costUsd;
      run.priced = true;
    }
    if (line.startsWith('> Tokens: ')) {
      const cacheRead = count(line, 'cache hit');
      const cacheWrite = count(line, 'cache write');
      const usage: TokenUsage = { input: Math.max(0, count(line, 'sent') - cacheRead - cacheWrite), output: count(line, 'received'), cacheRead, cacheWrite };
      run.tokens.input += usage.input;
      run.tokens.output += usage.output;
      run.tokens.cacheRead += cacheRead;
      run.tokens.cacheWrite += cacheWrite;
      addWork(run.daily, run.turn?.startedAt, at);
      const b = (run.daily[dayKey(at)] ??= { tokens: 0, costUsd: 0 });
      b.tokens += totalTokens(usage);
      if (!cost) {
        const est = price(run.model, usage);
        if (est !== undefined) {
          b.costUsd += est;
          run.costUsd += est;
          run.priced = true;
        }
      }
      run.fence = undefined;
      run.phase = 'after';
      run.error = undefined;
      run.retry = undefined;
      run.activity = undefined;
    }
    return;
  }

  if (own && line.startsWith('> ') && (!run.fence || line.startsWith('> ^C'))) {
    said(run, line.slice(2).trim(), at);
    return;
  }

  // The reply, written once it is complete: the commands and files it names are what Aider may ask about.
  if (run.phase !== 'reply' && run.phase !== 'after') return;
  if (FENCE.test(line)) {
    run.fence = run.fence ? undefined : SHELL_FENCE.test(line) ? 'shell' : 'other';
    return;
  }
  const text = line.trim();
  if (!text || run.named.size > 2_000) return;
  if (run.fence === 'shell') run.named.set(text, 'command');
  else if (!run.fence) for (const w of text.split(/[\s"'`*(),;]+/)) if (/[./\\]/.test(w) && w.length > 2 && w.length < 300) run.named.set(w.replace(/[.:]+$/, ''), 'file');
}

/** A line of Aider's own. */
function said(run: AiderRun, text: string, at: number): void {
  if (!text) return;
  run.asks = undefined;
  let m = /^Aider v(\S+)$/.exec(text);
  if (m) {
    run.version = m[1];
    return;
  }
  m = /^(?:Main model|Model): (\S+) with /.exec(text);
  if (m) {
    run.model = m[1];
    return;
  }
  if (/^\^C\b/.test(text)) {
    run.stopped = true;
    run.phase = 'idle';
    run.fence = undefined;
    run.activity = undefined;
    return;
  }
  m = /^Retrying in [\d.]+ seconds/.exec(text);
  if (m) {
    run.retry = { message: run.error ?? 'The model request failed', at };
    run.error = undefined;
    run.phase = 'reply';
    return;
  }
  if (run.phase === 'idle') return;
  // An answered question: a yes to some sends the model another message.
  m = /^([^?]*\?) \(Y\)es\/\(N\)o.* \[\w+\]: (\w)/.exec(text);
  if (m) {
    const yes = m[2] === 'y' || m[2] === 'a';
    if (run.phase === 'command') {
      run.phase = 'after';
      run.activity = undefined;
    }
    if (yes && /^(?:Attempt to fix|Add file to the chat|Edit the files|Try to proceed)/.test(m[1]!)) {
      run.phase = 'reply';
      run.activity = { kind: 'thinking', label: 'Thinking', startedAt: at };
    }
    return;
  }
  m = /^Running (.+)$/.exec(text);
  if (m) {
    run.phase = 'command';
    run.activity = { kind: 'command', label: 'Shell', detail: summarizeCommand(m[1]), startedAt: at };
    begin(run, at, run.activity);
    return;
  }
  m = /^Applied edit to (.+)$/.exec(text);
  if (m) {
    begin(run, at, { kind: 'tool', label: 'Edit', detail: truncate(m[1]!, 80), startedAt: at, endedAt: at });
    return;
  }
  m = /^Commit ([0-9a-f]{6,40}) (.+)$/.exec(text);
  if (m) {
    begin(run, at, { kind: 'tool', label: 'Commit', detail: truncate(m[2]!, 80), startedAt: at, endedAt: at });
    return;
  }
  if (/^(?:The LLM did not conform to the edit format|Exception while updating files)/.test(text)) {
    // It hands the problem back to the model.
    run.phase = 'reply';
    run.activity = { kind: 'thinking', label: 'Thinking', startedAt: at };
    return;
  }
  if (/^Only \d+ reflections allowed/.test(text)) {
    run.phase = 'after';
    return;
  }
  if (run.phase === 'reply' && /^(?:litellm\.)?[\w.]*(?:Error|Exception)\b/.test(text)) {
    run.error = firstLine(text.replace(/^litellm\./, ''), 140);
    return;
  }
  const what = run.phase === 'after' ? run.named.get(text) : undefined;
  if (what) {
    run.asks = { what, about: text };
    return;
  }
  if (run.phase === 'command') {
    run.phase = 'after';
    run.activity = undefined;
  }
}

/** `2026-12-23 14:05:11`, as Aider writes local times. */
function localTime(parts: string[]): number {
  const [y, mo, d, hh, mm, ss] = parts.map(Number) as [number, number, number, number, number, number];
  return new Date(y, mo - 1, d, hh, mm, ss).getTime();
}

/** When the person last typed something to Aider in this folder. */
async function lastInput(dir: string): Promise<number | undefined> {
  const last = [...((await readTailSafe(path.join(dir, INPUTS))) ?? '').matchAll(/^# (\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)/gm)].at(-1);
  return last && localTime(last.slice(1));
}

interface History {
  file: string;
  dir: string;
  tail: JsonlTail;
  runs: AiderRun[];
  first: boolean;
}

export class AiderAdapter implements Adapter {
  readonly id = 'aider';
  readonly label = 'Aider';

  private readonly files = new Map<string, History>();
  private lastDiscovery = -Infinity;

  private async places(ctx: AdapterContext): Promise<string[]> {
    const named = ctx.env.AIDER_CHAT_HISTORY_FILE;
    if (named && path.isAbsolute(named)) return [named];
    const name = named || HISTORY;
    const dirs = new Set<string>([ctx.home]);
    for (const root of ctx.workspaceRoots) {
      dirs.add(findGitRoot(root) ?? root);
      dirs.add(root);
      let n = 0;
      for (const e of await listDir(root)) {
        if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules' || (n += 1) > MAX_REPOS) continue;
        dirs.add(path.join(root, e.name));
      }
    }
    return [...dirs].map((d) => path.join(d, name));
  }

  searchPaths(ctx: AdapterContext): string[] {
    const name = ctx.env.AIDER_CHAT_HISTORY_FILE || HISTORY;
    if (path.isAbsolute(name)) return [name];
    return [...new Set([...ctx.workspaceRoots.map((r) => findGitRoot(r) ?? r), ctx.home])].map((d) => path.join(d, name));
  }

  async poll(ctx: AdapterContext): Promise<AgentSession[]> {
    const now = ctx.now();
    if (now - this.lastDiscovery >= 5_000) {
      this.lastDiscovery = now;
      const keep = new Set<string>();
      for (const file of await this.places(ctx)) {
        const st = await (ctx.env.AIDER_CHAT_HISTORY_FILE ? statSafe(file) : fsp.lstat(file).catch(() => undefined));
        if (!st?.isFile() || now - st.mtimeMs > ctx.activeWindowMs) continue;
        keep.add(file);
        if (!this.files.has(file)) this.files.set(file, { file, dir: path.dirname(file), tail: new JsonlTail(file, { lines: true, from: st.size - HEAD_BYTES }), runs: [], first: true });
      }
      for (const f of [...this.files.keys()]) if (!keep.has(f)) this.files.delete(f);
    }
    const out: AgentSession[] = [];
    for (const h of this.files.values()) {
      const list = await isolated(ctx, `[aider] ${h.file}`, () => this.read(h, ctx));
      if (list) out.push(...list);
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, ctx.maxSessionsPerAgent);
  }

  private async read(h: History, ctx: AdapterContext): Promise<AgentSession[]> {
    const now = ctx.now();
    const res = await h.tail.read(
      (line) => {
        const text = String(line);
        const m = START.exec(text);
        if (m) {
          h.runs.push(newRun(localTime(m.slice(1))));
          return;
        }
        const run = h.runs[h.runs.length - 1];
        // What was written before Kvali looked has no time but its run's start.
        if (run) applyAiderLine(run, text, h.first ? run.startedAt : now, (model, u) => ctx.pricing.cost(model, { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite5m: u.cacheWrite, cacheWrite1h: 0 }));
      },
      () => {
        h.runs = [];
        h.first = true;
      },
    );
    const last = h.runs[h.runs.length - 1];
    if (res.changed && h.first && last) {
      const wrote = Math.min(now, h.tail.modifiedAt);
      // A cloned file's date is the clone's: a run that began long before it is open only when
      // the person wrote something in it since.
      const open = wrote - last.startedAt < DAY_MS || wrote - ((await lastInput(h.dir)) ?? 0) < DAY_MS;
      if (open) last.lastAt = Math.max(last.startedAt, wrote);
      if (last.activity) last.activity.startedAt = last.lastAt;
      if (last.retry) last.retry.at = last.lastAt;
    }
    if (res.changed) h.first = false;
    if (last?.phase === 'command' && now - last.lastAt >= SETTLE_MS) {
      const running = await ctx.running.has(last.activity?.detail, last.activity?.startedAt ?? last.lastAt, now);
      if (running === false || (running === undefined && now - last.lastAt >= COMMAND_MS)) {
        last.phase = 'after';
        last.activity = undefined;
      }
    }
    const since = now - ctx.activeWindowMs;
    const live = h.runs.filter((r) => r.lastAt >= since);
    // The last run stays, whatever its age: what comes next is written under it.
    h.runs = h.runs.filter((r) => r === last || r.lastAt >= since);
    return live.map((r) => this.session(h, r, r === last, ctx)).filter((s): s is AgentSession => !!s);
  }

  private session(h: History, run: AiderRun, latest: boolean, ctx: AdapterContext): AgentSession | undefined {
    if (!run.turns) return undefined; // started, and nothing asked yet
    const now = ctx.now();
    const quiet = now - run.lastAt;
    let status: AgentSession['status'] = 'idle';
    let detail: string | undefined;
    let activity: Activity | undefined;
    if (run.stopped) detail = 'Stopped';
    else if (latest && run.error && quiet >= SETTLE_MS) {
      status = 'error';
      detail = run.error;
    } else if (latest && run.phase === 'after' && run.asks && quiet >= ASK_MS) {
      status = 'waiting';
      detail = run.asks.what === 'command' ? 'Needs approval: run a command' : 'Asks about a file';
      activity = run.asks.what === 'command' ? { kind: 'command', label: 'Shell', detail: summarizeCommand(run.asks.about), startedAt: run.lastAt } : { kind: 'tool', label: 'Question', detail: truncate(run.asks.about, 80), startedAt: run.lastAt };
    } else if (latest && (run.phase === 'reply' || run.phase === 'command' || (run.phase === 'after' && quiet < SETTLE_MS))) {
      status = 'working';
      activity = run.activity ?? { kind: run.phase === 'after' ? 'other' : 'thinking', label: run.phase === 'after' ? 'Applying the reply' : 'Thinking', startedAt: run.lastAt };
      const stale = staleness(run.lastAt, ctx);
      if (stale) {
        status = 'stale';
        detail = stale;
        activity = undefined;
      }
    }
    return {
      key: `aider:${h.dir}#${Math.round(run.startedAt / 1_000)}`,
      agent: 'aider',
      agentLabel: this.label,
      id: `${path.basename(h.dir)}-${Math.round(run.startedAt / 1_000)}`,
      title: run.prompt ?? 'Untitled session',
      titleFromPrompt: run.prompt ? true : undefined,
      projectPath: findGitRoot(h.dir) ?? h.dir,
      cwd: h.dir,
      model: run.model,
      agentVersion: run.version,
      host: 'terminal',
      status,
      statusDetail: detail,
      startedAt: run.startedAt,
      updatedAt: run.lastAt,
      tasks: [],
      activity,
      trouble: status === 'working' && run.retry ? run.retry : undefined,
      turn: run.turn,
      turns: run.turns,
      recent: run.recent.slice(0, 5),
      tokens: totalTokens(run.tokens) ? { ...run.tokens } : undefined,
      costUsd: run.priced ? run.costUsd : undefined,
      daily: run.daily,
      sources: [h.file],
    };
  }
}

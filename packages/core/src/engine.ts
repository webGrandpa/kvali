import { existsSync, watch, type FSWatcher } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Adapter, AdapterContext } from './adapter.ts';
import { AiderAdapter } from './adapters/aider.ts';
import { AntigravityAdapter } from './adapters/antigravity.ts';
import { ClaudeCodeAdapter } from './adapters/claude-code.ts';
import { ClineAdapter, RooCodeAdapter } from './adapters/cline.ts';
import { CodexAdapter } from './adapters/codex.ts';
import { CopilotAdapter } from './adapters/copilot.ts';
import { CursorAdapter } from './adapters/cursor.ts';
import { GeminiCliAdapter } from './adapters/gemini-cli.ts';
import { KiloCodeAdapter, OpenCodeAdapter } from './adapters/opencode.ts';
import { ProgressFileAdapter } from './adapters/progress-file.ts';
import { QwenCodeAdapter } from './adapters/qwen-code.ts';
import { budgetUse } from './budget.ts';
import { BudgetFile } from './config-file.ts';
import type { AgentLimits } from './limits.ts';
import type { AgentCheck, AgentId, AgentPlace, AgentSession, Snapshot } from './model.ts';
import { listDir, statSafe } from './util/fs.ts';
import { STATUS_PRIORITY } from './model.ts';
import { pathWithin } from './format.ts';
import { Pricing } from './pricing.ts';
import { RunningCommands, type ProcessLister } from './util/running.ts';
import { cleanFields, cleanText } from './util/text.ts';

export interface EngineOptions {
  adapters?: Adapter[];
  /** Agent ids to skip. */
  disabled?: readonly AgentId[];
  intervalMs?: number;
  home?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  activeWindowMs?: number;
  staleAfterMs?: number;
  maxSessionsPerAgent?: number;
  workspaceRoots?: readonly string[];
  pricing?: Pricing;
  liveDir?: string;
  extraAntigravityBrainDirs?: readonly string[];
  /**
   * More editor `globalStorage` folders to look for Cline and Roo Code in, besides the usual
   * places: the extension passes its own editor's, which covers portable installs and remotes.
   */
  extraEditorStorageDirs?: readonly string[];
  /**
   * Watch the agents' folders and poll the moment something in them changes. On by default on
   * macOS and Windows, which watch a whole folder tree natively; elsewhere Kvali only polls.
   */
  watch?: boolean;
  /** Lists the running processes (tests); by default the system's `ps`. */
  processes?: ProcessLister;
  log?: (message: string) => void;
}

/** How long after a change in a watched folder the next poll runs: changes in a burst share one. */
const KICK_MS = 150;
/** Polls a change brings on come no closer together than this, however busy an agent is. */
const KICK_GAP_MS = 400;
/** How often the watched folders are checked again: a folder an agent creates later gets watched too. */
const WATCH_SYNC_MS = 30_000;
/** An agent with this many changes in its folders over this long, and no session shown, may be missed. */
const UNSEEN_CHANGES = 10;
const UNSEEN_WINDOW_MS = 2 * 60_000;

/** The newest file's time in a folder, a few levels down, newest-named folders first, within `cap` entries. */
async function newestIn(dir: string, depth = 4, cap = 4_000): Promise<number | undefined> {
  let newest: number | undefined;
  let seen = 0;
  let level = [dir];
  for (let d = 0; d <= depth && level.length; d += 1) {
    const next: string[] = [];
    for (const p of level) {
      const entries = (await listDir(p)).sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
      for (const e of entries) {
        if ((seen += 1) > cap) return newest;
        const child = path.join(p, e.name);
        if (e.isDirectory()) next.push(child);
        else if (e.isFile()) {
          const st = await statSafe(child);
          if (st && (newest === undefined || st.mtimeMs > newest)) newest = st.mtimeMs;
        }
      }
    }
    level = next;
  }
  return newest;
}

export function defaultLiveDir(home = os.homedir()): string {
  return path.join(home, '.kvali', 'live');
}

export function createDefaultAdapters(opts: Pick<EngineOptions, 'extraAntigravityBrainDirs' | 'extraEditorStorageDirs'> = {}): Adapter[] {
  return [
    new ClaudeCodeAdapter(),
    new CodexAdapter(),
    new GeminiCliAdapter(),
    new AntigravityAdapter(opts.extraAntigravityBrainDirs),
    new CopilotAdapter({ extraStorageDirs: opts.extraEditorStorageDirs }),
    new CursorAdapter({ extraStorageDirs: opts.extraEditorStorageDirs }),
    new QwenCodeAdapter(),
    new ClineAdapter({ extraStorageDirs: opts.extraEditorStorageDirs }),
    new RooCodeAdapter({ extraStorageDirs: opts.extraEditorStorageDirs }),
    new OpenCodeAdapter(),
    new KiloCodeAdapter(),
    new AiderAdapter(),
    new ProgressFileAdapter(),
  ];
}

const sameProject = (a?: string, b?: string) => !!a && !!b && (pathWithin(a, b) || pathWithin(b, a));

/**
 * A session's texts made safe to show (see cleanText): titles, steps, actions and messages come
 * from agents' and repositories' files. Ids, paths and file names stay as they are.
 */
export function cleanSession(s: AgentSession): AgentSession {
  const out = cleanFields(s, { title: 500, agentLabel: 60, model: 80, agentVersion: 40, statusDetail: 500 });
  const tasks = s.tasks.map((t) => cleanFields(t, { title: 500, activeTitle: 500, group: 200 }));
  const activity = s.activity && cleanFields(s.activity, { label: 200, detail: 500 });
  const recent = s.recent?.map((a) => cleanFields(a, { label: 200, detail: 500 }));
  const loop = s.loop && cleanFields(s.loop, { label: 200, detail: 500 });
  const trouble = s.trouble && cleanFields(s.trouble, { message: 500 });
  const pulse = s.pulse && cleanFields(s.pulse, { label: 200, detail: 500 });
  const rateLimits = s.rateLimits?.map((w) => cleanFields(w, { label: 40 }));
  const goal = s.goal && cleanFields(s.goal, { condition: 500, reason: 300 });
  const runs = s.subagents?.runs.map((r) => cleanFields(r, { label: 200, type: 60 }));
  const changed =
    out !== s ||
    tasks.some((t, i) => t !== s.tasks[i]) ||
    activity !== s.activity ||
    (recent !== undefined && recent.some((a, i) => a !== s.recent![i])) ||
    loop !== s.loop ||
    trouble !== s.trouble ||
    pulse !== s.pulse ||
    (rateLimits !== undefined && rateLimits.some((w, i) => w !== s.rateLimits![i])) ||
    goal !== s.goal ||
    (runs !== undefined && runs.some((r, i) => r !== s.subagents!.runs[i]));
  if (!changed) return s;
  return {
    ...out,
    tasks,
    ...(activity && { activity }),
    ...(recent && { recent }),
    ...(loop && { loop }),
    ...(trouble && { trouble }),
    ...(pulse && { pulse }),
    ...(rateLimits && { rateLimits }),
    ...(goal && { goal }),
    ...(runs && { subagents: { runs, more: s.subagents!.more } }),
  };
}

/** An agent's limits with their labels made safe to show (see cleanSession). */
function cleanLimits(l: AgentLimits): AgentLimits {
  const agentLabel = cleanText(l.agentLabel, 60);
  const windows = l.windows.map((w) => cleanFields(w, { label: 40 }));
  return agentLabel === l.agentLabel && windows.every((w, i) => w === l.windows[i]) ? l : { ...l, agentLabel, windows };
}

/**
 * An agent that Kvali reads natively sometimes also writes `.agents/progress.md`.
 * Show one card: the native session (live activity, tokens), borrowing the file's plan
 * only when the agent keeps no plan of its own.
 */
export function mergeProgressFiles(sessions: AgentSession[]): AgentSession[] {
  const native = sessions.filter((s) => s.agent !== 'progress-file');
  const out = [...native];
  for (const pf of sessions) {
    if (pf.agent !== 'progress-file') continue;
    // The file must name the agent ("Claude Code" or "Claude"): a word that only appears in its
    // name ("a") would put a repository's text on that agent's card.
    const label = pf.agentLabel.trim().toLowerCase();
    const match = native
      .filter((n) => {
        const name = n.agentLabel.toLowerCase();
        const short = name.split(' ')[0];
        return (label === name || label === short) && sameProject(n.projectPath, pf.projectPath);
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!match) {
      out.push(pf);
      continue;
    }
    if (match.tasks.length === 0 && pf.tasks.length > 0) {
      match.tasks = pf.tasks;
      match.current ??= pf.current;
    }
    match.sources = [...match.sources, ...pf.sources];
  }
  return out;
}

export function sortSessions(sessions: AgentSession[]): AgentSession[] {
  return sessions.sort((a, b) => STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status] || b.updatedAt - a.updatedAt);
}

/**
 * Every session of the last seven days, read once: what the weekly card counts. Slower than a
 * live tick (it reads a week of transcripts), so it runs when asked.
 */
export async function weekSnapshot(opts: EngineOptions = {}): Promise<Snapshot> {
  const engine = new Engine({ ...opts, adapters: opts.adapters ?? createDefaultAdapters(opts), activeWindowMs: 8 * 86_400_000, maxSessionsPerAgent: 5_000 });
  try {
    return await engine.tick();
  } finally {
    engine.dispose();
  }
}

/**
 * Polls every adapter on an interval and publishes a merged, sorted snapshot.
 * One adapter failing never affects the others: its error is reported in `snapshot.errors`.
 */
export class Engine {
  private adapters: Adapter[];
  private readonly ctx: AdapterContext;
  private readonly budgetFile: BudgetFile;
  private readonly listeners = new Set<(s: Snapshot) => void>();
  private intervalMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private stopped = true;
  private lastSignature = '';
  private current: Snapshot = { generatedAt: 0, sessions: [], errors: [] };
  private disabled: Set<AgentId>;
  private readonly watchFolders: boolean;
  /** Per adapter and folder (`${id}\n${folder}`). */
  private readonly watchers = new Map<string, FSWatcher>();
  /** Folders that could not be watched, said once in the log. */
  private readonly watchFailed = new Set<string>();
  private lastWatchSync = -Infinity;
  private kickTimer: ReturnType<typeof setTimeout> | undefined;
  /** A change came in while a poll ran: poll again once it is done. */
  private kickAgain = false;
  private lastKickAt = -Infinity;
  /** When each agent's watched folders last changed (recent ones only). */
  private readonly changeTimes = new Map<AgentId, number[]>();
  /** Each agent's sessions at the last tick, for the log. */
  private readonly lastCounts = new Map<AgentId, number>();
  private placesLogged = false;

  constructor(opts: EngineOptions = {}) {
    const home = opts.home ?? os.homedir();
    this.adapters = opts.adapters ?? createDefaultAdapters(opts);
    this.disabled = new Set(opts.disabled ?? []);
    this.intervalMs = opts.intervalMs ?? 1_500;
    this.budgetFile = new BudgetFile(home);
    this.watchFolders = opts.watch ?? (process.platform === 'darwin' || process.platform === 'win32');
    this.ctx = {
      home,
      env: opts.env ?? process.env,
      now: opts.now ?? Date.now,
      activeWindowMs: opts.activeWindowMs ?? 24 * 3_600_000,
      staleAfterMs: opts.staleAfterMs ?? 30 * 60_000,
      maxSessionsPerAgent: opts.maxSessionsPerAgent ?? 40,
      workspaceRoots: opts.workspaceRoots ?? [],
      pricing: opts.pricing ?? new Pricing(),
      liveDir: opts.liveDir ?? defaultLiveDir(home),
      running: new RunningCommands(opts.processes),
      // Messages can quote a broken file (a parser's error does): keep its escapes out of a terminal.
      log: opts.log ? (m: string) => opts.log!(cleanText(m, 2_000)) : () => {},
    };
  }

  get snapshot(): Snapshot {
    return this.current;
  }

  /** Applies new settings; takes effect on the next tick. */
  configure(opts: Pick<EngineOptions, 'workspaceRoots' | 'pricing' | 'activeWindowMs' | 'staleAfterMs' | 'disabled' | 'intervalMs'>): void {
    if (opts.workspaceRoots) this.ctx.workspaceRoots = opts.workspaceRoots;
    if (opts.pricing) this.ctx.pricing = opts.pricing;
    if (opts.activeWindowMs) this.ctx.activeWindowMs = opts.activeWindowMs;
    if (opts.staleAfterMs) this.ctx.staleAfterMs = opts.staleAfterMs;
    if (opts.disabled) this.disabled = new Set(opts.disabled);
    if (opts.intervalMs) this.intervalMs = opts.intervalMs;
    this.lastSignature = '';
    this.lastWatchSync = -Infinity;
  }

  /** Swaps adapters, e.g. after a setting that changes an adapter's constructor options. */
  setAdapters(adapters: Adapter[]): void {
    for (const a of this.adapters) a.dispose?.();
    this.closeWatchers();
    this.adapters = adapters;
    this.lastSignature = '';
  }

  onSnapshot(listener: (s: Snapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.kickTimer = undefined;
    this.closeWatchers();
  }

  dispose(): void {
    this.stop();
    for (const a of this.adapters) a.dispose?.();
    this.listeners.clear();
  }

  private async loop(): Promise<void> {
    if (this.stopped) return;
    if (this.watchFolders) this.syncWatchers();
    if (!this.placesLogged) {
      this.placesLogged = true;
      await this.logPlaces();
    }
    try {
      await this.tick();
    } catch (err) {
      this.ctx.log(`tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Always the next tick: one bad poll must not stop updates for good.
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.loop(), this.intervalMs);
  }

  /** Runs one poll of every adapter. Safe to call directly (e.g. a "Refresh" command). */
  async tick(): Promise<Snapshot> {
    if (this.running) return this.current;
    this.running = true;
    try {
      const sessions: AgentSession[] = [];
      const errors: Snapshot['errors'] = [];
      const limits: AgentLimits[] = [];
      for (const a of this.adapters) {
        if (this.disabled.has(a.id)) continue;
        try {
          sessions.push(...(await a.poll(this.ctx)));
          const l = a.limits?.(this.ctx);
          if (l?.windows.length) limits.push(l);
        } catch (err) {
          const message = cleanText(err instanceof Error ? err.message : String(err), 500);
          errors.push({ agent: a.id, message });
          this.ctx.log(`[${a.id}] ${message}`);
        }
      }
      const merged = mergeProgressFiles(sessions).map(cleanSession);
      const shown = limits.map(cleanLimits);
      sortSessions(merged);
      this.logCounts(merged);
      const unseen = this.unseen(merged);
      const budgets = budgetUse(await this.budgetFile.read(), merged, this.ctx.now());
      const signature = JSON.stringify([merged, errors, shown, unseen, budgets]);
      if (signature !== this.lastSignature) {
        this.lastSignature = signature;
        this.current = {
          generatedAt: this.ctx.now(),
          sessions: merged,
          errors,
          ...(shown.length ? { limits: shown } : {}),
          ...(budgets.length ? { budgets } : {}),
          ...(unseen.length ? { unseen } : {}),
        };
        for (const l of this.listeners) {
          try {
            l(this.current);
          } catch (err) {
            this.ctx.log(`listener failed: ${String(err)}`);
          }
        }
      }
      return this.current;
    } finally {
      this.running = false;
      if (this.kickAgain) {
        this.kickAgain = false;
        this.kick();
      }
    }
  }

  /** Polls soon after a change in a watched folder, so a new session shows at once. */
  private kick(): void {
    if (this.stopped || this.kickTimer) return;
    const delay = Math.max(KICK_MS, this.lastKickAt + KICK_GAP_MS - Date.now());
    this.kickTimer = setTimeout(() => {
      this.kickTimer = undefined;
      if (this.stopped) return;
      if (this.running) {
        this.kickAgain = true;
        return;
      }
      this.lastKickAt = Date.now();
      this.tick().catch((err) => this.ctx.log(`tick failed: ${err instanceof Error ? err.message : String(err)}`));
    }, delay);
  }

  /** Watches each adapter's folders that exist; one that cannot be watched is only polled, as before. */
  private syncWatchers(): void {
    const now = this.ctx.now();
    if (now - this.lastWatchSync < WATCH_SYNC_MS) return;
    this.lastWatchSync = now;
    const want = new Map<string, { adapter: Adapter; root: string }>();
    for (const a of this.adapters) {
      if (this.disabled.has(a.id) || !a.watchRoots) continue;
      let roots: string[] = [];
      try {
        roots = a.watchRoots(this.ctx);
      } catch {
        // its folders are polled, as before
      }
      for (const root of roots) want.set(`${a.id}\n${root}`, { adapter: a, root });
    }
    for (const [key, w] of this.watchers) {
      if (want.has(key)) continue;
      w.close();
      this.watchers.delete(key);
    }
    for (const [key, { adapter, root }] of want) {
      if (this.watchers.has(key) || !existsSync(root)) continue;
      try {
        const w = watch(root, { recursive: true, persistent: false }, (_event, name) => {
          const file = name ? path.join(root, String(name)) : undefined;
          try {
            adapter.changed?.(file);
          } catch {
            // the next poll looks anyway
          }
          this.noteChange(adapter.id);
          this.kick();
        });
        w.on('error', () => {
          w.close();
          this.watchers.delete(key);
        });
        this.watchers.set(key, w);
        this.ctx.log(`[${adapter.id}] watching ${root}`);
      } catch (err) {
        if (!this.watchFailed.has(key)) {
          this.watchFailed.add(key);
          this.ctx.log(`[${adapter.id}] cannot watch ${root}, polling it: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  /** A change in an agent's watched folders, for `unseen`. */
  private noteChange(agent: AgentId): void {
    const now = this.ctx.now();
    const times = (this.changeTimes.get(agent) ?? []).filter((t) => now - t < UNSEEN_WINDOW_MS);
    times.push(now);
    this.changeTimes.set(agent, times.slice(-UNSEEN_CHANGES * 2));
  }

  /** Agents busy in their folders with none of their sessions shown. */
  private unseen(sessions: readonly AgentSession[]): { agent: AgentId; label: string }[] {
    const now = this.ctx.now();
    return this.adapters
      .filter((a) => !this.disabled.has(a.id) && (this.changeTimes.get(a.id) ?? []).filter((t) => now - t < UNSEEN_WINDOW_MS).length >= UNSEEN_CHANGES)
      .filter((a) => !sessions.some((s) => s.agent === a.id))
      .map((a) => ({ agent: a.id, label: a.label }));
  }

  /** The log says how many sessions each agent has, when that changes. */
  private logCounts(sessions: readonly AgentSession[]): void {
    const counts = new Map<AgentId, number>();
    for (const s of sessions) counts.set(s.agent, (counts.get(s.agent) ?? 0) + 1);
    for (const a of this.adapters) {
      const n = counts.get(a.id) ?? 0;
      const before = this.lastCounts.get(a.id);
      if (before !== n && (before !== undefined || n > 0)) this.ctx.log(`[${a.id}] ${n} session${n === 1 ? '' : 's'}`);
      this.lastCounts.set(a.id, n);
    }
  }

  /** Once at the start: where each agent's sessions are looked for. */
  private async logPlaces(): Promise<void> {
    for (const a of this.adapters) {
      if (this.disabled.has(a.id)) continue;
      try {
        const paths = (await a.searchPaths?.(this.ctx)) ?? a.watchRoots?.(this.ctx) ?? [];
        if (paths.length) this.ctx.log(`[${a.id}] looks in ${paths.map((p) => this.tilde(p)).join(', ')}`);
      } catch {
        // the check says more
      }
    }
  }

  private tilde(p: string): string {
    const home = this.ctx.home;
    return home && (p === home || p.startsWith(home + path.sep)) ? `~${p.slice(home.length)}` : p;
  }

  /**
   * "Can't see your agent?": for each agent, where its sessions are looked for, whether those
   * folders exist, when they were last written, and how many of its sessions Kvali shows.
   */
  async check(): Promise<AgentCheck[]> {
    const out: AgentCheck[] = [];
    for (const a of this.adapters) {
      let paths: string[] = [];
      try {
        paths = (await a.searchPaths?.(this.ctx)) ?? a.watchRoots?.(this.ctx) ?? [];
      } catch {
        paths = [];
      }
      const places: AgentPlace[] = [];
      for (const p of [...new Set(paths)].slice(0, 20)) {
        const st = await statSafe(p);
        places.push({
          path: p,
          exists: !!st,
          newestMs: st ? (st.isDirectory() ? await newestIn(p) : st.mtimeMs) : undefined,
          watched: this.watchers.has(`${a.id}\n${p}`),
        });
      }
      out.push({ agent: a.id, label: a.label, disabled: this.disabled.has(a.id), sessions: this.current.sessions.filter((s) => s.agent === a.id).length, places });
    }
    return out;
  }

  private closeWatchers(): void {
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    this.lastWatchSync = -Infinity;
  }
}

/**
 * Daily token limits: how many tokens a day the person means to spend on a project, and a word
 * when today's use comes close. A limit is the person's own number, kept on this computer; Kvali
 * only tells, it never stops an agent. Pure, so the webview can use it too.
 */
import { fmtTokens, pathWithin, projectName } from './format.ts';
import type { AgentSession, BudgetUse } from './model.ts';
import { dayKey } from './util/time.ts';

/** Tokens a day by project folder: `{ "/work/kvali": 5000000 }`, `budgets` in ~/.kvali/config.json. */
export type Budgets = Record<string, number>;

/** `near`: 80% of the limit is used; `over`: all of it. */
export type BudgetLevel = 'ok' | 'near' | 'over';

const NEAR = 0.8;
const RANK: Record<BudgetLevel, number> = { ok: 0, near: 1, over: 2 };
const MIN_TOKENS = 1_000;
const MAX_TOKENS = 1e12;
/** More limits than anyone sets by hand: a bound on what a file can make Kvali show. */
const MAX_BUDGETS = 200;

/** A limit as Kvali keeps it, or `undefined` when it is not one. */
const tokenLimit = (n: unknown): number | undefined => (typeof n === 'number' && n >= MIN_TOKENS && n <= MAX_TOKENS ? Math.round(n) : undefined);

export function normalizeBudgets(raw: unknown): Budgets {
  // No prototype: a folder may be called anything.
  const out = Object.create(null) as Budgets;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [folder, v] of Object.entries(raw).slice(0, MAX_BUDGETS)) {
    const tokens = tokenLimit(v);
    if (tokens !== undefined && isFullPath(folder)) out[folder] = tokens;
  }
  return out;
}

const isFullPath = (p: string): boolean => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(p) && p.length <= 4_096;

/** "2M", "500k", "1.5 m", "2,000,000" as a number of tokens; `undefined` when it is not one Kvali can use. */
export function parseTokenLimit(text: string): number | undefined {
  const plain = text.trim().slice(0, 40).toLowerCase().replace(/ ?tokens?$/, '').replace(/(\d)[,_ ](?=\d{3}(?!\d))/g, '$1');
  const m = /^(\d{1,15}(?:\.\d{1,6})?) ?([kmb])?$/.exec(plain);
  if (!m) return undefined;
  const unit = { k: 1e3, m: 1e6, b: 1e9 }[m[2] ?? ''] ?? 1;
  return tokenLimit(Number(m[1]) * unit);
}

/** A limit in words, without needless zeros: "5M", "1.5M", "500k". */
export function fmtTokenLimit(n: number): string {
  return fmtTokens(n).replace(/\.0+(?=[A-Z]$)/i, '').replace(/(\.[0-9]*[1-9])0+(?=[A-Z]$)/i, '$1');
}

/** Round limits above what is used today, to choose from: 1, 2 and 5 of each size. */
export function budgetChoices(used: number, count = 5): number[] {
  const out: number[] = [];
  for (let unit = 1e6; out.length < count; unit *= 10) for (const n of [1, 2, 5]) if (n * unit > used && out.length < count) out.push(n * unit);
  return out;
}

/** What each limit's project used today (local time), whichever agents worked in the folder. */
export function budgetUse(budgets: Budgets, sessions: readonly AgentSession[], now: number): BudgetUse[] {
  const day = dayKey(now);
  return Object.entries(budgets).map(([path, limit]) => ({
    path,
    limit,
    used: sessions.reduce((n, s) => n + (pathWithin(s.projectPath, path) ? (s.daily?.[day]?.tokens ?? 0) : 0), 0),
    day,
  }));
}

/** The limit that covers a folder: its own, or the nearest one of a folder around it. */
export function budgetFor(folder: string | undefined, budgets: readonly BudgetUse[] | undefined): BudgetUse | undefined {
  return (budgets ?? []).filter((b) => pathWithin(folder, b.path)).sort((a, b) => b.path.length - a.path.length)[0];
}

export const budgetPercent = (b: BudgetUse): number => Math.floor((b.used / b.limit) * 100);

export function budgetLevel(b: BudgetUse): BudgetLevel {
  return b.used >= b.limit ? 'over' : b.used >= b.limit * NEAR ? 'near' : 'ok';
}

/** "kvali used 84% of today's 5M-token limit (4.20M).", "kvali reached today's 5M-token limit (5.10M used). …" */
export function budgetText(b: BudgetUse): string {
  const limit = `today's ${fmtTokenLimit(b.limit)}-token limit`;
  return budgetLevel(b) === 'over'
    ? `${projectName(b.path)} reached ${limit} (${fmtTokens(b.used)} used). Its agents keep running: Kvali only tells you.`
    : `${projectName(b.path)} used ${budgetPercent(b)}% of ${limit} (${fmtTokens(b.used)}).`;
}

/**
 * Says once when a project comes close to its limit, and once when it reaches it. How things
 * stood when a limit was first seen (Kvali started, or the person just set it) is not news.
 */
export class BudgetWatch {
  private readonly said = new Map<string, BudgetLevel>();

  observe(budgets: readonly BudgetUse[] | undefined): BudgetUse[] {
    const news: BudgetUse[] = [];
    const keys = new Set<string>();
    for (const b of budgets ?? []) {
      // A new day, or another limit, starts over.
      const key = `${b.day}|${b.limit}|${b.path}`;
      keys.add(key);
      const level = budgetLevel(b);
      const before = this.said.get(key);
      if (before !== undefined && RANK[level] <= RANK[before]) continue;
      this.said.set(key, level);
      if (before !== undefined) news.push(b);
    }
    for (const k of [...this.said.keys()]) if (!keys.has(k)) this.said.delete(k);
    return news;
  }
}

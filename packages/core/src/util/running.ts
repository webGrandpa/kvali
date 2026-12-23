/**
 * Whether a command an agent asked to run is running now, by the system's process list (`ps`).
 *
 * An agent's files say that it asked for your approval and what the command said once it ended,
 * but not when you said yes; the running command does. The list is read only while a session
 * is in such a gap, at most every few seconds, and nothing of it is kept. Windows has no quick
 * list, so there the answer is "unknown".
 */
import { execFile } from 'node:child_process';

export interface RunningProcess {
  args: string;
  /** How long it has been running. */
  ageMs: number;
}

export type ProcessLister = () => Promise<RunningProcess[] | undefined>;

/** `ps -o etime=,args=`: "[[dd-]hh:]mm:ss command line". */
export function parseEtimes(out: string): RunningProcess[] {
  const list: RunningProcess[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s+(.+)$/.exec(line);
    if (m) list.push({ ageMs: ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3_600 + Number(m[3]) * 60 + Number(m[4])) * 1_000, args: m[5]! });
  }
  return list;
}

const listWithPs: ProcessLister = () =>
  new Promise((resolve) => {
    if (process.platform === 'win32') return resolve(undefined);
    execFile('ps', ['-A', '-ww', '-o', 'etime=,args='], { timeout: 4_000, maxBuffer: 32 << 20 }, (err, stdout) => resolve(err ? undefined : parseEtimes(String(stdout))));
  });

const EVERY_MS = 3_000;
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
const unquoted = (s: string): string => oneLine(s.replace(/["'\\]/g, ''));
/** Shorter than this, a part of a command could be anybody's. */
const MIN_PART = 8;

/**
 * What to look for in a process's command line. An agent hands the command to a shell, whose own
 * line holds it whole; but for one simple command the shell becomes that command, and its line
 * is what the shell made of it: no quotes, no `NAME=value` before it, no redirections, patterns
 * and variables filled in, perhaps another path to the program (`python x.py` runs as
 * `/…/Python x.py`). So parts that survive this are looked for too.
 */
export function commandTraces(command: string): string[] {
  const whole = oneLine(command);
  if (whole.length < 2) return [];
  const bare = unquoted(whole)
    .replace(/^(?:[A-Za-z_]\w*=\S* )+/, '')
    .replace(/ ?\d?(?:>>?|<) ?&?\S+/g, '');
  // Up to the first pattern or variable: what follows is not in the process's line as written.
  const literal = (s: string): string => s.split(/[*?$~`{[]/, 1)[0]!.trim();
  const line = literal(bare);
  const args = literal(bare.slice(bare.indexOf(' ') + 1 || bare.length));
  const out = [whole, unquoted(whole)];
  if (line === bare || line.length >= MIN_PART) out.push(line);
  if (args.length >= MIN_PART) out.push(args);
  return [...new Set(out.filter((s) => s.length >= 2))];
}

export class RunningCommands {
  private readonly list: ProcessLister;
  private at = -Infinity;
  private last: RunningProcess[] | undefined;

  constructor(list: ProcessLister = listWithPs) {
    this.list = list;
  }

  /**
   * Whether `command` (its text as an agent recorded it, possibly cut with "…") runs and began
   * no earlier than `since`. Undefined when the system does not tell.
   */
  async has(command: string | undefined, since: number, now: number): Promise<boolean | undefined> {
    const traces = commandTraces((command ?? '').replace(/…\s*$/, ''));
    if (!traces.length) return undefined;
    if (now - this.at >= EVERY_MS || now < this.at) {
      this.at = now;
      this.last = await this.list();
    }
    // `ps` counts whole seconds, and the list may be a few seconds old.
    return this.last?.some((p) => {
      if (this.at - p.ageMs < since - 2_000) return false;
      const lines = [oneLine(p.args), unquoted(p.args)];
      return traces.some((t) => lines.some((l) => l.includes(t)));
    });
  }
}

/**
 * "Can't see your agent?": where Kvali looks for each agent's sessions and what it found there,
 * in plain words, with what to do about it. Kept free of the editor's API, so it can be tested.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { AgentCheck } from '@kvali/core';

export type CheckState = 'ok' | 'off' | 'absent' | 'empty' | 'old' | 'missed';

export interface CheckLine {
  agent: string;
  label: string;
  state: CheckState;
  /** What Kvali found, in a sentence or two. */
  text: string;
  /** The places it looks, home shown as ~, a watched one marked. */
  places: string[];
}

export interface CheckNotes {
  /** The window runs elsewhere: `wsl`, `ssh-remote`, `dev-container`, … */
  remote?: string;
  /** Agents' folders found inside WSL, from a Windows window: distro → agent labels. */
  wsl?: Record<string, string[]>;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "just now", "a minute ago", "5 minutes ago", "3 hours ago", "2 days ago". */
export function ago(at: number, now: number): string {
  const m = Math.round((now - at) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return m === 1 ? 'a minute ago' : `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 48) return h === 1 ? 'an hour ago' : `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}

export function tildePath(p: string, home: string): string {
  return home && (p === home || p.startsWith(home + path.sep) || p.startsWith(`${home}/`)) ? `~${p.slice(home.length)}` : p;
}

/** One line per agent: the ones Kvali shows first, the ones it may miss next, then the rest. */
export function checkLines(checks: readonly AgentCheck[], now: number, activeWindowHours: number, home: string): CheckLine[] {
  const windowMs = activeWindowHours * 3_600_000;
  const order: Record<CheckState, number> = { missed: 0, ok: 1, old: 2, empty: 3, absent: 4, off: 5 };
  const lines = checks.map((c): CheckLine => {
    const places = c.places.map((p) => `${tildePath(p.path, home)}${p.watched ? ' (watched)' : ''}`);
    const where = c.places.map((p) => tildePath(p.path, home));
    const existing = c.places.filter((p) => p.exists);
    const newest = Math.max(-Infinity, ...existing.map((p) => p.newestMs ?? -Infinity));
    const base = { agent: c.agent, label: c.label, places };
    if (c.disabled) return { ...base, state: 'off', text: 'Turned off in the setting kvali.agents.disabled.' };
    if (c.sessions > 0) return { ...base, state: 'ok', text: `${plural(c.sessions, 'session')} from the last ${plural(activeWindowHours, 'hour')}.` };
    if (!existing.length) {
      const text = where.length
        ? `Not used on this computer: ${where.length === 1 ? `${where[0]} doesn't exist` : `none of ${where.join(', ')} exists`}.`
        : 'Not used on this computer: Kvali found none of its folders.';
      return { ...base, state: 'absent', text };
    }
    if (newest === -Infinity) return { ...base, state: 'empty', text: 'Its folder is here, with no sessions in it yet.' };
    if (now - newest > windowMs) {
      return {
        ...base,
        state: 'old',
        text: `Its last session was written ${ago(newest, now)}, and Kvali shows the last ${plural(activeWindowHours, 'hour')} (the setting kvali.activeWindowHours).`,
      };
    }
    return {
      ...base,
      state: 'missed',
      text: `Its folder was written ${ago(newest, now)}, yet Kvali shows none of its sessions. It should: please report it, the report has what's needed.`,
    };
  });
  return lines.sort((a, b) => order[a.state] - order[b.state]);
}

/** Things outside the agents' folders that hide sessions. */
export function noteLines(notes: CheckNotes): string[] {
  const out: string[] = [];
  if (notes.remote) {
    const where = notes.remote === 'wsl' ? 'WSL' : notes.remote === 'ssh-remote' ? 'a computer over SSH' : notes.remote.includes('container') ? 'a container' : notes.remote;
    out.push(`This window runs in ${where}, so Kvali reads the agents' folders there. Agents you run on your own computer show in a window opened there.`);
  }
  for (const [distro, agents] of Object.entries(notes.wsl ?? {})) {
    out.push(
      `${agents.join(', ')} also ${agents.length === 1 ? 'keeps' : 'keep'} sessions in WSL (${distro}), which Kvali in a Windows window can't read. Open the project in a WSL window (the WSL extension): Kvali then runs inside WSL and shows them.`,
    );
  }
  out.push("Agents that run in the cloud, such as Claude Code on the web or Codex's cloud tasks, keep no files on this computer, so Kvali can't show them.");
  return out;
}

const MARK: Record<CheckState, string> = { ok: '✓', off: '–', absent: '–', empty: '–', old: '!', missed: '⚠' };

/** For a public issue: what was found per agent, no paths. */
export function checkSummary(lines: readonly CheckLine[]): string[] {
  return lines.filter((l) => l.state !== 'absent').map((l) => `- ${l.label}: ${l.state}${l.places.some((p) => p.endsWith('(watched)')) ? ', watched' : ''}`);
}

/** The check as text to copy or paste into an issue. */
export function checkReportText(lines: readonly CheckLine[], notes: readonly string[], header: string): string {
  return [
    header,
    '',
    ...lines.map((l) => `${MARK[l.state]} ${l.label}: ${l.text}${l.places.length ? `\n    ${l.places.join('\n    ')}` : ''}`),
    '',
    ...notes.map((n) => `· ${n}`),
  ].join('\n');
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The panel: one row per agent, the notes, and buttons. Every value is escaped. */
export function checkHtml(lines: readonly CheckLine[], notes: readonly string[], header: string, nonce: string, cspSource: string): string {
  const rows = lines
    .map(
      (l) => `<li class="s-${l.state}"><span class="mark">${esc(MARK[l.state])}</span><div><b>${esc(l.label)}</b> <span>${esc(l.text)}</span>${
        l.places.length ? `<div class="places">${l.places.map((p) => `<code>${esc(p)}</code>`).join('')}</div>` : ''
      }</div></li>`,
    )
    .join('');
  const missed = lines.some((l) => l.state === 'missed');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Can't see your agent?</title>
<style nonce="${nonce}">
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 8px 20px 24px; max-width: 760px; }
h1 { font-size: 1.35em; margin: 12px 0 4px; }
.sub { color: var(--vscode-descriptionForeground); margin: 0 0 14px; }
ul.agents { list-style: none; padding: 0; margin: 0 0 16px; }
ul.agents li { display: flex; gap: 10px; padding: 8px 10px; border-radius: 6px; margin-bottom: 4px; background: var(--vscode-editorWidget-background, rgba(127,127,127,.08)); }
.mark { width: 1.2em; flex: none; text-align: center; font-weight: 700; }
.s-ok .mark { color: var(--vscode-charts-green, #89d185); }
.s-missed .mark, .s-old .mark { color: var(--vscode-editorWarning-foreground, #cca700); }
.s-absent, .s-off, .s-empty { opacity: .72; }
.places { margin-top: 4px; display: flex; flex-direction: column; gap: 2px; }
code { font-family: var(--vscode-editor-font-family); font-size: .92em; color: var(--vscode-descriptionForeground); }
.notes { padding-left: 18px; color: var(--vscode-descriptionForeground); }
.notes li { margin-bottom: 6px; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 18px; }
button { font: inherit; padding: 5px 12px; border-radius: 4px; border: 1px solid var(--vscode-button-border, transparent); cursor: pointer; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
</style>
</head>
<body>
<h1>Can't see your agent?</h1>
<p class="sub">${esc(header)}. Where Kvali looks for each agent's sessions, and what it found there.</p>
<ul class="agents">${rows}</ul>
<ul class="notes">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
<div class="actions">
<button class="${missed ? '' : 'primary'}" data-do="again">Check again</button>
<button class="${missed ? 'primary' : ''}" data-do="report">Report a problem</button>
<button data-do="copy">Copy this report</button>
<button data-do="log">Open Kvali's log</button>
</div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
for (const b of document.querySelectorAll('button[data-do]')) b.addEventListener('click', () => vscode.postMessage({ type: b.dataset.do }));
</script>
</body>
</html>`;
}

/** Agents' folders inside WSL, seen from Windows: distro → the agents found there. Quiet when WSL isn't there. */
export async function wslAgentFolders(timeoutMs = 3_000): Promise<Record<string, string[]>> {
  const AGENTS: [string, string][] = [
    ['Claude Code', '.claude/projects'],
    ['Codex', '.codex/sessions'],
    ['Gemini CLI', '.gemini/tmp'],
  ];
  const work = async (): Promise<Record<string, string[]>> => {
    const out: Record<string, string[]> = {};
    let root = '\\\\wsl.localhost\\';
    let distros: string[];
    try {
      distros = await fsp.readdir(root);
    } catch {
      root = '\\\\wsl$\\';
      distros = await fsp.readdir(root).catch(() => []);
    }
    for (const d of distros.slice(0, 8)) {
      const homes = await fsp.readdir(`${root}${d}\\home`).catch(() => [] as string[]);
      for (const u of homes.slice(0, 8)) {
        for (const [label, rel] of AGENTS) {
          const ok = await fsp
            .stat(`${root}${d}\\home\\${u}\\${rel.replace('/', '\\')}`)
            .then((s) => s.isDirectory())
            .catch(() => false);
          if (ok && !(out[d] ??= []).includes(label)) out[d].push(label);
        }
      }
    }
    return out;
  };
  return Promise.race([work().catch(() => ({})), new Promise<Record<string, string[]>>((r) => setTimeout(() => r({}), timeoutMs))]);
}

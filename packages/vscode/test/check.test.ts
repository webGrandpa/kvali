import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentCheck } from '@kvali/core';
import { ago, checkHtml, checkLines, checkReportText, checkSummary, noteLines } from '../src/check.ts';

const NOW = Date.parse('2026-12-04T10:00:00.000Z');
const HOME = '/Users/dev';
const place = (p: string, exists: boolean, newestMs?: number, watched = false) => ({ path: `${HOME}/${p}`, exists, newestMs, watched });

test('checkLines says, per agent, what Kvali found and what to do', () => {
  const checks: AgentCheck[] = [
    { agent: 'claude-code', label: 'Claude Code', disabled: false, sessions: 2, places: [place('.claude/projects', true, NOW - 60_000, true)] },
    { agent: 'codex', label: 'Codex', disabled: false, sessions: 0, places: [place('.codex/sessions', true, NOW - 3 * 60_000, true)] },
    { agent: 'gemini-cli', label: 'Gemini CLI', disabled: false, sessions: 0, places: [place('.gemini/tmp', false), place('.cache/.gemini/tmp', false)] },
    { agent: 'copilot', label: 'Copilot', disabled: false, sessions: 0, places: [place('.copilot/session-state', true, NOW - 3 * 86_400_000)] },
    { agent: 'opencode', label: 'OpenCode', disabled: true, sessions: 0, places: [] },
    { agent: 'cline', label: 'Cline', disabled: false, sessions: 0, places: [] },
    { agent: 'antigravity', label: 'Antigravity', disabled: false, sessions: 0, places: [place('.gemini/antigravity/brain', true)] },
  ];
  const lines = checkLines(checks, NOW, 24, HOME);
  assert.deepEqual(
    lines.map((l) => [l.label, l.state]),
    [
      ['Codex', 'missed'],
      ['Claude Code', 'ok'],
      ['Copilot', 'old'],
      ['Antigravity', 'empty'],
      ['Gemini CLI', 'absent'],
      ['Cline', 'absent'],
      ['OpenCode', 'off'],
    ],
  );
  assert.match(lines[0].text, /written 3 minutes ago, yet Kvali shows none of its sessions/);
  assert.deepEqual(lines[0].places, ['~/.codex/sessions (watched)']);
  assert.equal(lines[1].text, '2 sessions from the last 24 hours.');
  assert.match(lines[2].text, /written 3 days ago, and Kvali shows the last 24 hours \(the setting kvali\.activeWindowHours\)/);
  assert.equal(lines[4].text, "Not used on this computer: none of ~/.gemini/tmp, ~/.cache/.gemini/tmp exists.");
  assert.equal(lines[5].text, 'Not used on this computer: Kvali found none of its folders.');

  const notes = noteLines({ remote: 'wsl', wsl: { Ubuntu: ['Claude Code', 'Codex'] } });
  assert.match(notes[0], /This window runs in WSL/);
  assert.match(notes[1], /Claude Code, Codex also keep sessions in WSL \(Ubuntu\)/);
  assert.match(notes.at(-1)!, /cloud/);

  const text = checkReportText(lines, notes, 'Kvali 0.7.11');
  assert.match(text, /^Kvali 0\.7\.11\n\n⚠ Codex: .*\n {4}~\/\.codex\/sessions \(watched\)/);
  assert.deepEqual(checkSummary(lines).slice(0, 2), ['- Codex: missed, watched', '- Claude Code: ok, watched']);
  assert.ok(!checkSummary(lines).join('\n').includes('/'), 'no paths go to a public issue');
});

test('checkHtml escapes what it shows', () => {
  const lines = checkLines([{ agent: 'codex', label: 'Codex <b>', disabled: false, sessions: 1, places: [place('<x>', true, NOW)] }], NOW, 24, HOME);
  const html = checkHtml(lines, ['a & b'], 'Kvali "x"', 'n0nce', 'vscode-resource:');
  assert.ok(html.includes('Codex &lt;b&gt;') && html.includes('~/&lt;x&gt;') && html.includes('a &amp; b') && html.includes('Kvali &quot;x&quot;'));
  assert.ok(!html.includes('<x>'));
  assert.ok(html.includes("script-src 'nonce-n0nce'"));
});

test('ago reads as words', () => {
  assert.equal(ago(NOW - 10_000, NOW), 'just now');
  assert.equal(ago(NOW - 60_000, NOW), 'a minute ago');
  assert.equal(ago(NOW - 5 * 60_000, NOW), '5 minutes ago');
  assert.equal(ago(NOW - 3_600_000, NOW), 'an hour ago');
  assert.equal(ago(NOW - 50 * 3_600_000, NOW), '2 days ago');
});

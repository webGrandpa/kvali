import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine } from '../src/engine.ts';
import type { Snapshot } from '../src/model.ts';
import { Clock, engineFor, tmpHome, writeJsonl } from './helpers.ts';

const A = '019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b';
const B = '019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5c';

const pad = (n: number) => String(n).padStart(2, '0');
const dayDir = (root: string, t: number) => {
  const d = new Date(t);
  return path.join(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
};

function rollout(id: string, at: number, prompt: string) {
  const iso = (o: number) => new Date(at + o).toISOString();
  return [
    { timestamp: iso(0), type: 'session_meta', payload: { id, timestamp: iso(0), cwd: '/work/api', originator: 'codex_cli_rs' } },
    { timestamp: iso(1), type: 'event_msg', payload: { type: 'task_started' } },
    { timestamp: iso(2), type: 'event_msg', payload: { type: 'user_message', message: prompt } },
  ];
}

test('Engine: a session resumed in an old day\'s folder shows within moments when the folder is watched', async (t) => {
  const home = tmpHome();
  const root = path.join(home, '.codex', 'sessions');
  const now = Date.now();
  writeJsonl(path.join(dayDir(root, now), `rollout-today-${A}.jsonl`), rollout(A, now, 'Today\'s work'));
  // Begun twelve days ago: past the folders Kvali lists every few seconds, and the once-a-minute look has just been.
  const old = dayDir(root, now - 12 * 86_400_000);
  mkdirSync(old, { recursive: true });

  const log: string[] = [];
  const engine = new Engine({ adapters: [new CodexAdapter()], home, env: {}, intervalMs: 60_000, watch: true, log: (m) => log.push(m) });
  t.after(() => engine.dispose());
  const seen = (n: number, ms: number) =>
    new Promise<Snapshot>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no snapshot with ${n} sessions within ${ms} ms`)), ms);
      const off = engine.onSnapshot((s) => {
        if (s.sessions.length < n) return;
        clearTimeout(timer);
        off();
        resolve(s);
      });
    });
  const first = seen(1, 5_000);
  engine.start();
  await first;

  // A moment after that poll, as when someone picks a session up again.
  await new Promise((r) => setTimeout(r, 400));
  const second = seen(2, 4_000);
  const at = Date.now();
  writeJsonl(path.join(old, `rollout-old-${B}.jsonl`), rollout(B, at, 'Pick the migration up again'));
  const snap = await second.catch((err) => {
    throw new Error(`${err.message}; log: ${log.join(' | ')}`);
  });
  const s = snap.sessions.find((x) => x.id === B);
  assert.equal(s?.status, 'working');
  assert.equal(s?.title, 'Pick the migration up again');
});

test('Claude Code: a new transcript in a watched folder is looked for within a second, not five', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-11-29T10:00:00.000Z');
  const dir = path.join(home, '.claude', 'projects', '-work-shop');
  const transcript = (sid: string, prompt: string) => [
    { sessionId: sid, cwd: '/work/shop', version: '2.1.332', timestamp: clock.iso(0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: prompt } },
  ];
  writeJsonl(path.join(dir, `${A}.jsonl`), transcript(A, 'Add a checkout page'));
  const adapter = new ClaudeCodeAdapter();
  const engine = engineFor(adapter, home, clock);
  assert.equal((await engine.tick()).sessions.length, 1);

  const fileB = path.join(dir, `${B}.jsonl`);
  writeJsonl(fileB, transcript(B, 'Fix the cart total'));
  clock.advance(1_100);
  assert.equal((await engine.tick()).sessions.length, 1, 'unwatched, the next look is five seconds after the last');
  adapter.changed(fileB);
  clock.advance(1_100);
  const snap = await engine.tick();
  assert.deepEqual(snap.sessions.map((s) => s.id).sort(), [A, B].sort());
});

test('Codex: a rollout the watcher names is followed from any day\'s folder', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-11-29T10:00:00.000Z');
  const root = path.join(home, '.codex', 'sessions');
  writeJsonl(path.join(dayDir(root, clock.t), `rollout-today-${A}.jsonl`), rollout(A, clock.t, 'Today\'s work'));
  const adapter = new CodexAdapter();
  const engine = engineFor(adapter, home, clock, { activeWindowMs: 24 * 3_600_000 });
  assert.equal((await engine.tick()).sessions.length, 1);

  const fileB = path.join(dayDir(root, clock.t - 40 * 86_400_000), `rollout-old-${B}.jsonl`);
  writeJsonl(fileB, rollout(B, clock.t, 'Pick the migration up again'));
  adapter.changed(fileB);
  clock.advance(1_100);
  const snap = await engine.tick();
  assert.ok(snap.sessions.some((s) => s.id === B), 'found in a folder forty days old within a second');
  assert.deepEqual(adapter.watchRoots({ home, env: {} } as never), [root]);
});

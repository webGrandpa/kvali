import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { Adapter } from '../src/adapter.ts';
import { BudgetWatch, budgetChoices, budgetFor, budgetLevel, budgetPercent, budgetText, budgetUse, fmtTokenLimit, normalizeBudgets, parseTokenLimit } from '../src/budget.ts';
import { setBudget } from '../src/config-file.ts';
import { emptyTokens, type AgentSession, type BudgetUse } from '../src/model.ts';
import { DEFAULT_PHONE_EVENTS, PushPlanner, budgetPush, normalizePhoneConfig, readPhoneConfig, writePhoneConfig } from '../src/phone.ts';
import { dayKey } from '../src/util/time.ts';
import { Clock, engineFor, tmpHome, writeText } from './helpers.ts';

const DAY = '2026-12-23';
const use = (used: number, limit = 1_000_000, over: Partial<BudgetUse> = {}): BudgetUse => ({ path: '/work/kvali', limit, used, day: DAY, ...over });

function session(id: string, projectPath: string, clock: Clock, tokens: number, before = 0): AgentSession {
  const daily = { [dayKey(clock.t)]: { tokens, costUsd: 0 }, [dayKey(clock.t - 86_400_000)]: { tokens: before, costUsd: 0 } };
  return { key: `codex:${id}`, agent: 'codex', agentLabel: 'Codex', id, title: id, projectPath, status: 'idle', startedAt: clock.t, updatedAt: clock.t, tasks: [], tokens: emptyTokens(), daily, sources: [] };
}

test('A limit as people write it, and as Kvali shows it', () => {
  assert.equal(parseTokenLimit('2M'), 2_000_000);
  assert.equal(parseTokenLimit(' 1.5 m tokens '), 1_500_000);
  assert.equal(parseTokenLimit('500k'), 500_000);
  assert.equal(parseTokenLimit('2,000,000'), 2_000_000);
  assert.equal(parseTokenLimit('0.5B'), 500_000_000);
  for (const bad of ['', '5', '0', '-2M', '2MM', 'off', '2 M M', '1,00', 'NaN', '9'.repeat(400)]) assert.equal(parseTokenLimit(bad), undefined, bad.slice(0, 20));
  assert.deepEqual([5e6, 2.5e6, 1.05e6, 1e7, 5e5, 1_500, 2e9].map(fmtTokenLimit), ['5M', '2.5M', '1.05M', '10M', '500k', '1.5k', '2B']);
  assert.deepEqual(budgetChoices(0), [1e6, 2e6, 5e6, 1e7, 2e7]);
  assert.deepEqual(budgetChoices(4.2e6), [5e6, 1e7, 2e7, 5e7, 1e8]);
});

test('Limits in the config file: only folders and sane numbers', () => {
  const raw = JSON.parse('{"/work/kvali": 5000000, "C:\\\\work\\\\app": 1000, "work": 5000, "/x": "5M", "/y": -1, "/z": 1e300, "__proto__": 5000, "/w": 999}');
  assert.deepEqual({ ...normalizeBudgets(raw) }, { '/work/kvali': 5_000_000, 'C:\\work\\app': 1_000 });
  for (const bad of [undefined, null, [], 'x', 5]) assert.deepEqual({ ...normalizeBudgets(bad) }, {});
});

test('Today\'s use of a project: every agent in its folder, today only; the nearest limit covers a folder', () => {
  const clock = new Clock(new Date().toISOString());
  const sessions = [
    session('a', '/work/kvali', clock, 300_000, 9_000_000),
    session('b', '/work/kvali/packages/core', clock, 200_000),
    session('c', '/work/kvali-site', clock, 700_000),
  ];
  const all = budgetUse({ '/work/kvali': 600_000, '/work': 9_000_000 }, sessions, clock.t);
  assert.deepEqual(all.map((b) => b.used), [500_000, 1_200_000]);
  assert.equal(budgetFor('/work/kvali/packages/cli', all)?.path, '/work/kvali');
  assert.equal(budgetFor('/work/other', all)?.path, '/work');
  assert.equal(budgetFor('/home', all), undefined);
  assert.equal(budgetFor(undefined, all), undefined);
  assert.equal(budgetPercent(all[0]!), 83);
  assert.equal(budgetLevel(all[0]!), 'near');
  assert.equal(budgetText(all[0]!), "kvali used 83% of today's 600k-token limit (500k).");
  assert.match(budgetText(use(1_100_000)), /^kvali reached today's 1M-token limit \(1\.10M used\)\. Its agents keep running/);
});

test('A limit speaks once at 80% and once at 100%; a start, a new limit and a new day are no news', () => {
  const w = new BudgetWatch();
  const levels = (...b: BudgetUse[]) => w.observe(b).map(budgetLevel);
  assert.deepEqual(levels(use(790_000)), []);
  assert.deepEqual(levels(use(800_000)), ['near']);
  assert.deepEqual(levels(use(950_000)), []);
  assert.deepEqual(levels(use(700_000)), [], 'a session left the list');
  assert.deepEqual(levels(use(810_000)), []);
  assert.deepEqual(levels(use(1_000_000)), ['over']);
  assert.deepEqual(levels(use(1_400_000)), []);
  assert.deepEqual(levels(use(1_400_000, 1_500_000)), [], 'you just set it, and see it');
  assert.deepEqual(levels(use(1_500_000, 1_500_000)), ['over']);
  assert.deepEqual(levels(use(0, 1_500_000, { day: '2026-12-24' })), []);
  assert.deepEqual(levels(use(1_600_000, 1_500_000, { day: '2026-12-24' })), ['over'], 'straight past 80%');
  assert.deepEqual(new BudgetWatch().observe([use(999_999_999)]), []);
  assert.deepEqual(w.observe(undefined), []);
});

test('The engine carries the limits, and reads the file again when it changes', async () => {
  const home = tmpHome();
  const clock = new Clock(new Date().toISOString());
  const list = [session('a', '/work/kvali', clock, 300_000)];
  const adapter: Adapter = { id: 'codex', label: 'Codex', poll: async () => list.map((s) => ({ ...s })) };
  const engine = engineFor(adapter, home, clock);
  assert.equal((await engine.tick()).budgets, undefined);
  await writePhoneConfig(home, { server: 'https://ntfy.sh', topic: 'kvali-t', events: ['done'], details: true });
  await setBudget(home, '/work/kvali', 1_000_000);
  assert.deepEqual((await engine.tick()).budgets, [{ path: '/work/kvali', limit: 1_000_000, used: 300_000, day: dayKey(clock.t) }]);
  assert.equal((await readPhoneConfig(home))?.topic, 'kvali-t', 'the rest of the file is kept');
  // Midnight alone is a new snapshot: yesterday's use is over.
  clock.advance(86_400_000);
  assert.equal((await engine.tick()).budgets?.[0]?.used, 0);
  await setBudget(home, 'C:\\work\\app', 5_000_000);
  await setBudget(home, 'c:/work/app/', 2_000_000);
  assert.deepEqual((await engine.tick()).budgets?.map((b) => [b.path, b.limit]), [['/work/kvali', 1_000_000], ['c:/work/app/', 2_000_000]], 'one limit per folder, however it is written');
  await setBudget(home, 'C:\\work\\app', undefined);
  await setBudget(home, '/work/kvali/', undefined);
  assert.equal((await engine.tick()).budgets, undefined);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(home, '.kvali', 'config.json'), 'utf8'))), ['phone']);
  writeText(path.join(home, '.kvali', 'config.json'), '{ broken');
  assert.equal((await engine.tick()).budgets, undefined);
});

test('The phone hears of a limit when it wants to, without the project\'s name when names stay home', () => {
  const clock = new Clock('2026-12-23T12:00:00Z');
  const snap = (used: number) => ({ generatedAt: 0, sessions: [], errors: [], budgets: [use(used)] });
  const pushes = (events: string[], details = true) => {
    const p = new PushPlanner({ now: clock.now });
    const cfg = { events: events as never, details };
    return [100_000, 850_000, 1_200_000].flatMap((n) => p.observe(snap(n), cfg));
  };
  const both = pushes(['budget']);
  assert.deepEqual(both.map((p) => [p.event, p.title, p.message, p.priority]), [
    ['budget', "kvali: 85% of today's token limit", '850k of 1M tokens used today.', 3],
    ['budget', "kvali: today's token limit reached", '1.20M of 1M tokens used today. Its agents keep running.', 4],
  ]);
  assert.deepEqual(pushes(['done', 'limits']), []);
  assert.equal(pushes(['budget'], false)[0]!.title, "A project: 85% of today's token limit");
  assert.ok(!JSON.stringify(budgetPush(use(850_000), false)).includes('kvali'));

  // Lists saved before 0.8 knew no limits; one saved since is the person's choice.
  assert.deepEqual(normalizePhoneConfig({ v: 3, topic: 'kvali-t', events: ['needs-you', 'done', 'error', 'stuck', 'steps', 'limits'] })?.events, DEFAULT_PHONE_EVENTS);
  assert.deepEqual(normalizePhoneConfig({ v: 3, topic: 'kvali-t', events: ['needs-you'] })?.events, ['needs-you', 'budget']);
  assert.deepEqual(normalizePhoneConfig({ v: 4, topic: 'kvali-t', events: ['needs-you'] })?.events, ['needs-you']);
});

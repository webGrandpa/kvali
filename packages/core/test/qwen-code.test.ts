import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { QwenCodeAdapter } from '../src/adapters/qwen-code.ts';
import { progressOf } from '../src/model.ts';
import type { RunningProcess } from '../src/util/running.ts';
import { Clock, appendJsonl, engineFor, only, tmpHome, writeJsonl, writeText } from './helpers.ts';

const ID = '5b0c1d2e-3f4a-4b5c-8d9e-0a1b2c3d4e5f';
let n = 0;
const rec = (clock: Clock, offset: number, type: string, extra: Record<string, unknown> = {}) => ({
  uuid: `r${(n += 1)}`,
  parentUuid: null,
  sessionId: ID,
  timestamp: clock.iso(offset),
  type,
  cwd: '/work/shop',
  version: '0.31.0',
  gitBranch: 'main',
  ...extra,
});
const said = (clock: Clock, offset: number, text: string, extra: Record<string, unknown> = {}) => rec(clock, offset, 'user', { message: { role: 'user', parts: [{ text }] }, ...extra });
const reply = (clock: Clock, offset: number, text: string, calls: { id: string; name: string; args: Record<string, unknown> }[] = [], usage?: Record<string, number>) =>
  rec(clock, offset, 'assistant', {
    model: 'qwen3-coder-next',
    contextWindowSize: 262_144,
    message: { role: 'model', parts: [{ text }, ...calls.map((functionCall) => ({ functionCall }))] },
    ...(usage ? { usageMetadata: usage } : {}),
  });
const result = (clock: Clock, offset: number, id: string, name: string, output: string, status = 'success') =>
  rec(clock, offset, 'tool_result', { message: { role: 'user', parts: [{ functionResponse: { id, name, response: { output } } }] }, toolCallResult: { callId: id, status } });
const telemetry = (clock: Clock, offset: number, uiEvent: Record<string, unknown>) => rec(clock, offset, 'system', { subtype: 'ui_telemetry', systemPayload: { uiEvent } });
const life = (clock: Clock, offset: number, callId: string, toolName: string, phase: 'started' | 'ended') =>
  telemetry(clock, offset, { 'event.name': 'tool_lifecycle', v: 1, kind: 'tool', callId, toolName, phase, ...(phase === 'started' ? { startedAt: clock.t + offset } : { endedAt: clock.t + offset }) });

function fileFor(home: string, dir = 'projects'): string {
  return path.join(home, '.qwen', dir, '-work-shop', 'chats', `${ID}.jsonl`);
}

test('Qwen Code: plan, tokens, an approval prompt, a finished turn', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const file = fileFor(home);
  writeJsonl(file, [
    said(clock, -60_000, 'Add a wishlist to the shop', { executionContext: { modelId: 'qwen3-coder-next', approvalMode: 'default' } }),
    reply(clock, -55_000, 'Planning.', [{ id: 'c1', name: 'todo_write', args: { todos: [
      { id: '1', content: 'Read the cart code', status: 'completed' },
      { id: '2', content: 'Add the wishlist store', status: 'in_progress' },
      { id: '3', content: 'Write tests', status: 'pending', blockedBy: ['2'] },
    ] } }], { promptTokenCount: 20_000, cachedContentTokenCount: 15_000, candidatesTokenCount: 700, thoughtsTokenCount: 200, totalTokenCount: 20_700 }),
    life(clock, -54_900, 'c1', 'todo_write', 'started'),
    result(clock, -54_800, 'c1', 'todo_write', 'ok'),
    reply(clock, -50_000, '', [{ id: 'c2', name: 'run_shell_command', args: { command: 'pnpm add nanostores', description: 'Install' } }]),
  ]);
  const engine = engineFor(new QwenCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.agent, 'qwen-code');
  assert.equal(s.agentLabel, 'Qwen Code');
  assert.equal(s.id, ID);
  assert.equal(s.title, 'Add a wishlist to the shop');
  assert.equal(s.titleFromPrompt, true);
  assert.equal(s.projectPath, '/work/shop');
  assert.equal(s.model, 'qwen3-coder-next');
  assert.equal(s.agentVersion, '0.31.0');
  assert.equal(s.host, 'terminal');
  assert.deepEqual(progressOf(s.tasks), { done: 1, inProgress: 1, total: 3, percent: 33 });
  assert.deepEqual(s.tokens, { input: 5_000, output: 700, cacheRead: 15_000, cacheWrite: 0, reasoning: 200 });
  assert.deepEqual(s.context, { used: 20_000, window: 262_144 });
  // Recorded, and not begun: it asks first.
  assert.equal(s.status, 'waiting');
  assert.equal(s.statusDetail, 'Needs approval: Shell');
  assert.equal(s.activity?.detail, 'pnpm add nanostores');

  // Approved: the command runs, then fails the same way four times.
  const runs = [life(clock, -40_000, 'c2', 'run_shell_command', 'started')];
  for (let i = 0; i < 4; i += 1) {
    const id = i === 0 ? 'c2' : `c2-${i}`;
    if (i) runs.push(reply(clock, -39_000 + i * 1_000, '', [{ id, name: 'run_shell_command', args: { command: 'pnpm add nanostores' } }]) as never);
    runs.push(result(clock, -38_500 + i * 1_000, id, 'run_shell_command', 'Command: pnpm add nanostores\nOutput: ERR_PNPM_FETCH_404\nExit Code: 1') as never);
  }
  appendJsonl(file, runs.slice(0, 1));
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.activity?.label, 'Shell');
  appendJsonl(file, runs.slice(1));
  s = await only(engine);
  assert.equal(s.loop?.count, 4);
  assert.equal(s.loop?.sameError, true);

  appendJsonl(file, [
    reply(clock, -10_000, 'Nothing to install after all.', [], { promptTokenCount: 21_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 50, totalTokenCount: 21_050 }),
    rec(clock, -9_000, 'system', { subtype: 'custom_title', systemPayload: { customTitle: 'Wishlist', titleSource: 'auto' } }),
  ]);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.title, 'Wishlist');
  assert.equal(s.titleFromPrompt, undefined);
  assert.equal(s.tokens?.cacheRead, 35_000);
});

test('Qwen Code: questions, a stopped and a failed request, subagents', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const file = fileFor(home);
  writeJsonl(file, [
    said(clock, -60_000, '<system-reminder>\nbe brief\n</system-reminder>\nReview the API'),
    reply(clock, -50_000, '', [
      { id: 'a1', name: 'agent', args: { description: 'Review the auth routes', prompt: '…', subagent_type: 'Explore' } },
      { id: 'a2', name: 'agent', args: { description: 'Watch the logs', prompt: '…', run_in_background: true } },
    ]),
    life(clock, -49_900, 'a1', 'agent', 'started'),
    rec(clock, -45_000, 'assistant', { isSidechain: true, agentId: 'explore-1', message: { role: 'model', parts: [{ text: 'sub' }] }, usageMetadata: { promptTokenCount: 9_000 } }),
  ]);
  const engine = engineFor(new QwenCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.title, 'Review the API');
  assert.equal(s.status, 'working');
  assert.equal(s.activeSubagents, 2);
  assert.equal(s.tokens?.input, 0, "a subagent's rounds are its own");

  appendJsonl(file, [
    result(clock, -40_000, 'a1', 'agent', 'looks fine'),
    result(clock, -40_000, 'a2', 'agent', 'started in the background'),
    reply(clock, -35_000, '', [{ id: 'q', name: 'ask_user_question', args: { questions: [] } }]),
  ]);
  s = await only(engine);
  assert.equal(s.status, 'waiting');
  assert.equal(s.statusDetail, 'Asked you a question');
  assert.deepEqual(s.subagents?.runs.map((r) => [r.label, r.type, r.status, r.background]), [
    ['Review the auth routes', 'Explore', 'done', undefined],
    ['Watch the logs', undefined, 'running', true],
  ]);

  // Esc while the model answers.
  appendJsonl(file, [
    result(clock, -30_000, 'q', 'ask_user_question', 'yes'),
    telemetry(clock, -29_000, { 'event.name': 'request_lifecycle', phase: 'started' }),
    telemetry(clock, -28_000, { 'event.name': 'request_lifecycle', phase: 'ended', outcome: 'cancelled' }),
  ]);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.statusDetail, 'Stopped');

  appendJsonl(file, [
    said(clock, -20_000, 'Go on'),
    telemetry(clock, -19_000, { 'event.name': 'request_lifecycle', phase: 'started' }),
    telemetry(clock, -18_000, { 'event.name': 'qwen-code.api_error', error_message: '429 Too many requests', model: 'q' }),
    telemetry(clock, -18_000, { 'event.name': 'request_lifecycle', phase: 'ended', outcome: 'error' }),
  ]);
  s = await only(engine);
  assert.equal(s.status, 'error');
  assert.equal(s.statusDetail, '429 Too many requests');
  // It tries again.
  appendJsonl(file, [telemetry(clock, -1_000, { 'event.name': 'request_lifecycle', phase: 'started' })]);
  s = await only(engine);
  assert.equal(s.status, 'working');
});

test('Qwen Code in the terminal (0.31): it records no starts, and calls tools on demand through tool_call', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const file = fileFor(home);
  const plan = (first: string, second: string) => ({ todos: [{ id: '1', content: 'Run the tests', status: first }, { id: '2', content: 'Fix them', status: second }] });
  writeText(file.replace(/\.jsonl$/, '.runtime.json'), JSON.stringify({ schema_version: 1, pid: process.pid, session_id: ID, hostname: os.hostname() }));
  writeJsonl(file, [
    said(clock, -9_000, 'Make the tests pass', { provenance: 'real_user', executionContext: { modelId: 'qwen3-coder-next', approvalMode: 'default' } }),
    rec(clock, -9_000, 'system', { subtype: 'permission_context_snapshot', systemPayload: { mode: 'default' } }),
    // Refused, because its settings have the tool off: no plan.
    reply(clock, -8_000, '', [{ id: 'p0', name: 'tool_call', args: { name: 'todo_write', arguments: plan('in_progress', 'pending') } }]),
    result(clock, -8_000, 'p0', 'tool_call', '[tool_call bridge refused]', 'error'),
  ]);
  let processes: RunningProcess[] = [];
  const engine = engineFor(new QwenCodeAdapter(), home, clock, { processes: async () => processes });
  let s = await only(engine);
  assert.equal(s.tasks.length, 0);
  appendJsonl(file, [
    reply(clock, -7_000, '', [{ id: 'p1', name: 'tool_call', args: { name: 'todo_write', arguments: plan('in_progress', 'pending') } }]),
    result(clock, -7_000, 'p1', 'tool_call', 'ok'),
    reply(clock, -1_000, '', [{ id: 'c1', name: 'run_shell_command', args: { command: 'pnpm test --filter core', description: 'Run the tests' } }]),
  ]);
  s = await only(engine);
  assert.deepEqual(progressOf(s.tasks), { done: 0, inProgress: 1, total: 2, percent: 0 });
  assert.equal(s.status, 'working', 'it may have begun');
  clock.advance(4_000);
  assert.equal((await only(engine)).status, 'working', 'a command that just ended is not running either');
  clock.advance(1_500);
  s = await only(engine);
  assert.equal(s.status, 'waiting');
  assert.equal(s.statusDetail, 'Needs approval: Shell');
  assert.equal(s.activity?.detail, 'pnpm test --filter core');
  // Yes: it runs. Once seen running it never asks again.
  processes = [{ args: 'bash -c pnpm test --filter core', ageMs: 1_000 }];
  clock.advance(4_000);
  assert.equal((await only(engine)).status, 'working');
  processes = [];
  clock.advance(8_000);
  assert.equal((await only(engine)).status, 'working');

  // An edit takes a moment, once it is allowed.
  appendJsonl(file, [result(clock, 0, 'c1', 'run_shell_command', 'ok'), reply(clock, 0, '', [{ id: 'c2', name: 'edit', args: { file_path: '/work/shop/src/a.ts' } }])]);
  assert.equal((await only(engine)).status, 'working');
  clock.advance(3_500);
  s = await only(engine);
  assert.equal(s.statusDetail, 'Needs approval: Edit');
  assert.equal(s.activity?.detail, 'src/a.ts');
  // Of a page it fetches nothing tells whether it waits or loads.
  appendJsonl(file, [result(clock, 0, 'c2', 'edit', 'ok'), reply(clock, 0, '', [{ id: 'c3', name: 'tool_call', args: { name: 'web_fetch', arguments: { url: 'https://example.com' } } }])]);
  clock.advance(60_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.activity?.label, 'Fetch');
  // Its process gone, nobody waits.
  appendJsonl(file, [result(clock, 0, 'c3', 'tool_call', 'ok'), reply(clock, 0, '', [{ id: 'c4', name: 'write_file', args: { file_path: '/work/shop/b.ts' } }])]);
  writeText(file.replace(/\.jsonl$/, '.runtime.json'), JSON.stringify({ schema_version: 1, pid: 4_194_303, session_id: ID, hostname: os.hostname() }));
  clock.advance(10_000);
  assert.equal((await only(engine)).status, 'idle');
});

test('Qwen Code: a closed process, a sub-session, a goal, the older folder', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const file = fileFor(home, 'tmp');
  writeJsonl(file, [
    said(clock, -60_000, 'Ship it'),
    rec(clock, -59_000, 'system', { subtype: 'goal_state', systemPayload: { v: 2, cause: 'created', snapshot: { v: 2, activity: 'idle', goal: { goalId: 'g', objective: 'All tests pass', status: 'active', turnCount: 2 } } } }),
    reply(clock, -58_000, '', [{ id: 'c1', name: 'read_file', args: { file_path: '/work/shop/a.ts' } }]),
  ]);
  writeText(file.replace(/\.jsonl$/, '.runtime.json'), JSON.stringify({ schema_version: 1, pid: process.pid, session_id: ID, work_dir: '/work/shop', hostname: os.hostname(), started_at: 1, qwen_version: '0.31.0' }));
  const child = path.join(path.dirname(file), '6c0c1d2e-3f4a-4b5c-8d9e-0a1b2c3d4e5f.jsonl');
  writeJsonl(child, [
    { ...rec(clock, -50_000, 'system', { subtype: 'parent_session', systemPayload: { parentSessionId: ID } }), sessionId: 'x' },
    said(clock, -50_000, 'Do the docs'),
  ]);
  const adapter = new QwenCodeAdapter();
  const engine = engineFor(adapter, home, clock);
  await engine.tick();
  clock.advance(1_000);
  let s = await only(engine);
  assert.equal(s.status, 'working', 'no lifecycle records: nothing says it waits');
  assert.equal(s.pid, process.pid);
  assert.equal(s.activeSubagents, 1, 'the session it started');
  assert.equal(s.goal?.condition, 'All tests pass');
  assert.equal(s.goal?.checks, 2);

  writeText(file.replace(/\.jsonl$/, '.runtime.json'), JSON.stringify({ schema_version: 1, pid: 4_194_303, session_id: ID, hostname: os.hostname() }));
  clock.advance(6_000);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.statusDetail, 'Qwen Code was closed');
});

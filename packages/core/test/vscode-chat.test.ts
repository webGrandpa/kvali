import assert from 'node:assert/strict';
import { utimesSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CopilotAdapter } from '../src/adapters/copilot.ts';
import { progressOf } from '../src/model.ts';
import { Clock, appendJsonl, engineFor, only, tmpHome, writeJsonl, writeText } from './helpers.ts';

const ID = 'd4c3b2a1-1111-4222-8333-444455556666';
const user = (home: string) => path.join(home, '.config', 'Code', 'User');
const call = (toolId: string, message: string, extra: Record<string, unknown> = {}) => ({
  kind: 'toolInvocationSerialized',
  toolId,
  toolCallId: `${toolId}-1`,
  invocationMessage: { value: message },
  isComplete: true,
  isConfirmed: { type: 1 },
  summary: { kind: 'done' },
  ...extra,
});
const todos = (statuses: string[]) => ({ toolSpecificData: { kind: 'todoList', todoList: statuses.map((status, i) => ({ id: String(i + 1), title: ['Read the styles', 'Change the tokens', 'Check contrast'][i], status })) } });

test("VS Code's Local chats: the change log, its plan, a command to approve, the end", async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const ws = path.join(user(home), 'workspaceStorage', 'abc123');
  writeText(path.join(ws, 'workspace.json'), JSON.stringify({ folder: 'file:///work/my%20site' }));
  const file = path.join(ws, 'chatSessions', `${ID}.jsonl`);
  const touch = () => utimesSync(file, clock.t / 1000, clock.t / 1000);
  writeJsonl(file, [
    { kind: 0, v: { version: 3, creationDate: clock.t - 90_000, initialLocation: 'panel', sessionId: ID, requests: [], responderUsername: 'GitHub Copilot' } },
    { kind: 2, k: ['requests'], v: [{ requestId: 'request_1', timestamp: clock.t - 60_000, message: { text: 'Make a dark theme\nfor the site', parts: [] }, modelId: 'copilot/claude-sonnet-4.5', modelState: { value: 0 }, response: [{ value: 'Looking' }] }] },
    { kind: 2, k: ['requests', 0, 'response'], v: [call('copilot_readFile', 'Reading [](file:///work/my%20site/src/theme%20a.css#1-20)', { startedAt: clock.t - 50_000, completedAt: clock.t - 49_000 }), call('manage_todo_list', 'Created 3 todos', { startedAt: clock.t - 48_000, completedAt: clock.t - 48_000, ...todos(['completed', 'in-progress', 'not-started']) })] },
    { kind: 2, k: ['requests', 0, 'response'], v: [call('run_in_terminal', 'Running `pnpm build`', { isConfirmed: undefined, summary: { kind: 'incomplete' }, startedAt: clock.t - 40_000, toolSpecificData: { kind: 'terminal', commandLine: { original: 'pnpm build' }, language: 'sh' } })] },
    { kind: 1, k: ['requests', 0, 'modelState'], v: { value: 4 } },
    { kind: 1, k: ['requests', 0, 'promptTokens'], v: 21_500 },
  ]);
  touch();
  const engine = engineFor(new CopilotAdapter({ platform: 'linux' }), home, clock);
  let s = await only(engine);
  assert.equal(s.key, `copilot:${ID}`);
  assert.equal(s.agentLabel, 'Copilot');
  assert.equal(s.host, 'editor');
  assert.equal(s.title, 'Make a dark theme');
  assert.equal(s.titleFromPrompt, true);
  assert.equal(s.projectPath, '/work/my site');
  assert.equal(s.model, 'claude-sonnet-4.5');
  assert.equal(s.status, 'waiting');
  assert.equal(s.statusDetail, 'Needs approval: Shell');
  assert.equal(s.activity?.detail, 'pnpm build');
  assert.deepEqual(progressOf(s.tasks), { done: 1, inProgress: 1, total: 3, percent: 33 });
  assert.deepEqual(s.recent?.map((r) => `${r.label}: ${r.detail}`), ['Shell: pnpm build', 'Read: theme a.css']);
  assert.deepEqual(s.context, { used: 21_500 });
  assert.equal(s.tokens, undefined);
  assert.equal(s.turn?.steps, 2);

  // Allowed: the call is written again in place (the array is cut back to it).
  appendJsonl(file, [
    { kind: 2, k: ['requests', 0, 'response'], i: 3, v: [call('run_in_terminal', 'Running `pnpm build`', { isConfirmed: { type: 4 }, summary: { kind: 'incomplete' }, startedAt: clock.t - 40_000, toolSpecificData: { kind: 'terminal', commandLine: { original: 'pnpm build' } } })] },
    { kind: 1, k: ['requests', 0, 'modelState'], v: { value: 0 } },
    { kind: 1, k: ['customTitle'], v: 'Dark theme' },
  ]);
  clock.advance(60_000);
  touch();
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.activity?.label, 'Shell');
  assert.equal(s.title, 'Dark theme');
  assert.equal(s.titleFromPrompt, undefined);

  appendJsonl(file, [
    { kind: 2, k: ['requests', 0, 'response'], v: [call('manage_todo_list', 'Completed', { startedAt: clock.t, completedAt: clock.t, ...todos(['completed', 'completed', 'completed']) }), { value: 'Done.' }] },
    { kind: 1, k: ['requests', 0, 'modelState'], v: { value: 1, completedAt: clock.t } },
    { kind: 1, k: ['requests', 0, 'elapsedMs'], v: 119_000 },
    { kind: 1, k: ['requests', 0, 'modelTotals'], v: [{ model: 'x', inputTokens: 30_000, cachedTokens: 25_000, outputTokens: 900 }] },
  ]);
  clock.advance(1_000);
  touch();
  s = await only(engine);
  assert.equal(s.status, 'done');
  assert.equal(s.updatedAt, clock.t - 1_000);
  assert.deepEqual(s.tokens, { input: 5_000, output: 900, cacheRead: 25_000, cacheWrite: 0, reasoning: 0 });
  const day = Object.values(s.daily ?? {})[0];
  assert.equal(day?.activeMs, 119_000);
  assert.equal(day?.tasksDone, 2);

  // The next request, then a compacted log that replaces the file, then an error.
  writeJsonl(file, [
    { kind: 0, v: { version: 3, sessionId: ID, customTitle: 'Dark theme', requests: [{ requestId: 'request_2', timestamp: clock.t, message: { text: 'Again' }, modelState: { value: 3, completedAt: clock.t }, result: { errorDetails: { message: 'Rate limited' } }, response: [] }] } },
  ]);
  touch();
  s = await only(engine);
  assert.equal(s.status, 'error');
  assert.equal(s.statusDetail, 'Rate limited');
});

test("VS Code's Local chats: the older whole-file format, a window without a folder, an unused chat", async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const dir = path.join(user(home), 'globalStorage', 'emptyWindowChatSessions');
  const file = path.join(dir, `${ID}.json`);
  writeText(file, JSON.stringify({ version: 3, sessionId: ID, creationDate: clock.t - 1_000, requests: [{ requestId: 'r', timestamp: clock.t - 1_000, message: 'What is new in Node 24?', isCanceled: true, response: [] }] }));
  writeJsonl(path.join(dir, 'empty.jsonl'), [{ kind: 0, v: { version: 3, sessionId: 'empty', requests: [] } }]);
  utimesSync(file, clock.t / 1000, clock.t / 1000);
  const s = await only(engineFor(new CopilotAdapter({ platform: 'linux' }), home, clock));
  assert.equal(s.title, 'What is new in Node 24?');
  assert.equal(s.projectPath, undefined);
  assert.equal(s.status, 'idle');
  assert.equal(s.statusDetail, 'Stopped');
});

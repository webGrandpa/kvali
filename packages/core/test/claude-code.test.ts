import assert from 'node:assert/strict';
import { utimesSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ClaudeCodeAdapter, backgroundLabel, isLongLived } from '../src/adapters/claude-code.ts';
import { progressOf } from '../src/model.ts';
import { Clock, appendJsonl, engineFor, only, tmpHome, writeJsonl, writeText } from './helpers.ts';

const SID = '0b7c4f9e-1111-4a2b-9c3d-5e6f7a8b9c0d';
const CWD = '/work/shop';

function base(clock: Clock, offset: number) {
  return { sessionId: SID, cwd: CWD, version: '2.1.316', gitBranch: 'main', timestamp: clock.iso(offset) };
}

/** One API response split into one line per content block, each repeating the usage (as Claude Code does). */
function assistant(clock: Clock, offset: number, id: string, blocks: unknown[], stop: string, usage = { input_tokens: 10, output_tokens: 200, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 1_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000 } }) {
  return blocks.map((b, i) => ({
    ...base(clock, offset + i),
    type: 'assistant',
    requestId: `req_${id}`,
    uuid: `${id}-${i}`,
    message: { id: `msg_${id}`, model: 'claude-opus-5-5', role: 'assistant', type: 'message', content: [b], stop_reason: stop, usage },
  }));
}

function toolResult(clock: Clock, offset: number, toolUseId: string, text: string, toolUseResult?: unknown) {
  return {
    ...base(clock, offset),
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }] },
    toolUseResult,
  };
}

test('Claude Code: tasks, activity, de-duplicated tokens, cost and status transitions', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);

  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Add a checkout page with tests' } },
    { type: 'ai-title', sessionId: SID, aiTitle: 'Checkout page' },
    ...assistant(clock, 1_000, 'a', [
      { type: 'thinking', thinking: '…' },
      { type: 'tool_use', id: 'tu_1', name: 'TaskCreate', input: { subject: 'Build checkout form', activeForm: 'Building checkout form' } },
      { type: 'tool_use', id: 'tu_2', name: 'TaskCreate', input: { subject: 'Write tests', activeForm: 'Writing tests' } },
    ], 'tool_use'),
    toolResult(clock, 2_000, 'tu_1', 'Task #1 created successfully', { task: { id: '1', subject: 'Build checkout form' } }),
    toolResult(clock, 2_001, 'tu_2', 'Task #2 created successfully: Write tests'),
    ...assistant(clock, 3_000, 'b', [{ type: 'tool_use', id: 'tu_3', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }], 'tool_use'),
    toolResult(clock, 3_500, 'tu_3', 'ok'),
    ...assistant(clock, 4_000, 'c', [
      { type: 'tool_use', id: 'tu_4', name: 'TaskUpdate', input: { taskId: '2', status: 'in_progress' } },
      { type: 'tool_use', id: 'tu_5', name: 'Bash', input: { command: 'pnpm vitest run', description: 'Run the test suite' } },
    ], 'tool_use'),
    toolResult(clock, 4_500, 'tu_4', 'ok'),
  ]);
  clock.advance(10_000);

  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.title, 'Checkout page');
  assert.equal(s.titleFromPrompt, undefined, "Claude's own title");
  assert.equal(s.status, 'working');
  assert.equal(s.projectPath, CWD);
  assert.equal(s.activity?.label, 'Run the test suite');
  assert.equal(s.activity?.detail, 'pnpm vitest run');
  assert.deepEqual(
    s.tasks.map((t) => [t.id, t.status]),
    [
      ['1', 'completed'],
      ['2', 'in_progress'],
    ],
  );
  assert.equal(progressOf(s.tasks).percent, 50);
  assert.equal(s.turn?.steps, 5, 'five tool calls since the prompt');
  assert.equal(s.current?.taskId, '2', 'the in-progress task is timed');
  assert.equal(s.current?.steps, 1, 'one action (the test run) since task 2 started');
  assert.equal(s.recent?.[0].label, 'Run the test suite');
  assert.equal(s.recent?.[0].endedAt, undefined, 'still running');
  // 3 API responses, each written as several lines: usage must be counted once per response.
  assert.deepEqual(s.tokens, { input: 30, output: 600, cacheRead: 15_000, cacheWrite: 3_000, reasoning: 0 });
  // Opus 5.5: $4 in, $20 out, $0.20 cache read, $8 1h cache write (per MTok).
  const expected = (30 * 4 + 600 * 20 + 15_000 * 0.2 + 3_000 * 8) / 1e6;
  assert.ok(Math.abs((s.costUsd ?? 0) - expected) < 1e-9);
  assert.deepEqual(s.context, { used: 6_010, window: 200_000 });

  // A permission prompt reported by the hooks wins over the transcript.
  writeText(
    path.join(home, '.kvali', 'live', 'claude-code', `${SID}.json`),
    JSON.stringify({ sessionId: SID, event: 'Notification', notificationType: 'permission_prompt', message: 'Claude needs your permission to use Bash', at: clock.t }),
  );
  s = await only(engine);
  assert.equal(s.status, 'waiting');
  assert.match(s.statusDetail ?? '', /permission/);

  // The tool finishes and the turn ends: newer transcript lines clear the prompt.
  clock.advance(5_000);
  appendJsonl(file, [
    toolResult(clock, 0, 'tu_5', 'All tests passed'),
    ...assistant(clock, 100, 'd', [{ type: 'tool_use', id: 'tu_6', name: 'TaskUpdate', input: { taskId: '2', status: 'completed' } }], 'tool_use'),
    toolResult(clock, 200, 'tu_6', 'ok'),
    ...assistant(clock, 300, 'e', [{ type: 'text', text: 'Done. Checkout page and tests are in place.' }], 'end_turn'),
  ]);
  clock.advance(1_000);
  s = await only(engine);
  assert.equal(s.status, 'done');
  assert.equal(progressOf(s.tasks).percent, 100);
  assert.equal(s.activity, undefined);
});

test('Claude Code: the tasks directory is authoritative and TodoWrite is a fallback', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', message: { role: 'user', content: 'Refactor the API client' } },
    ...assistant(clock, 1_000, 'a', [
      {
        type: 'tool_use',
        id: 'tu_1',
        name: 'TodoWrite',
        input: {
          todos: [
            { content: 'Map endpoints', status: 'completed', activeForm: 'Mapping endpoints' },
            { content: 'Extract fetch wrapper', status: 'in_progress', activeForm: 'Extracting fetch wrapper' },
            { content: 'Update callers', status: 'pending', activeForm: 'Updating callers' },
          ],
        },
      },
    ], 'tool_use'),
  ]);
  clock.advance(2_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.title, 'Refactor the API client');
  assert.equal(s.titleFromPrompt, true, 'the first prompt, kept off the phone');
  assert.deepEqual(progressOf(s.tasks), { done: 1, inProgress: 1, total: 3, percent: 33 });
  assert.equal(s.tasks[1].activeTitle, 'Extracting fetch wrapper');

  const taskDir = path.join(home, '.claude', 'tasks', SID);
  writeText(path.join(taskDir, '1.json'), JSON.stringify({ id: '1', subject: 'Plan', status: 'completed', blocks: [], blockedBy: [] }));
  writeText(path.join(taskDir, '2.json'), JSON.stringify({ id: '2', subject: 'Ship', status: 'completed', blocks: [], blockedBy: [] }));
  appendJsonl(file, [...assistant(clock, 0, 'b', [{ type: 'text', text: 'Finished.' }], 'end_turn')]);
  clock.advance(1_000);
  s = await only(engine);
  assert.deepEqual(s.tasks.map((t) => t.title), ['Plan', 'Ship']);
  assert.equal(s.status, 'done');
});

test('Claude Code: after compaction the current step is timed from the task files', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const t0 = clock.t;
  // The plan was made before the conversation was compacted, so the transcript has no Task tools.
  const taskDir = path.join(home, '.claude', 'tasks', SID);
  const task = (id: string, status: string, atMin: number) => {
    const f = path.join(taskDir, `${id}.json`);
    writeText(f, JSON.stringify({ id, subject: `Step ${id}`, status, blocks: [], blockedBy: [] }));
    utimesSync(f, new Date(t0 + atMin * 60_000), new Date(t0 + atMin * 60_000));
  };
  task('1', 'completed', 0);
  task('2', 'completed', 6);
  task('3', 'completed', 10);
  task('4', 'completed', 10.05); // batch-completed with 3: not a duration
  task('5', 'in_progress', 10.1);
  task('6', 'pending', 0);
  clock.advance(15 * 60_000);
  writeJsonl(path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`), [
    { ...base(clock, -60_000), type: 'user', message: { role: 'user', content: 'This session is being continued from a previous conversation.' } },
    ...assistant(clock, -30_000, 'a', [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'pnpm build', description: 'Build' } }], 'tool_use'),
  ]);
  const s = await only(engineFor(new ClaudeCodeAdapter(), home, clock));
  assert.equal(s.status, 'working');
  assert.equal(s.current?.taskId, '5');
  assert.equal(s.current?.startedAt, t0 + 10.1 * 60_000, 'the step started when its file changed');
  assert.equal(s.current?.typicalMs, 5 * 60_000, 'median of 6m and 4m; the batch completion is skipped');
});

test('Claude Code: interrupts, staleness and injected text are handled', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', message: { role: 'user', content: '<system-reminder>internal</system-reminder>' } },
    { ...base(clock, 1), type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Fix the flaky login test' }] } },
    ...assistant(clock, 1_000, 'a', [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: `${CWD}/src/login.test.ts` } }], 'tool_use'),
  ]);
  clock.advance(2_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock, { staleAfterMs: 60_000 });
  let s = await only(engine);
  assert.equal(s.title, 'Fix the flaky login test');
  assert.equal(s.activity?.detail, 'src/login.test.ts');

  clock.advance(5 * 60_000);
  s = await only(engine);
  assert.equal(s.status, 'stale');

  appendJsonl(file, [{ ...base(clock, 0), type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }]);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.statusDetail, 'Interrupted');
});

test('Claude Code: subagent transcripts add tokens to the parent session', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const dir = path.join(home, '.claude', 'projects', '-work-shop');
  writeJsonl(path.join(dir, `${SID}.jsonl`), [
    { ...base(clock, 0), type: 'user', message: { role: 'user', content: 'Audit the repo' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'tool_use', id: 'tu_1', name: 'Task', input: { description: 'Scan dependencies', subagent_type: 'Explore' } }], 'tool_use', {
      input_tokens: 1,
      output_tokens: 1,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    } as any),
  ]);
  writeJsonl(path.join(dir, SID, 'subagents', 'agent-a1b2c3.jsonl'), [
    ...assistant(clock, 2_000, 'sub1', [{ type: 'text', text: 'scanning' }], 'end_turn', {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    } as any),
  ]);
  clock.advance(3_000);
  const s = await only(engineFor(new ClaudeCodeAdapter(), home, clock));
  assert.equal(s.tokens?.input, 101);
  assert.equal(s.tokens?.output, 51);
  assert.equal(s.activity?.kind, 'subagent');
  assert.equal(s.activeSubagents, 1);
});

test('Claude Code: the Kvali plugin heartbeat gives exact liveness, and its silence means the agent is gone', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', message: { role: 'user', content: 'Refactor the checkout' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/work/shop/a.ts' } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_1', 'ok'),
  ]);
  const beat = path.join(home, '.kvali', 'live', 'claude-code', `${SID}.mod.json`);
  const write = (body: Record<string, unknown>) => writeText(beat, JSON.stringify({ v: 1, agent: 'claude-code', sessionId: SID, ...body }));

  // Six silent minutes would look stuck; the heartbeat says the model is thinking.
  clock.advance(6 * 60_000);
  write({ at: clock.t - 2_000, phase: 'thinking', since: clock.t - 6 * 60_000, push: true });
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.pushedByPlugin, true, 'the plugin sends this session\'s phone notifications');
  assert.deepEqual([s.pulse?.phase, s.pulse?.since], ['thinking', clock.t - 6 * 60_000]);

  // A question for the person, reported by the plugin without any hooks.
  write({ at: clock.t, phase: 'needs-you', since: clock.t, label: 'allow Bash (rm -rf dist)?' });
  s = await only(engine);
  assert.equal(s.status, 'waiting');
  assert.equal(s.statusDetail, 'Needs you: allow Bash (rm -rf dist)?');

  // Working, then neither the heartbeat nor the transcript changes: closed or frozen.
  write({ at: clock.t, phase: 'running', since: clock.t, label: 'Run the tests' });
  s = await only(engine);
  assert.equal(s.pulse?.phase, 'running');
  clock.advance(45_000);
  s = await only(engine);
  assert.equal(s.status, 'stale');
  assert.equal(s.pulse?.phase, 'gone');

  // A finished turn is the transcript's to report: a terminal phase adds nothing.
  write({ at: clock.t, phase: 'done', since: clock.t });
  appendJsonl(file, [...assistant(clock, 0, 'b', [{ type: 'text', text: 'Done.' }], 'end_turn')]);
  clock.advance(1_000);
  s = await only(engine);
  assert.equal(s.pulse, undefined);
  assert.notEqual(s.status, 'stale');
});

test('Claude Code: where the plugin runs, the hooks kept beside it are not heard; without it they are', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', message: { role: 'user', content: 'Refactor the checkout' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/work/shop/a.ts' } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_1', 'ok'),
  ]);
  clock.advance(10_000);
  // A hook's idle notification says the session waits for the person.
  const hookFile = path.join(home, '.kvali', 'live', 'claude-code', `${SID}.json`);
  writeText(hookFile, JSON.stringify({ event: 'Notification', notificationType: 'permission_prompt', message: 'Claude needs your permission to use Bash', at: clock.t }));
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.status, 'waiting', 'without the plugin the hooks are what Kvali hears');

  // The plugin runs in the session and says the model is thinking: the hook's event is not heard.
  writeText(path.join(home, '.kvali', 'live', 'claude-code', `${SID}.mod.json`), JSON.stringify({ v: 1, agent: 'claude-code', sessionId: SID, at: clock.t, phase: 'thinking', since: clock.t - 5_000 }));
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.pulse?.phase, 'thinking');
});

test('Claude Code: a session woken after its turn ended starts a new turn, timed from what woke it', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Open a PR for the checkout page' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'gh pr create', description: 'Open the PR' } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_1', 'https://github.com/acme/shop/pull/1'),
    ...assistant(clock, 3_000, 'b', [{ type: 'thinking', thinking: '…' }, { type: 'text', text: 'PR opened.' }], 'end_turn'),
  ]);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.turn?.steps, 1);
  const promptAt = s.turn!.startedAt;

  // Two days later the PR's checks wake the session: no prompt from the person.
  clock.advance(2 * 86_400_000);
  const wokeAt = clock.t;
  appendJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: 'The PR checks finished.' } },
    ...assistant(clock, 1_000, 'c', [{ type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'gh pr checks 1', description: "Look at the PR's checks" } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_2', 'all green'),
    // A notification that arrives while the model works belongs to the same turn.
    { ...base(clock, 2_500), type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: 'Another check finished.' } },
    ...assistant(clock, 3_000, 'd', [{ type: 'tool_use', id: 'tu_3', name: 'Write', input: { file_path: '/work/shop/notes.md', content: 'ok' } }], 'tool_use'),
  ]);
  clock.advance(10_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.turn?.startedAt, wokeAt, 'timed from the wake-up, not from the prompt two days before');
  assert.notEqual(s.turn?.startedAt, promptAt);
  assert.equal(s.turn?.steps, 2);

  // A response with nothing before it after the turn ended (a continuation): timed from the response.
  appendJsonl(file, [toolResult(clock, 0, 'tu_3', 'ok'), ...assistant(clock, 500, 'e', [{ type: 'text', text: 'All green.' }], 'end_turn')]);
  clock.advance(3_600_000);
  const resumedAt = clock.t;
  appendJsonl(file, assistant(clock, 0, 'f', [{ type: 'tool_use', id: 'tu_4', name: 'Bash', input: { command: 'gh pr merge 1', description: 'Merge the PR' } }], 'tool_use'));
  clock.advance(1_000);
  s = await only(engine);
  assert.equal(s.turn?.startedAt, resumedAt);
  assert.equal(s.turn?.steps, 1);
});

test('Claude Code: agents started in the background keep the session working until they report back', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const dir = path.join(home, '.claude', 'projects', '-work-shop');
  const file = path.join(dir, `${SID}.jsonl`);
  // What the Agent tool answers for run_in_background, and what Claude Code sends when one ends.
  const launched = (agentId: string, description: string) => ({ isAsync: true, status: 'async_launched', agentId, description, prompt: '…', outputFile: `/tmp/${agentId}.output` });
  const notice = (id: string, status: string) =>
    `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>tu_${id}</tool-use-id>\n<status>${status}</status>\n<summary>Agent "${id}" ${status}</summary>\n<result>…</result>\n</task-notification>`;
  /** A subagent's transcript, last written at the clock's current time. */
  const subagentWrites = (id: string) => {
    const f = path.join(dir, SID, 'subagents', `agent-${id}.jsonl`);
    writeJsonl(f, assistant(clock, 0, `sub_${id}`, [{ type: 'tool_use', id: `tu_s_${id}`, name: 'Read', input: { file_path: '/work/shop/auth.ts' } }], 'tool_use'));
    utimesSync(f, clock.t / 1000, clock.t / 1000);
  };

  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Review the auth module and write the missing tests' } },
    ...assistant(clock, 1_000, 'a', [
      { type: 'tool_use', id: 'tu_1', name: 'Agent', input: { description: 'Review auth', prompt: '…', subagent_type: 'general-purpose', run_in_background: true } },
      { type: 'tool_use', id: 'tu_2', name: 'Agent', input: { description: 'Write tests', prompt: '…', subagent_type: 'general-purpose', run_in_background: true } },
    ], 'tool_use'),
    toolResult(clock, 2_000, 'tu_1', 'Async agent launched successfully.', launched('a1', 'Review auth')),
    toolResult(clock, 2_001, 'tu_2', 'Async agent launched successfully.', launched('a2', 'Write tests')),
    ...assistant(clock, 3_000, 'b', [{ type: 'text', text: 'Two agents are on it.' }], 'end_turn'),
  ]);
  const handedOffAt = clock.t + 3_000;
  clock.advance(5_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.status, 'working', 'the answer ended the turn, the agents work on');
  assert.deepEqual([s.activity?.kind, s.activity?.label, s.activity?.detail, s.activity?.startedAt], ['subagent', '2 background agents', 'Review auth, Write tests', handedOffAt]);

  // Their transcripts keep it alive past the time a silent session would count as stuck.
  clock.advance(25 * 60_000);
  subagentWrites('a1');
  clock.advance(20 * 60_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.activeSubagents, undefined, 'none wrote in the last minute');
  // Nothing written anywhere for half an hour: they ended unseen (Claude Code closed, say).
  clock.advance(11 * 60_000);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.statusDetail, undefined);
  // Still at it after all.
  subagentWrites('a2');
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.activeSubagents, 1);

  // One reports back: Claude Code wakes the session with it, the answer leaves one at work.
  appendJsonl(file, [{ ...base(clock, 0), type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: notice('a1', 'completed') } }]);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.activity?.kind, 'thinking');
  appendJsonl(file, assistant(clock, 2_000, 'c', [{ type: 'text', text: 'The review is in; tests are still being written.' }], 'end_turn'));
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.deepEqual([s.activity?.label, s.activity?.detail], ['1 background agent', 'Write tests']);
  assert.equal(s.turns, 1, 'a notification is not a prompt from the person');

  // The last one reports back while the person's next turn runs: when that turn ends, all is done.
  appendJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Also bump the version' } },
    ...assistant(clock, 1_000, 'd', [{ type: 'tool_use', id: 'tu_3', name: 'Edit', input: { file_path: '/work/shop/package.json' } }], 'tool_use'),
    { ...base(clock, 1_500), type: 'attachment', attachment: { type: 'queued_command', prompt: notice('a2', 'failed'), origin: { kind: 'task-notification' } } },
    toolResult(clock, 2_000, 'tu_3', 'ok'),
    ...assistant(clock, 3_000, 'e', [{ type: 'text', text: 'Bumped. The test writer failed; want me to retry?' }], 'end_turn'),
  ]);
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.activity, undefined);

  // Agents end with their session.
  appendJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Retry it in the background' } },
    ...assistant(clock, 1_000, 'f', [{ type: 'tool_use', id: 'tu_4', name: 'Agent', input: { description: 'Write tests', prompt: '…', run_in_background: true } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_4', 'Async agent launched successfully.', launched('a3', 'Write tests')),
    ...assistant(clock, 3_000, 'g', [{ type: 'text', text: 'Retrying.' }], 'end_turn'),
  ]);
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  writeText(path.join(home, '.kvali', 'live', 'claude-code', `${SID}.json`), JSON.stringify({ event: 'SessionEnd', at: clock.t }));
  clock.advance(1_000);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.statusDetail, 'Session ended');
});

test('Claude Code: a workflow started in the background counts as work until it reports back', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const dir = path.join(home, '.claude', 'projects', '-work-shop');
  const file = path.join(dir, `${SID}.jsonl`);
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Run the review workflow' } },
    ...assistant(clock, 1_000, 'a', [
      { type: 'tool_use', id: 'tu_1', name: 'Workflow', input: { script: '…' } },
      { type: 'tool_use', id: 'tu_2', name: 'Workflow', input: { script: '…' } },
    ], 'tool_use'),
    toolResult(clock, 2_000, 'tu_1', 'Workflow launched.', { status: 'async_launched', taskId: 'w7k2', taskType: 'local_workflow', workflowName: 'review-changes', runId: 'wf_1', summary: 'Review changed files' }),
    // A script that does not compile starts nothing.
    toolResult(clock, 2_100, 'tu_2', 'Workflow failed.', { status: 'async_launched', taskId: 'w9x9', taskType: 'local_workflow', workflowName: 'broken', error: 'compile failed' }),
    ...assistant(clock, 3_000, 'b', [{ type: 'text', text: 'The workflow is running.' }], 'end_turn'),
  ]);
  // Its agents' transcripts live under subagents/workflows/<run>/ and their tokens count.
  writeJsonl(path.join(dir, SID, 'subagents', 'workflows', 'wf_1', 'agent-b1.jsonl'), assistant(clock, 2_500, 'w1', [{ type: 'text', text: 'reviewing' }], 'end_turn', { input_tokens: 700, output_tokens: 70, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } as any));
  clock.advance(5_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.status, 'working');
  assert.deepEqual([s.activity?.label, s.activity?.detail], ['1 workflow', 'review-changes']);
  assert.equal(s.tokens?.input, 10 + 10 + 700);

  appendJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>\n<task-id>w7k2</task-id>\n<task-type>local_workflow</task-type>\n<status>completed</status>\n<summary>Workflow "review-changes" completed</summary>\n</task-notification>' } },
    ...assistant(clock, 2_000, 'c', [{ type: 'text', text: 'The review found two issues.' }], 'end_turn'),
  ]);
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'idle');
});

/** What Bash answers when a command goes to the background, as Claude Code writes it. */
function backgrounded(clock: Clock, offset: number, toolUseId: string, taskId: string, outputDir: string, extra: Record<string, unknown> = {}) {
  const out = path.join(outputDir, 'tasks', `${taskId}.output`);
  return toolResult(
    clock,
    offset,
    toolUseId,
    `Command running in background with ID: ${taskId}. Output is being written to: ${out}. You will be notified when it completes.`,
    { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: taskId, ...extra },
  );
}

const shellNotice = (id: string, status: string, what: string) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>tu_${id}</tool-use-id>\n<output-file>/tmp/claude/tasks/${id}.output</output-file>\n<status>${status}</status>\n<summary>Background command "${what}" ${status} (exit code 0)</summary>\n</task-notification>`;

test('Claude Code: commands and monitors in the background keep the session working until they end', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-04T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  const tmp = path.join(home, 'tmp');
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Run the suite and watch CI' } },
    ...assistant(clock, 1_000, 'a', [
      { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'pnpm test --reporter dot', description: 'Run the test suite', run_in_background: true } },
      { type: 'tool_use', id: 'tu_2', name: 'Monitor', input: { description: 'CI on PR 12', timeout_ms: 600_000, command: 'gh pr checks 12 --watch' } },
    ], 'tool_use'),
    backgrounded(clock, 2_000, 'tu_1', 'b1', tmp),
    toolResult(clock, 2_100, 'tu_2', 'Monitor started (task m1, expires in 10m).', { taskId: 'm1', timeoutMs: 600_000, persistent: false }),
    ...assistant(clock, 3_000, 'b', [{ type: 'text', text: 'I will be told when they finish.' }], 'end_turn'),
  ]);
  clock.advance(10_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.status, 'working', 'not idle while the tests run');
  assert.deepEqual([s.activity?.kind, s.activity?.label, s.activity?.detail], ['tool', '1 background command and 1 monitor', 'Run the test suite, CI on PR 12']);
  assert.equal(s.recent?.[0].label, 'Monitor');
  assert.equal(s.recent?.[0].detail, 'CI on PR 12');

  // An event of the monitor wakes the model; the monitor goes on.
  appendJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "CI on PR 12"</summary>\n<event>lint: pass</event>\n</task-notification>' } },
    ...assistant(clock, 1_000, 'c', [{ type: 'text', text: 'Lint passed.' }], 'end_turn'),
  ]);
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.activity?.label, '1 background command and 1 monitor');

  // The tests end: only the monitor is left.
  appendJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: shellNotice('b1', 'completed', 'Run the test suite') } },
    ...assistant(clock, 1_000, 'd', [{ type: 'text', text: 'All tests pass.' }], 'end_turn'),
  ]);
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.deepEqual([s.activity?.kind, s.activity?.label, s.activity?.detail], ['tool', '1 monitor', 'CI on PR 12']);

  // Past its deadline the monitor is over, even with its notice not yet written.
  clock.advance(10 * 60_000 + 60_000);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.activity, undefined);
});

test('Claude Code: a server, a persistent monitor, or a command that ends with the answer is no work to wait for', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-04T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  const tmp = path.join(home, 'tmp');
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Start it and show me' } },
    ...assistant(clock, 1_000, 'a', [
      { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'pnpm dev', description: 'Start the dev server', run_in_background: true } },
      { type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'python app.py', description: 'Start the API', run_in_background: true } },
      { type: 'tool_use', id: 'tu_3', name: 'Bash', input: { command: 'pnpm build', description: 'Build' } },
      { type: 'tool_use', id: 'tu_4', name: 'Monitor', input: { description: 'errors in the server log', timeout_ms: 1_800_000, command: 'tail -f log' } },
    ], 'tool_use'),
    backgrounded(clock, 2_000, 'tu_1', 'b1', tmp),
    backgrounded(clock, 2_100, 'tu_2', 'b2', tmp),
    // A subagent's command, or a headless session's: it is stopped at the final answer.
    backgrounded(clock, 2_200, 'tu_3', 'b3', tmp, { backgroundEndsWithFinalResponse: true }),
    toolResult(clock, 2_300, 'tu_4', 'Monitor started (task m1, no deadline).', { taskId: 'm1', timeoutMs: 0, persistent: true }),
    ...assistant(clock, 3_000, 'b', [{ type: 'text', text: 'It runs at http://localhost:5173.' }], 'end_turn'),
  ]);
  // The API says what it is in its first lines.
  writeText(path.join(tmp, 'tasks', 'b2.output'), ' * Serving Flask app "app"\n * Running on http://127.0.0.1:5000\n');
  clock.advance(10_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  const s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.activity, undefined);
});

test('Claude Code: a background command the model stops ends there, and its output keeps it alive', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-04T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  const tmp = path.join(home, 'tmp');
  const output = path.join(tmp, 'tasks', 'b1.output');
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Train the model' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'python train.py --epochs 40', run_in_background: true } }], 'tool_use'),
    // Moved to the background by the person (Ctrl+B).
    backgrounded(clock, 2_000, 'tu_1', 'b1', tmp, { backgroundedByUser: true }),
    ...assistant(clock, 3_000, 'b', [{ type: 'text', text: 'Training runs; I will report when it ends.' }], 'end_turn'),
  ]);
  writeText(output, 'epoch 1/40 loss 2.31\n');
  clock.advance(10_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.status, 'working');
  assert.deepEqual([s.activity?.kind, s.activity?.label, s.activity?.detail], ['command', '1 background command', 'python train.py --epochs 40']);

  // Nothing in the transcript for 40 minutes, but the training prints: still at work.
  clock.advance(40 * 60_000);
  writeText(output, 'epoch 1/40 loss 2.31\nepoch 30/40 loss 0.12\n');
  utimesSync(output, clock.t / 1000, clock.t / 1000);
  s = await only(engine);
  assert.equal(s.status, 'working');

  // The model stops it: Claude Code sends no notification for that.
  appendJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Stop it, that is enough' } },
    ...assistant(clock, 1_000, 'c', [{ type: 'tool_use', id: 'tu_2', name: 'TaskStop', input: { task_id: 'b1' } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_2', '{"message":"Successfully stopped task: b1"}', { message: 'Successfully stopped task: b1 (python train.py --epochs 40)', task_id: 'b1', task_type: 'local_bash', command: 'python train.py --epochs 40' }),
    ...assistant(clock, 3_000, 'd', [{ type: 'text', text: 'Stopped at epoch 30.' }], 'end_turn'),
  ]);
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.recent?.[0].label, 'TaskStop', 'stopping a task is an action, not a change to the plan');
});

test('Claude Code: a goal keeps the session going until a check finds it met', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-04T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  const condition = 'all tests in test/auth pass (pnpm test exits 0)';
  const goalStatus = (offset: number, fields: Record<string, unknown>) => ({ ...base(clock, offset), type: 'attachment', attachment: { type: 'goal_status', condition, ...fields } });
  // What Claude Code writes when the check finds the goal unmet: the model is told to go on.
  const pushback = (offset: number) => ({ ...base(clock, offset), type: 'user', isMeta: true, message: { role: 'user', content: 'Stop hook feedback: not yet' } });
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Fix the auth tests' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'text', text: 'Which ones fail?' }], 'end_turn'),
    { ...base(clock, 60_000), type: 'user', message: { role: 'user', content: `<command-name>/goal</command-name>\n<command-message>goal</command-message>\n<command-args>${condition}</command-args>` } },
    goalStatus(60_001, { met: false, sentinel: true }),
    { ...base(clock, 60_002), type: 'user', isMeta: true, message: { role: 'user', content: `A session-scoped Stop hook is now active with condition: "${condition}".` } },
  ]);
  clock.advance(60_000 + 10_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.status, 'working', 'a goal set: the model starts on it');
  assert.deepEqual(s.goal && [s.goal.condition, s.goal.state, s.goal.checks], [condition, 'active', undefined]);
  assert.equal(s.turns, 1, 'setting a goal is no new request');

  appendJsonl(file, [
    ...assistant(clock, 0, 'b', [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'pnpm test test/auth', description: 'Run the auth tests' } }], 'tool_use'),
    toolResult(clock, 20_000, 'tu_1', '2 failed'),
    ...assistant(clock, 30_000, 'c', [{ type: 'text', text: 'Fixed the token check.' }], 'end_turn'),
  ]);
  clock.advance(40_000);
  s = await only(engine);
  assert.equal(s.status, 'working', 'the model stopped: the goal is being checked');
  assert.deepEqual([s.activity?.label, s.activity?.detail], ['Checking the goal', condition]);

  // Not met yet: the model is sent on.
  appendJsonl(file, [goalStatus(0, { met: false, reason: 'test/auth/login.test.ts still fails' }), pushback(1)]);
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.activity?.label, 'Working toward the goal');
  assert.deepEqual(s.goal && [s.goal.state, s.goal.reason, s.goal.checks], ['active', 'test/auth/login.test.ts still fails', 1]);
  assert.equal(s.turns, 1, "the check's feedback is no request either");

  appendJsonl(file, [
    ...assistant(clock, 0, 'd', [{ type: 'tool_use', id: 'tu_2', name: 'Edit', input: { file_path: '/work/shop/src/login.ts' } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_2', 'ok'),
    ...assistant(clock, 3_000, 'e', [{ type: 'text', text: 'All green.' }], 'end_turn'),
    goalStatus(8_000, { met: true, reason: 'pnpm test exits 0', iterations: 2, durationMs: 120_000, tokens: 90_000 }),
  ]);
  clock.advance(10_000);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.deepEqual(s.goal && [s.goal.state, s.goal.reason, s.goal.checks], ['met', 'pnpm test exits 0', 2]);

  // A new request: the met goal is done with.
  appendJsonl(file, [{ ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Now the docs' } }]);
  s = await only(engine);
  assert.equal(s.goal, undefined);

  // A goal whose check never comes (an API error, a limit): it paused, and the session waits.
  appendJsonl(file, [
    ...assistant(clock, 1_000, 'f', [{ type: 'text', text: 'Updating the docs.' }], 'end_turn'),
    { ...base(clock, 2_000), type: 'attachment', attachment: { type: 'goal_status', condition: 'the docs build', met: false, sentinel: true } },
    ...assistant(clock, 3_000, 'g', [{ type: 'text', text: 'Done with the build.' }], 'end_turn'),
  ]);
  clock.advance(3 * 60_000);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.statusDetail, 'Goal paused');
  assert.deepEqual(s.goal && [s.goal.condition, s.goal.state], ['the docs build', 'active']);

  // Cleared with /goal clear.
  appendJsonl(file, [{ ...base(clock, 0), type: 'attachment', attachment: { type: 'goal_status', condition: 'the docs build', met: true, sentinel: true } }]);
  s = await only(engine);
  assert.equal(s.goal, undefined);
  assert.equal(s.statusDetail, undefined);
});

test('Claude Code: a short report of the subagents of the latest request', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-04T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Review auth and add tests' } },
    ...assistant(clock, 1_000, 'a', [
      { type: 'tool_use', id: 'tu_1', name: 'Agent', input: { description: 'Find the auth code', prompt: '…', subagent_type: 'Explore' } },
      { type: 'tool_use', id: 'tu_2', name: 'Agent', input: { description: 'Write tests', prompt: '…', subagent_type: 'general-purpose', run_in_background: true } },
    ], 'tool_use'),
    toolResult(clock, 2_000, 'tu_2', 'Async agent launched successfully.', { isAsync: true, status: 'async_launched', agentId: 'a2', description: 'Write tests', prompt: '…', outputFile: '' }),
    toolResult(clock, 66_000, 'tu_1', 'Found it.\nagentId: f1\n<usage>subagent_tokens: 41000\ntool_uses: 12\nduration_ms: 65000</usage>', {
      status: 'completed',
      agentId: 'f1',
      agentType: 'Explore',
      content: [{ type: 'text', text: 'Found it.' }],
      totalTokens: 41_000,
      totalToolUseCount: 12,
      totalDurationMs: 65_000,
      usage: {},
      prompt: '…',
    }),
    ...assistant(clock, 67_000, 'b', [{ type: 'text', text: 'Tests are being written.' }], 'end_turn'),
  ]);
  clock.advance(70_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  const brief = () =>
    s.subagents && [s.subagents.more, ...s.subagents.runs.map((r) => [r.label, r.type, r.status, r.background ?? false, r.tokens, r.toolUses, r.endedAt === undefined ? undefined : r.endedAt - r.startedAt])];
  assert.deepEqual(brief(), [0, ['Find the auth code', 'Explore', 'done', false, 41_000, 12, 65_000], ['Write tests', 'general-purpose', 'running', true, undefined, undefined, undefined]]);

  // It reports back with its usage.
  appendJsonl(file, [
    {
      ...base(clock, 0),
      type: 'user',
      origin: { kind: 'task-notification' },
      message: {
        role: 'user',
        content: '<task-notification>\n<task-id>a2</task-id>\n<status>completed</status>\n<summary>Agent "Write tests" finished</summary>\n<result>…</result>\n<usage><subagent_tokens>52000</subagent_tokens><tool_uses>30</tool_uses><duration_ms>90000</duration_ms></usage>\n</task-notification>',
      },
    },
    ...assistant(clock, 1_000, 'c', [{ type: 'text', text: 'Tests are in.' }], 'end_turn'),
  ]);
  clock.advance(5_000);
  s = await only(engine);
  assert.deepEqual(brief()?.[2], ['Write tests', 'general-purpose', 'done', true, 52_000, 30, 70_000 - 1_001]);

  // A new request starts a new report; one the person interrupts, one the model stops.
  appendJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Now refactor it' } },
    ...assistant(clock, 1_000, 'd', [
      { type: 'tool_use', id: 'tu_3', name: 'Agent', input: { description: 'Plan the refactor', prompt: '…', subagent_type: 'Plan' } },
      { type: 'tool_use', id: 'tu_4', name: 'Task', input: { description: 'Rename helpers', prompt: '…', run_in_background: true } },
    ], 'tool_use'),
    toolResult(clock, 2_000, 'tu_4', 'Async agent launched successfully.', { isAsync: true, status: 'async_launched', agentId: 'a4', description: 'Rename helpers', prompt: '…', outputFile: '' }),
    { ...base(clock, 3_000), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_3', content: '[Request interrupted by user for tool use]', is_error: true }] } },
    { ...base(clock, 3_001), type: 'user', message: { role: 'user', content: '[Request interrupted by user for tool use]' } },
  ]);
  clock.advance(10_000);
  s = await only(engine);
  assert.deepEqual(brief(), [0, ['Plan the refactor', 'Plan', 'stopped', false, undefined, undefined, 2_000], ['Rename helpers', undefined, 'running', true, undefined, undefined, undefined]]);
  appendJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Stop the renaming' } },
    ...assistant(clock, 1_000, 'e', [{ type: 'tool_use', id: 'tu_5', name: 'TaskStop', input: { task_id: 'a4' } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_5', 'Stopped.', { message: 'Successfully stopped task: a4', task_id: 'a4', task_type: 'local_agent' }),
    ...assistant(clock, 3_000, 'f', [{ type: 'text', text: 'Stopped it.' }], 'end_turn'),
  ]);
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.subagents, undefined, 'the latest request started none, and none is at work');
});

test('Claude Code: which background commands run until stopped', () => {
  for (const cmd of [
    'pnpm dev',
    'npm run dev:web',
    'npm start',
    'cd web && pnpm --filter app dev',
    'python -m http.server 8000',
    'python manage.py runserver 0.0.0.0:8000',
    'node server.js',
    'npx vite',
    'tail -f logs/app.log',
    'docker compose up --build',
    'tsc --watch',
    'uvicorn main:app --reload',
    'while true; do curl -s localhost:3000/health; sleep 5; done',
    'bash -c "npm run serve"',
  ]) {
    assert.ok(isLongLived(cmd), cmd);
  }
  for (const cmd of ['pnpm test', 'npm run build', 'cargo build --release', 'pytest -x tests/', 'sleep 120 && gh run view 42', 'gh run watch 1234', 'gh pr checks 12 --watch', 'pnpm vite build', 'make -j8', 'vitest run', 'python train.py --epochs 40']) {
    assert.ok(!isLongLived(cmd), cmd);
  }
});

test('Claude Code: background work in words', () => {
  assert.equal(backgroundLabel([{ kind: 'agent' }, { kind: 'agent' }]), '2 background agents');
  assert.equal(backgroundLabel([{ kind: 'workflow' }]), '1 workflow');
  assert.equal(backgroundLabel([{ kind: 'agent' }, { kind: 'agent' }, { kind: 'workflow' }]), '2 background agents and 1 workflow');
  assert.equal(backgroundLabel([{ kind: 'command' }, { kind: 'command' }]), '2 background commands');
  assert.equal(backgroundLabel([{ kind: 'agent' }, { kind: 'command' }, { kind: 'monitor' }]), '1 background agent, 1 command and 1 monitor');
  assert.equal(backgroundLabel([{ kind: 'monitor' }]), '1 monitor');
});

test('Claude Code: the plugin counts background agents exactly, a stop from the task list too', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-10-30T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  const launched = (agentId: string) => ({ isAsync: true, status: 'async_launched', agentId, description: `Task ${agentId}`, prompt: '…', outputFile: '' });
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Split the migration in two' } },
    ...assistant(clock, 1_000, 'a', [
      { type: 'tool_use', id: 'tu_1', name: 'Agent', input: { description: 'Task a1', prompt: '…', run_in_background: true } },
      { type: 'tool_use', id: 'tu_2', name: 'Agent', input: { description: 'Task a2', prompt: '…', run_in_background: true } },
    ], 'tool_use'),
    toolResult(clock, 2_000, 'tu_1', 'Async agent launched successfully.', launched('a1')),
    toolResult(clock, 2_001, 'tu_2', 'Async agent launched successfully.', launched('a2')),
    ...assistant(clock, 3_000, 'b', [{ type: 'text', text: 'Both halves are running.' }], 'end_turn'),
  ]);
  const beat = path.join(home, '.kvali', 'live', 'claude-code', `${SID}.mod.json`);
  const write = (body: Record<string, unknown>) => writeText(beat, JSON.stringify({ v: 1, agent: 'claude-code', sessionId: SID, ...body }));
  clock.advance(10_000);
  write({ at: clock.t, phase: 'running', since: clock.t - 7_000, label: '2 background agents', background: 2 });
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.pulse?.label, '2 background agents');

  // Both stopped from Claude Code's task list: no notification, the plugin's count says so.
  clock.advance(60_000);
  write({ at: clock.t, phase: 'done', since: clock.t - 67_000, background: 0 });
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.activity, undefined);
});

test("Claude Code: a subagent's own plan stays out of the session's, also from the shared task list", async () => {
  const home = tmpHome();
  const clock = new Clock('2026-11-10T19:00:00.000Z');
  const dir = path.join(home, '.claude', 'projects', '-work-shop');
  const created = (offset: number, n: number, subject: string) => [
    ...assistant(clock, offset, `c${n}`, [{ type: 'tool_use', id: `tc${n}`, name: 'TaskCreate', input: { subject, description: subject } }], 'tool_use'),
    toolResult(clock, offset + 10, `tc${n}`, `Task #${n} created successfully: ${subject}`, { task: { id: String(n), subject } }),
  ];
  writeJsonl(path.join(dir, `${SID}.jsonl`), [
    { ...base(clock, 0), type: 'user', message: { role: 'user', content: 'Draw the cards' } },
    ...created(1_000, 1, 'Read the repo'),
    ...created(2_000, 2, 'Draw the cards'),
    ...assistant(clock, 3_000, 'u2', [{ type: 'tool_use', id: 'tu2', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }], 'tool_use'),
    toolResult(clock, 3_010, 'tu2', 'Updated task #1 status'),
    ...assistant(clock, 4_000, 'ag', [{ type: 'tool_use', id: 'tu_ag', name: 'Task', input: { description: 'Draw', subagent_type: 'general-purpose' } }], 'tool_use'),
  ]);
  // The subagent makes a task of its own, and the engine keeps it in the session's list.
  writeJsonl(path.join(dir, SID, 'subagents', 'agent-x1.jsonl'), [
    ...assistant(clock, 5_000, 's1', [{ type: 'tool_use', id: 'sc3', name: 'TaskCreate', input: { subject: 'Export the cover', description: 'x' } }], 'tool_use'),
    toolResult(clock, 5_010, 'sc3', 'Task #3 created successfully: Export the cover', { task: { id: '3', subject: 'Export the cover' } }),
  ]);
  const taskDir = path.join(home, '.claude', 'tasks', SID);
  writeText(path.join(taskDir, '1.json'), JSON.stringify({ id: '1', subject: 'Read the repo', status: 'completed', blocks: [], blockedBy: [] }));
  writeText(path.join(taskDir, '2.json'), JSON.stringify({ id: '2', subject: 'Draw the cards', status: 'in_progress', blocks: [], blockedBy: [] }));
  writeText(path.join(taskDir, '3.json'), JSON.stringify({ id: '3', subject: 'Export the cover', status: 'completed', blocks: [], blockedBy: [] }));
  clock.advance(6_000);
  const s = await only(engineFor(new ClaudeCodeAdapter(), home, clock));
  assert.deepEqual(s.tasks.map((t) => t.title), ['Read the repo', 'Draw the cards']);
  assert.deepEqual(progressOf(s.tasks), { done: 1, inProgress: 1, total: 2, percent: 50 });
});

test('Claude Code: a turn that ends with no last words still ends, by its own record or the plugin\'s', async () => {
  const home = tmpHome();
  const dir = path.join(home, '.claude', 'projects', '-work-shop');
  // The model edits a file and ends its turn with nothing to say: no last message is written.
  const turn = (clock: Clock) => [
    { ...base(clock, 0), type: 'user', message: { role: 'user', content: 'Build the concept page' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'tool_use', id: 'tu_1', name: 'Edit', input: { file_path: '/work/shop/index.html', old_string: 'a', new_string: 'b' } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_1', 'The file has been updated.'),
  ];

  // Claude Code records the turn's end itself.
  for (const marker of [{ subtype: 'turn_duration', durationMs: 2_000, messageCount: 3 }, { subtype: 'stop_hook_summary', hookCount: 1, preventedContinuation: false }]) {
    const clock = new Clock('2026-11-11T02:00:00.000Z');
    const file = path.join(dir, `${SID}.jsonl`);
    writeJsonl(file, [...turn(clock), { ...base(clock, 3_000), type: 'system', level: 'suggestion', ...marker }]);
    clock.advance(10 * 60_000);
    const s = await only(engineFor(new ClaudeCodeAdapter(), home, clock));
    assert.equal(s.status, 'idle', marker.subtype);
  }

  // Without such a record, the plugin's heartbeat says the turn ended and nothing came after.
  const clock = new Clock('2026-11-11T02:00:00.000Z');
  writeJsonl(path.join(dir, `${SID}.jsonl`), turn(clock));
  const beat = path.join(home, '.kvali', 'live', 'claude-code', `${SID}.mod.json`);
  writeText(beat, JSON.stringify({ v: 1, agent: 'claude-code', sessionId: SID, at: clock.t + 2_500, phase: 'done', since: clock.t + 2_500 }));
  clock.advance(10_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  assert.equal((await only(engine)).status, 'working', 'right after the end, the transcript still has its say');
  clock.advance(10 * 60_000);
  const s = await only(engine);
  assert.equal(s.status, 'idle', 'not "working, no output for 10 minutes"');
});

test('Claude Code: a notification that sets nothing going leaves the session idle', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-11-11T02:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', message: { role: 'user', content: 'Serve it and check it' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'text', text: 'Checked.' }], 'end_turn'),
    // A background command ends after the turn did; Claude Code shows it, and the model may not answer.
    { ...base(clock, 60_000), type: 'user', message: { role: 'user', content: '<task-notification><task-id>b1</task-id><status>failed</status><summary>Background command "Serve the page" failed with exit code 144</summary></task-notification>' } },
  ]);
  clock.advance(90_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  assert.equal((await only(engine)).status, 'working', 'the model may be answering it');
  clock.advance(3 * 60_000);
  assert.equal((await only(engine)).status, 'idle', 'no answer came: it was only shown');
});

test('Claude Code: an API error it retries is trouble, not an error, and every error reads as words', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-11-11T09:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  // What Claude Code writes when a request fails and will be tried again: the API's error as an object.
  const apiError = { status: 529, headers: {}, requestID: 'req_1', error: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } };
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', message: { role: 'user', content: 'Write the collections' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'pnpm build', description: 'Build' } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_1', 'ok'),
    { ...base(clock, 3_000), type: 'system', subtype: 'api_error', level: 'error', error: apiError, retryInMs: 5_000, retryAttempt: 2, maxRetries: 10 },
  ]);
  clock.advance(5_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.status, 'working', 'a retry, not the end of the turn');
  assert.deepEqual(s.trouble && { message: s.trouble.message, attempt: s.trouble.attempt, max: s.trouble.maxAttempts }, { message: 'Overloaded (529)', attempt: 2, max: 10 });

  // An error with no retry ends the turn, in words.
  appendJsonl(file, [{ ...base(clock, 0), type: 'system', subtype: 'api_error', level: 'error', error: apiError }]);
  clock.advance(1_000);
  s = await only(engine);
  assert.equal(s.status, 'error');
  assert.equal(s.statusDetail, 'Overloaded (529)');
  assert.ok(!JSON.stringify(s).includes('[object Object]'));

  // The model works again (the plugin's heartbeat says so, newer than the error): working.
  const beat = path.join(home, '.kvali', 'live', 'claude-code', `${SID}.mod.json`);
  writeText(beat, JSON.stringify({ v: 1, agent: 'claude-code', sessionId: SID, at: clock.t, phase: 'thinking', since: clock.t - 500 }));
  s = await only(engine);
  assert.equal(s.status, 'working');
});

test('Claude Code: a compaction is no prompt, after /compact or in the middle of a turn', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-11-11T12:53:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  const summary = (offset: number) => ({
    ...base(clock, offset),
    type: 'user',
    isCompactSummary: true,
    isVisibleInTranscriptOnly: true,
    message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.' },
  });
  // The agent finished, then the person ran /compact: Claude Code writes the summary as a user message.
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Fix the scroll behaviour' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'text', text: 'The changes are ready.' }], 'end_turn'),
    { ...base(clock, 60_000), type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>' } },
    { ...base(clock, 90_000), type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info' },
    summary(90_100),
    { ...base(clock, 90_200), type: 'user', message: { role: 'user', content: '<local-command-stdout>Compacted</local-command-stdout>' } },
  ]);
  clock.advance(22 * 60_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.status, 'idle', 'not "Working, 0 steps, no output for 22 minutes"');
  assert.equal(s.title, 'Fix the scroll behaviour', 'the summary is not the session\'s first prompt');

  // The context filled up mid-turn: the turn goes on through the summary.
  appendJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Now the header' } },
    ...assistant(clock, 1_000, 'b', [{ type: 'tool_use', id: 'tu_h', name: 'Read', input: { file_path: '/work/shop/header.tsx' } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_h', 'ok'),
    { ...base(clock, 3_000), type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info' },
    summary(3_100),
    ...assistant(clock, 4_000, 'c', [{ type: 'tool_use', id: 'tu_e', name: 'Edit', input: { file_path: '/work/shop/header.tsx', old_string: 'a', new_string: 'b' } }], 'tool_use'),
  ]);
  clock.advance(5_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.turn?.steps, 2, 'one turn, both of its steps');
});

test('Claude Code: a turn stopped by a plan limit says when it resets, and clears when Claude works again', async () => {
  const home = tmpHome();
  // 18:20 in Tbilisi (UTC+4): the 5-hour limit resets at 19:00 there.
  const clock = new Clock('2026-11-27T14:20:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  const limitText = "You've hit your 5-hour limit · resets 7pm (Asia/Tbilisi)";
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Adapt the site for phones' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'pnpm test', description: 'Run the tests' } }], 'tool_use'),
    toolResult(clock, 2_000, 'tu_1', 'ok'),
    // What Claude Code writes in the model's place: its own words, no details beside them.
    {
      ...base(clock, 3_000),
      type: 'assistant',
      isApiErrorMessage: true,
      error: 'rate_limit',
      message: { id: 'msg_lim', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: limitText }], stop_reason: 'stop_sequence', usage: { input_tokens: 0, output_tokens: 0 } },
    },
  ]);
  clock.advance(10 * 60_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  const resetsAt = Date.parse('2026-11-27T15:00:00.000Z');
  assert.equal(s.status, 'idle', 'a limit is no error');
  assert.deepEqual(s.limitStop && { limit: s.limitStop.limit, resetsAt: s.limitStop.resetsAt }, { limit: '5-hour limit', resetsAt });
  assert.match(s.statusDetail ?? '', /^Stopped at the 5-hour limit · resets at /);

  // After the reset the card says so, and still offers to continue.
  clock.advance(60 * 60_000);
  s = await only(engine);
  assert.match(s.statusDetail ?? '', /^Stopped at the 5-hour limit · it reset at /);
  assert.ok(s.limitStop);

  // The person writes again (or Claude Code continues by itself): the stop is over.
  appendJsonl(file, [{ ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Continue where you left off.' } }]);
  clock.advance(1_000);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.limitStop, undefined);
  assert.equal(s.statusDetail, undefined);
});

test('Claude Code: the limit details beside the message win over its words; other API errors stay errors', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-11-27T10:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  writeJsonl(file, [
    { ...base(clock, 0), type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Plan the release' } },
    {
      ...base(clock, 1_000),
      type: 'assistant',
      isApiErrorMessage: true,
      error: 'rate_limit',
      apiError: 'usage_limit_reached',
      apiErrorParams: { rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_overage_included', resetsAt: 1_796_000_000 } },
      message: { id: 'msg_f', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've reached your Fable limit." }], usage: { input_tokens: 0, output_tokens: 0 } },
    },
  ]);
  clock.advance(1_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.deepEqual(s.limitStop && { limit: s.limitStop.limit, resetsAt: s.limitStop.resetsAt }, { limit: 'Fable limit', resetsAt: 1_796_000_000_000 });

  // The model answers again (a model with its own limit): the stop is over, even with no new prompt.
  appendJsonl(file, assistant(clock, 0, 'b', [{ type: 'text', text: 'Back at it.' }], 'end_turn'));
  clock.advance(1_000);
  s = await only(engine);
  assert.equal(s.limitStop, undefined);

  // A server error is still an error.
  appendJsonl(file, [
    {
      ...base(clock, 0),
      type: 'assistant',
      isApiErrorMessage: true,
      message: { id: 'msg_e', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 500 Internal server error' }], usage: { input_tokens: 0, output_tokens: 0 } },
    },
  ]);
  clock.advance(1_000);
  s = await only(engine);
  assert.equal(s.status, 'error');
  assert.equal(s.limitStop, undefined);
});

test('Claude Code: a session of the editor panel that a terminal took up since still opens in the panel', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-11-27T16:00:00.000Z');
  const file = path.join(home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
  writeJsonl(file, [
    { ...base(clock, 0), entrypoint: 'claude-vscode', type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Adapt the site for phones' } },
    ...assistant(clock, 1_000, 'a', [{ type: 'text', text: 'Done.' }], 'end_turn').map((r) => ({ ...r, entrypoint: 'claude-vscode' })),
  ]);
  clock.advance(1_000);
  const engine = engineFor(new ClaudeCodeAdapter(), home, clock);
  let s = await only(engine);
  assert.equal(s.host, 'editor');
  assert.equal(s.ranInEditor, true);

  // `claude --resume` in a terminal writes on in the same file.
  appendJsonl(file, [{ ...base(clock, 0), entrypoint: 'cli', type: 'system', subtype: 'informational', content: 'Resumed', level: 'info' }]);
  clock.advance(1_000);
  s = await only(engine);
  assert.equal(s.host, 'terminal', 'Go to agent looks for the terminal');
  assert.equal(s.ranInEditor, true, 'Resume and Continue may still open it in the panel');
});

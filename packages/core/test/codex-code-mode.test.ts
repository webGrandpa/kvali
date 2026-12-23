/** Codex 0.180 with a model that calls its tools from scripts, and with subagents: records as the real one writes them. */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CodexAdapter, codexLimitStop } from '../src/adapters/codex.ts';
import { normalizeHookPayload } from '../src/hooks/hub.ts';
import { sessionTokens, sessionTodayTokens } from '../src/format.ts';
import { formatPush } from '../src/phone.ts';
import type { AgentSession } from '../src/model.ts';
import { appendJsonl, Clock, engineFor, only, tmpHome, writeJsonl } from './helpers.ts';

const ROOT = '01a2a2ed-bf5f-7fb3-a5cb-da499120ef18';
const HELPER = '01a2a2ed-e263-78f0-abcb-e36d2b67a032';

function setup(id = ROOT) {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const start = clock.t;
  const d = new Date(start);
  const dir = path.join(home, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  const liveDir = path.join(home, '.kvali', 'live');
  mkdirSync(path.join(liveDir, 'codex'), { recursive: true });
  /** A record `s` seconds after the start. */
  const at = (s: number, type: string, payload: unknown) => ({ timestamp: new Date(start + s * 1000).toISOString(), type, payload });
  return {
    clock,
    at,
    file: (thread: string) => path.join(dir, `rollout-2026-12-23T10-00-00-${thread}.jsonl`),
    meta: (s: number, more: object = {}) => at(s, 'session_meta', { session_id: id, id, cwd: '/work/api', originator: 'codex-tui', cli_version: '0.180.0', source: 'vscode', thread_source: 'user', history_mode: 'paginated', ...more }),
    begin: (s: number) => at(s, 'event_msg', { type: 'task_started', turn_id: 't' }),
    end: (s: number, error?: object) => at(s, 'event_msg', { type: 'task_complete', turn_id: 't', last_agent_message: error ? null : 'Done.', ...(error && { error }) }),
    prompt: (s: number, text: string) => at(s, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }),
    script: (s: number, call: string, input: string) => at(s, 'response_item', { type: 'custom_tool_call', status: 'completed', call_id: call, name: 'exec', namespace: 'functions', input }),
    said: (s: number, call: string, ...text: string[]) => at(s, 'response_item', { type: 'custom_tool_call_output', call_id: call, output: text.length === 1 ? text[0] : text.map((t) => ({ type: 'input_text', text: t })) }),
    call: (s: number, id2: string, name: string, args: object, namespace = 'functions') => at(s, 'response_item', { type: 'function_call', name, namespace, arguments: JSON.stringify(args), call_id: id2 }),
    result: (s: number, id2: string, output: string) => at(s, 'response_item', { type: 'function_call_output', call_id: id2, output }),
    tokens: (s: number, total: number, last: number) =>
      at(s, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 0, total_tokens: total }, last_token_usage: { input_tokens: last, cached_input_tokens: 0, output_tokens: 0, total_tokens: last } } }),
    hook: (thread: string, s: number, body: object, suffix = '') => {
      const ev = normalizeHookPayload('codex', { session_id: id, cwd: '/work/api', ...body }, start + s * 1000);
      assert.ok(ev);
      writeFileSync(path.join(liveDir, 'codex', `${thread}${suffix}.json`), JSON.stringify(ev));
    },
    /** The clock at `s` seconds after the start. */
    until: (s: number) => {
      clock.t = start + s * 1000;
    },
    engine: (more = {}) => engineFor(new CodexAdapter(), home, clock, { liveDir, processes: async () => [], ...more }),
  };
}

const plan = (...states: string[]) => `await tools.update_plan({ plan: [${states.map((s, i) => `{ step: "Step ${i + 1}", status: "${s}" }`).join(', ')}] });`;
const marks = (s: AgentSession): string => s.tasks.map((t) => ({ completed: 'x', in_progress: '/', pending: '.', cancelled: '-', blocked: '!' })[t.status]).join('');

test('Codex in code mode: the plan a script sets, now and at its end', async () => {
  const x = setup();
  const f = x.file(ROOT);
  writeJsonl(f, [x.meta(0), x.begin(1), x.prompt(1, 'Fix the parser'), x.script(2, 'c1', `const r = ${plan('in_progress', 'pending')}\ntext(r);`)]);
  x.until(3);
  const engine = x.engine();
  let s = await only(engine);
  assert.equal(marks(s), '/.');
  assert.equal(s.activity?.label, 'Updating plan');
  assert.equal(s.recent?.length, 0, 'keeping the plan is no step of the work');

  // The script that does the work moves the plan on at its end: not before it got there.
  appendJsonl(f, [x.said(3, 'c1', 'Script completed\nWall time 0.0 seconds\nOutput:\n', '{}'), x.script(4, 'c2', `${plan('in_progress', 'pending')}\nconst r = await tools.exec_command({ cmd: "pnpm test" });\n${plan('completed', 'in_progress')}\ntext(r);`)]);
  x.until(5);
  s = await only(engine);
  assert.equal(marks(s), '/.');
  assert.equal(s.activity?.detail, 'pnpm test');
  // It takes long, so it goes on as a cell the model waits for: still the same command.
  appendJsonl(f, [x.said(10, 'c2', 'Script running with cell ID g3:1\nWall time 10.0 seconds\nOutput:\n'), x.call(11, 'w1', 'wait', { cell_id: 'g3:1', yield_time_ms: 30_000 })]);
  x.until(12);
  s = await only(engine);
  assert.equal(marks(s), '/.');
  assert.equal(s.activity?.detail, 'pnpm test');
  assert.equal(s.activity?.startedAt, Date.parse('2026-12-23T10:00:04.000Z'));
  appendJsonl(f, [x.result(41, 'w1', 'Script running with cell ID g3:1\nWall time 30.0 seconds\nOutput:\n'), x.call(42, 'w2', 'wait', { cell_id: 'g3:1' }), x.result(50, 'w2', 'Script completed\nWall time 45.0 seconds\nOutput:\nok')]);
  x.until(51);
  assert.equal(marks(await only(engine)), 'x/');

  // One that failed on its way did not get to its end.
  appendJsonl(f, [x.script(52, 'c3', `${plan('completed', 'in_progress')} await tools.nope(); ${plan('completed', 'completed')}`), x.said(53, 'c3', 'Script failed\nWall time 0.0 seconds\nOutput:\n', 'Script error:\nTypeError: tools.nope is not a function')]);
  x.until(54);
  assert.equal(marks(await only(engine)), 'x/');
});

test('Codex in code mode: a plan the script works out is told by the hook, and a subagent\'s is not the session\'s', async () => {
  const x = setup();
  const f = x.file(ROOT);
  const mapped = 'const s = ["Read", "Write"]; const set = (n) => tools.update_plan({ plan: s.map((step, i) => ({ step, status: i < n ? "completed" : "pending" })) }); await set(0); await set(2);';
  writeJsonl(f, [x.meta(0), x.begin(1), x.prompt(1, 'Go'), x.script(2, 'c1', plan('in_progress', 'pending')), x.said(3, 'c1', 'Script completed\n'), x.script(4, 'c2', mapped)]);
  x.until(5);
  const engine = x.engine();
  assert.equal(marks(await only(engine)), '/.', 'the last plan it could read');
  const told = (status: string) => ({ hook_event_name: 'PostToolUse', tool_name: 'update_plan', tool_input: { explanation: 'secret', plan: [{ step: 'Read', status }, { step: 'Write', status }] } });
  x.hook(ROOT, 6, told('completed'), '.plan');
  x.until(7);
  let s = await only(engine);
  assert.deepEqual(s.tasks.map((t) => [t.title, t.status]), [['Read', 'completed'], ['Write', 'completed']]);
  // What the file says later is newer.
  appendJsonl(f, [x.said(8, 'c2', 'Script completed\n'), x.script(9, 'c3', plan('completed', 'in_progress', 'pending'))]);
  x.until(10);
  s = await only(engine);
  assert.equal(marks(s), 'x/.');

  // The event itself: whose it is, the steps, and nothing else of the call.
  const ev = normalizeHookPayload('codex', { session_id: ROOT, agent_id: HELPER, ...told('pending') }, 1);
  assert.deepEqual(ev, {
    sessionId: ROOT,
    event: 'PostToolUse',
    agentId: HELPER,
    plan: [{ step: 'Read', status: 'pending' }, { step: 'Write', status: 'pending' }],
    notificationType: undefined,
    message: undefined,
    toolName: 'update_plan',
    cwd: undefined,
    transcriptPath: undefined,
    at: 1,
  });
  assert.equal(normalizeHookPayload('codex', { session_id: ROOT, agent_id: '../../x' }, 1), undefined);
  assert.equal(normalizeHookPayload('codex', { session_id: ROOT, hook_event_name: 'PreToolUse', tool_name: 'update_plan', tool_input: { plan: [] } }, 1)?.plan, undefined);
});

test('Codex: a question on the screen, a plan to review, an error and a usage limit', async () => {
  const x = setup();
  const f = x.file(ROOT);
  writeJsonl(f, [x.meta(0), x.begin(1), x.prompt(1, 'Plan it'), x.call(2, 'q', 'request_user_input', { questions: [{ question: 'Which database?' }] })]);
  x.until(3);
  const engine = x.engine();
  let s = await only(engine);
  assert.deepEqual([s.status, s.statusDetail], ['waiting', 'Asked you a question']);
  appendJsonl(f, [x.result(20, 'q', '{"answers":{}}')]);
  x.until(21);
  assert.equal((await only(engine)).status, 'working');
  // Plan mode ends the turn with a plan to accept.
  appendJsonl(f, [x.at(22, 'event_msg', { type: 'item_completed', item: { type: 'Plan', id: 'p', text: '# Plan' } }), x.end(22)]);
  x.until(23);
  s = await only(engine);
  assert.deepEqual([s.status, s.statusDetail], ['idle', 'Plan ready for your review']);

  // The turn's end names its error; there is no record of its own for it any more.
  appendJsonl(f, [x.begin(30), x.end(31, { message: '{"error": {"type": "invalid_request_error", "message": "The model is not available"}}', codex_error_info: 'other' })]);
  x.until(32);
  s = await only(engine);
  assert.deepEqual([s.status, s.statusDetail, s.limitStop], ['error', 'The model is not available', undefined]);

  const at = new Date(Date.parse('2026-12-23T10:00:41.000Z'));
  const reset = new Date(at.getTime() + 3_600_000);
  const clockText = reset.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const day = reset.toDateString() === at.toDateString() ? '' : `${reset.toLocaleDateString('en-US', { month: 'short' })} ${reset.getDate()}th, ${reset.getFullYear()} `;
  appendJsonl(f, [x.begin(40), x.end(41, { message: `You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at ${day}${clockText}.`, codex_error_info: 'usage_limit_exceeded' })]);
  x.until(42);
  s = await only(engine);
  assert.equal(s.status, 'idle', 'it can go on: no failure of its own');
  assert.match(s.statusDetail ?? '', /^Stopped at the usage limit · resets at /);
  assert.equal(s.limitStop?.resetsAt, Math.floor(reset.getTime() / 60_000) * 60_000);
  assert.equal(formatPush('finished', s, true, { now: x.clock.t }).title, 'Codex stopped at the usage limit · api');
  appendJsonl(f, [x.begin(50)]);
  x.until(51);
  assert.equal((await only(engine)).limitStop, undefined);
});

test('Codex: while it waits for a command that goes on, the card shows that command', async () => {
  const x = setup();
  const f = x.file(ROOT);
  writeJsonl(f, [
    x.meta(0),
    x.begin(1),
    x.prompt(1, 'Test it'),
    x.call(2, 'c1', 'exec_command', { cmd: 'pnpm e2e' }),
    x.result(12, 'c1', 'Wall time: 10.0 seconds\nProcess running with session ID 4021\nOutput:\n'),
    x.call(13, 'c2', 'write_stdin', { session_id: 4021, chars: '' }),
  ]);
  x.until(14);
  const engine = x.engine();
  let s = await only(engine);
  assert.equal(s.activity?.detail, 'pnpm e2e');
  // The same from scripts, which get the id in the result's data.
  appendJsonl(f, [
    x.result(20, 'c2', 'Process exited with code 0\nOutput:\nok'),
    x.script(21, 'c3', 'text(await tools.exec_command({ cmd: "pnpm build", yield_time_ms: 1000 }))'),
    x.said(22, 'c3', 'Script completed\n', '{"chunk_id":"a","session_id":77,"output":"\\"session_id\\":5"}'),
    x.script(23, 'c4', 'text(await tools.write_stdin({ session_id: 77, chars: "" }))'),
  ]);
  x.until(24);
  s = await only(engine);
  assert.equal(s.activity?.detail, 'pnpm build');
  // A turn stopped halfway leaves nothing running on the card.
  appendJsonl(f, [x.at(25, 'event_msg', { type: 'turn_aborted', reason: 'interrupted' }), x.begin(30)]);
  x.until(31);
  s = await only(engine);
  assert.ok(s.recent?.every((a) => a.endedAt !== undefined));
});

test('codexLimitStop names the window that is full, and reads another day', () => {
  const at = new Date(2026, 11, 23, 16, 0).getTime();
  const e = (message: string) => ({ message, codex_error_info: 'usage_limit_exceeded' });
  const full = [{ label: '5h', usedPercent: 40, resetsAt: at + 1 }, { label: 'Weekly', usedPercent: 100, resetsAt: at + 5 }];
  assert.deepEqual(codexLimitStop(e('You’ve hit your usage limit. Try again at Dec 24th, 2026 9:05 AM.'), full, at), { at, limit: 'weekly limit', resetsAt: new Date(2026, 11, 24, 9, 5).getTime() });
  assert.deepEqual(codexLimitStop(e('You’ve hit your usage limit. Try again at 12:30 AM.'), undefined, at)?.resetsAt, new Date(2026, 11, 23, 0, 30).getTime());
  assert.deepEqual(codexLimitStop(e('You’ve hit your usage limit. Try again later.'), full, at)?.resetsAt, at + 5);
  assert.equal(codexLimitStop({ message: 'Try again at 9:05 AM.', codex_error_info: 'rate_limit_exceeded' }, full, at), undefined);
});

test('Codex in code mode: the same command failing again and again is a loop, and its error is in the command\'s record', async () => {
  const x = setup();
  const f = x.file(ROOT);
  const rows: unknown[] = [x.meta(0), x.begin(1), x.prompt(1, 'Fix it')];
  for (let i = 0; i < 4; i += 1) {
    const s = 10 + i * 10;
    rows.push(x.script(s, `c${i}`, 'const r = await tools.exec_command({ cmd: "pnpm lint" });\ntext(r.output);'));
    rows.push(x.at(s + 5, 'event_msg', { type: 'item_completed', item: { type: 'CommandExecution', command: ['/bin/bash', '-lc', 'pnpm lint'], status: 'failed', exit_code: 1, aggregated_output: 'Missing semicolon' } }));
    rows.push(x.said(s + 6, `c${i}`, 'Script completed\nWall time 5.0 seconds\nOutput:\n', 'Missing semicolon'));
  }
  writeJsonl(f, rows);
  x.until(50);
  const s = await only(x.engine());
  assert.deepEqual([s.loop?.count, s.loop?.sameError, s.loop?.detail], [4, true, 'pnpm lint']);
});

test('Codex: a subagent\'s prompt, work and tokens are the session\'s; its file is no session', async () => {
  const x = setup();
  const [root, helper] = [x.file(ROOT), x.file(HELPER)];
  writeJsonl(root, [
    x.meta(0),
    x.begin(1),
    x.prompt(1, 'Ship it'),
    x.script(2, 'c1', plan('in_progress', 'pending')),
    x.said(2, 'c1', 'Script completed\n'),
    x.call(3, 's', 'spawn_agent', { task_name: 'helper', fork_turns: 'all' }, 'collaboration'),
    x.result(3, 's', '{"task_name":"/root/helper"}'),
    x.tokens(3, 1_000, 1_000),
    x.call(4, 'w', 'wait_agent', { timeout_ms: 3_600_000 }, 'collaboration'),
  ]);
  // Its file begins with what it is, and goes on with a copy of the session it was forked from.
  writeJsonl(helper, [
    x.meta(3, { id: HELPER, forked_from_id: ROOT, parent_thread_id: ROOT, source: { subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1, agent_path: '/root/helper' } } }, thread_source: 'subagent' }),
    x.meta(3),
    x.begin(3),
    x.script(3, 'c1', plan('in_progress', 'pending')),
    x.at(3, 'event_msg', { type: 'turn_aborted', reason: 'interrupted' }),
    x.begin(3),
    x.script(5, 'h1', 'const r = await tools.exec_command({ cmd: "pnpm publish", sandbox_permissions: "require_escalated" }); text(r);'),
    x.tokens(5, 500, 500),
  ]);
  x.until(6);
  let processes: { args: string; ageMs: number }[] = [];
  const engine = x.engine({ processes: async () => processes });
  let s = await only(engine);
  assert.equal(s.id, ROOT);
  assert.deepEqual([s.status, s.activity?.label, s.activeSubagents], ['working', 'Waiting for subagents', 1]);
  assert.equal(sessionTokens(s), 1_500);
  assert.equal(sessionTodayTokens(s, x.clock.t), 1_500);

  // The hook names the subagent: the session waits for you, until the subagent's own command runs.
  x.hook(HELPER, 6, { agent_id: HELPER, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'pnpm publish' } });
  x.until(8);
  s = await only(engine);
  assert.deepEqual([s.status, s.statusDetail, s.activity?.detail], ['waiting', 'Needs approval: Shell', 'pnpm publish']);
  processes = [{ args: '/bin/bash -lc pnpm publish', ageMs: 1_000 }];
  x.until(12);
  assert.equal((await only(engine)).status, 'working', 'the session still waits for the subagent, not for you');

  // The session's own turn may end first: the work goes on.
  appendJsonl(root, [x.result(13, 'w', '{"message":"Wait timed out."}'), x.end(14)]);
  x.until(15);
  s = await only(engine);
  assert.deepEqual([s.status, s.activeSubagents], ['working', 1]);
  assert.equal(marks(s), '/.');
  appendJsonl(helper, [x.said(20, 'h1', 'Script completed\n'), x.end(21)]);
  x.until(22);
  s = await only(engine);
  assert.deepEqual([s.status, s.activeSubagents, sessionTokens(s)], ['idle', undefined, 1_500]);
});

test('Codex: a thread forked from another counts its own tokens only', async () => {
  const x = setup();
  writeJsonl(x.file(ROOT), [x.meta(0, { forked_from_id: HELPER }), x.meta(0, { id: HELPER, session_id: HELPER }), x.begin(1), x.prompt(1, 'Another way'), x.tokens(2, 5_300, 300), x.tokens(4, 6_000, 700), x.end(5)]);
  x.until(6);
  const s = await only(x.engine());
  assert.equal(s.id, ROOT, 'the thread it came from is named after it');
  assert.equal(sessionTokens(s), 1_000);
  assert.equal(sessionTodayTokens(s, x.clock.t), 1_000);

  // Older versions (0.130) copied the other thread's records in, its counts too.
  const y = setup();
  writeJsonl(y.file(ROOT), [
    y.meta(0, { forked_from_id: HELPER, cli_version: '0.130.0' }),
    y.meta(0, { id: HELPER, session_id: HELPER }),
    y.begin(0.01),
    y.prompt(0.01, 'One way'),
    y.tokens(0.01, 300, 300),
    y.tokens(0.02, 5_300, 5_000),
    y.end(0.02),
    y.begin(30),
    y.prompt(30, 'Another way'),
    y.tokens(31, 5_300, 5_000),
    y.tokens(33, 6_000, 700),
    y.end(34),
  ]);
  y.until(35);
  const old = await only(y.engine());
  assert.deepEqual([old.id, sessionTokens(old), sessionTodayTokens(old, y.clock.t)], [ROOT, 700, 700]);
});

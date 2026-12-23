import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { GeminiCliAdapter } from '../src/adapters/gemini-cli.ts';
import { approvalHookStatus, codexHooksPath, geminiSettingsPath, installApprovalHook, removeApprovalHook } from '../src/hooks/approvals.ts';
import { readKvaliState } from '../src/hooks/claude-plugin.ts';
import { HookHub, normalizeHookPayload } from '../src/hooks/hub.ts';
import { applySetup, detectAgents, detectedLabels, extrasFor, extrasQuestion, removeSetup, setupChanges, turnOnPlanTool } from '../src/setup.ts';
import { planToolsOff } from '../src/hooks/plan-tools.ts';
import type { RunningProcess } from '../src/util/running.ts';
import { Clock, appendJsonl, engineFor, only, tmpHome, writeJsonl, writeText } from './helpers.ts';

const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));

test('Approval hooks: added beside your own, left alone when current, taken out again', async () => {
  const home = tmpHome();
  const codex = codexHooksPath(home);
  const mine = { description: 'mine', hooks: { PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './ask.sh' }] }], Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
  writeText(codex, JSON.stringify(mine));
  assert.equal(await approvalHookStatus('codex', home), 'not-installed');
  assert.equal((await installApprovalHook('codex', home)).changed, true);
  assert.equal(await approvalHookStatus('codex', home), 'installed');
  assert.equal(statSync(`${codex}.kvali-backup`).mode & 0o777, 0o600);
  const groups = json(codex).hooks.PermissionRequest;
  assert.equal(groups.length, 2);
  // The plan its newer models set from a script is only told by a hook.
  assert.deepEqual(json(codex).hooks.PostToolUse.map((g: any) => [g.matcher, g.hooks.length]), [['^update_plan$', 1]]);
  const h = groups[1].hooks[0];
  assert.match(h.command, /curl .*127\.0\.0\.1:47821\/v1\/events\/codex \|\| true$/);
  assert.match(h.commandWindows, /^curl\.exe .*exit \/b 0$/);
  const at = statSync(codex).mtimeMs;
  assert.equal((await installApprovalHook('codex', home)).changed, false, 'Codex would ask to trust it again');
  assert.equal(statSync(codex).mtimeMs, at);
  // Another port: the same hook, brought up to date, not a second one.
  assert.equal(await approvalHookStatus('codex', home, {}, 50_000), 'outdated');
  await installApprovalHook('codex', home, {}, 50_000);
  assert.equal(json(codex).hooks.PermissionRequest.length, 2);
  await removeApprovalHook('codex', home);
  assert.deepEqual(json(codex), mine);
  assert.equal(existsSync(`${codex}.kvali-backup`), false);
  assert.equal((await removeApprovalHook('codex', home)).changed, false);

  // A hooks file that is Kvali's alone goes with it.
  const other = tmpHome();
  await installApprovalHook('codex', other);
  await removeApprovalHook('codex', other);
  assert.equal(existsSync(codexHooksPath(other)), false);

  // Gemini CLI's settings: kept, and never overwritten when they hold comments.
  const gemini = geminiSettingsPath(home);
  writeText(gemini, '{ "theme": "Dracula" }');
  await installApprovalHook('gemini-cli', home, {}, 47_821, 'linux');
  assert.equal(json(gemini).theme, 'Dracula');
  assert.match(json(gemini).hooks.Notification[0].hooks[0].command, /\/v1\/events\/gemini-cli \|\| true$/);
  assert.equal(await approvalHookStatus('gemini-cli', home, {}, 47_821, 'win32'), 'outdated', 'PowerShell needs its own form');
  await removeApprovalHook('gemini-cli', home);
  assert.deepEqual(json(gemini), { theme: 'Dracula' });
  const commented = '{\n  // my theme\n  "theme": "Dracula"\n}\n';
  writeText(gemini, commented);
  await assert.rejects(installApprovalHook('gemini-cli', home), /not plain JSON/);
  assert.equal(readFileSync(gemini, 'utf8'), commented);
});

test('Setup: what goes into other agents\' settings comes with your consent, stays current, and leaves with the rest', async () => {
  const home = tmpHome();
  mkdirSync(path.join(home, '.codex'), { recursive: true });
  mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  let d = await detectAgents(home);
  assert.deepEqual(extrasFor(d).map((a) => a.file), ['~/.codex/config.toml', '~/.codex/hooks.json'], "~/.gemini alone can be Antigravity's");
  assert.equal(
    extrasQuestion(d),
    'New in Kvali: Codex can keep a plan, which becomes the progress bar (its plan tool, off by default, is turned on in ~/.codex/config.toml), and Kvali can tell you the moment Codex waits for your approval (with small hooks in ~/.codex/hooks.json). "Kvali: Turn Off" undoes it.',
  );
  assert.ok(!setupChanges(d).some((c) => /settings\.json that tells Kvali/.test(c)));
  mkdirSync(path.join(home, '.gemini', 'tmp', 'p'), { recursive: true });
  d = await detectAgents(home);
  assert.deepEqual(extrasFor(d).map((a) => `${a.agent} ${a.what}`), ['codex plan', 'codex hooks', 'gemini-cli hooks']);
  assert.deepEqual(detectedLabels(d), ['Codex', 'Gemini CLI', 'Antigravity']);
  assert.match(extrasQuestion(d) ?? '', /Codex or Gemini CLI waits for your approval \(with small hooks in ~\/\.codex\/hooks\.json and ~\/\.gemini\/settings\.json\)/);
  assert.equal(extrasQuestion({ ...d, codex: false, geminiCli: false }), undefined);
  assert.ok(setupChanges(d).some((c) => /plan tool, off by default since Codex 0\.152, turned on .*Codex asks you once to trust them/.test(c)));

  // An earlier setup is refreshed at every start: it gets no hook nobody agreed to.
  const before = await applySetup(home, {}, 47_821, d);
  assert.equal(before.extras, undefined);
  assert.equal(await approvalHookStatus('codex', home), 'not-installed');
  assert.equal(existsSync(path.join(home, '.codex', 'config.toml')), false);
  assert.equal((await readKvaliState(home)).extras, undefined);

  const agreed = await applySetup(home, {}, 47_821, d, { extras: true });
  assert.deepEqual(agreed.extras, { changed: extrasFor(d), failed: [] });
  assert.match(readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), /^\[tools\.update_plan\]\nenabled = true$/m);
  assert.deepEqual((await readKvaliState(home)).planTools, ['codex']);
  assert.deepEqual(await planToolsOff(home), ['qwen-code', 'gemini-cli'], "Gemini CLI's is an experiment: \"Turn on\" leaves it alone");
  // Taken out by hand, the plan tool stays out until you ask for it again.
  rmSync(path.join(home, '.codex', 'config.toml'));
  assert.deepEqual((await applySetup(home, {}, 47_821, d)).extras?.changed, []);
  assert.equal(existsSync(path.join(home, '.codex', 'config.toml')), false);
  assert.deepEqual((await applySetup(home, {}, 47_821, d, { extras: true })).extras?.changed.map((x) => x.file), ['~/.codex/config.toml']);
  // The card of a session without a plan offers it, and Turn Off takes it out like the rest.
  assert.equal(await turnOnPlanTool('gemini-cli', home, {}), true);
  assert.equal(json(geminiSettingsPath(home)).experimental.taskTracker, true);
  assert.deepEqual(await planToolsOff(home), ['qwen-code']);
  assert.equal((await readKvaliState(home)).extras, true);
  // From now on it is kept current.
  const again = await applySetup(home, {}, 50_000, d);
  assert.deepEqual(again.extras?.changed.map((x) => x.file), ['~/.codex/hooks.json', '~/.gemini/settings.json']);
  assert.deepEqual((await applySetup(home, {}, 50_000, d)).extras?.changed, []);

  // Without automatic plans, Codex's plan tool goes back to what it was.
  await applySetup(home, {}, 50_000, d, { autoPlan: false });
  assert.equal(existsSync(path.join(home, '.codex', 'config.toml')), false);
  assert.deepEqual((await readKvaliState(home)).planTools, ['gemini-cli']);
  await applySetup(home, {}, 50_000, d);
  assert.equal(existsSync(path.join(home, '.codex', 'config.toml')), true);

  await removeSetup(home);
  assert.equal(existsSync(path.join(home, '.codex', 'config.toml')), false);
  assert.equal(existsSync(codexHooksPath(home)), false);
  assert.equal(existsSync(geminiSettingsPath(home)), false);
  assert.equal((await readKvaliState(home)).extras, undefined);

  // Kvali's lines in Codex's config say whose they are: they go even when Kvali's own note is lost.
  await applySetup(home, {}, 47_821, { ...d, geminiCli: false }, { extras: true });
  rmSync(path.join(home, '.kvali'), { recursive: true });
  await removeSetup(home);
  assert.equal(existsSync(path.join(home, '.codex', 'config.toml')), false);
  assert.equal(existsSync(path.join(home, '.kvali')), false, 'and it writes no new note');
});

test("Setup: Qwen Code's to-do tool, off by default, is turned on, and off again when Kvali did it", async () => {
  const home = tmpHome();
  const file = path.join(home, '.qwen', 'settings.json');
  const mine = { model: { name: 'qwen3-coder-next' }, tools: { shell: { enableInteractiveShell: true } } };
  writeText(file, JSON.stringify(mine));
  const d = await detectAgents(home);
  assert.deepEqual(detectedLabels(d), ['Qwen Code']);
  assert.match(setupChanges(d).join('\n'), /Qwen Code: its to-do tool, which is off by default, turned on/);
  assert.equal(extrasQuestion(d), 'New in Kvali: Qwen Code can keep a plan, which becomes the progress bar (its plan tool, off by default, is turned on in ~/.qwen/settings.json). "Kvali: Turn Off" undoes it.');
  await applySetup(home, {}, 47_821, d);
  assert.deepEqual(json(file), mine, 'not without a yes');

  assert.deepEqual((await applySetup(home, {}, 47_821, d, { extras: true })).extras?.changed.map((x) => x.agent), ['qwen-code']);
  assert.deepEqual(json(file), { ...mine, tools: { ...mine.tools, todoWrite: { enabled: true } } });
  assert.deepEqual((await applySetup(home, {}, 47_821, d)).extras?.changed, []);
  // Automatic plans turned off, and on again.
  await applySetup(home, {}, 47_821, d, { autoPlan: false });
  assert.deepEqual(json(file), mine);
  await applySetup(home, {}, 47_821, d);
  assert.equal(json(file).tools.todoWrite.enabled, true);
  await removeSetup(home);
  assert.deepEqual(json(file), mine);
  assert.equal(existsSync(`${file}.kvali-backup`), false);

  // Your own choice, either way, is not Kvali's to change.
  for (const enabled of [true, false]) {
    writeText(file, JSON.stringify({ tools: { todoWrite: { enabled } } }));
    await applySetup(home, {}, 47_821, d, { extras: true });
    await removeSetup(home);
    assert.deepEqual(json(file), { tools: { todoWrite: { enabled } } });
  }
  // Settings with comments are left alone, and it says so.
  writeText(file, '{\n  // mine\n  "tools": {}\n}\n');
  const r = await applySetup(home, {}, 47_821, d, { extras: true });
  assert.match(r.extras?.failed[0]?.reason ?? '', /not plain JSON/);
  assert.match(readFileSync(file, 'utf8'), /\/\/ mine/);
  // Nothing there yet: Kvali's file goes with it.
  const bare = tmpHome();
  mkdirSync(path.join(bare, '.qwen'));
  await applySetup(bare, {}, 47_821, undefined, { extras: true });
  assert.deepEqual(json(path.join(bare, '.qwen', 'settings.json')), { tools: { todoWrite: { enabled: true } } });
  await removeSetup(bare);
  assert.equal(existsSync(path.join(bare, '.qwen', 'settings.json')), false);
});

const ID = '0199c0de-1111-7222-8333-444455556666';

async function post(port: number, agent: string, body: unknown): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/events/${agent}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '', 'a reply could be read as a decision');
}

test('Codex: its hook tells when it asks, and the running command or the result that it was answered', async () => {
  const home = tmpHome();
  const clock = new Clock(new Date().toISOString());
  const liveDir = path.join(home, '.kvali', 'live');
  const port = 40_000 + Math.floor(Math.random() * 20_000);
  let events = 0;
  const hub = new HookHub({ port, liveDir, onEvent: () => (events += 1) });
  hub.start();
  try {
    while (!hub.isHub) await new Promise((r) => setTimeout(r, 10));
    const d = new Date(clock.t);
    const day = [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')];
    const file = path.join(home, '.codex', 'sessions', ...day, `rollout-x-${ID}.jsonl`);
    const rec = (offset: number, type: string, payload: unknown) => ({ timestamp: clock.iso(offset), type, payload });
    const call = (offset: number, id: string, cmd: string) => rec(offset, 'response_item', { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd }) });
    writeJsonl(file, [
      rec(-9_000, 'session_meta', { id: ID, cwd: '/work/app', cli_version: '0.180.0', originator: 'codex_cli_rs' }),
      rec(-8_000, 'turn_context', { model: 'gpt-5.6-codex', cwd: '/work/app', approvals_reviewer: 'user' }),
      rec(-8_000, 'event_msg', { type: 'task_started' }),
      rec(-8_000, 'event_msg', { type: 'user_message', message: 'Publish it' }),
      call(-500, 'c1', 'pnpm publish --access public'),
    ]);
    let processes: RunningProcess[] = [];
    const engine = engineFor(new CodexAdapter(), home, clock, { liveDir, processes: async () => processes });
    assert.equal((await only(engine)).status, 'working');

    const ask = async (tool_name: string, tool_input: unknown) => {
      events = 0;
      await post(port, 'codex', { session_id: ID, turn_id: 't', cwd: '/work/app', hook_event_name: 'PermissionRequest', model: 'm', permission_mode: 'default', tool_name, tool_input });
      while (!events) await new Promise((r) => setTimeout(r, 5));
    };
    await ask('Bash', { command: 'pnpm publish --access public --otp 123456', description: 'needs the network' });
    const stored = readFileSync(path.join(liveDir, 'codex', `${ID}.json`), 'utf8');
    assert.ok(!stored.includes('123456'), 'never the command');
    let s = await only(engine);
    assert.equal(s.status, 'waiting');
    assert.equal(s.statusDetail, 'Needs approval: Shell');
    assert.equal(s.activity?.detail, 'pnpm publish --access public');
    // The reply's token count comes after the prompt: it answers nothing.
    clock.t = Date.now() + 3_000;
    appendJsonl(file, [rec(-1_000, 'event_msg', { type: 'token_count', info: null })]);
    assert.equal((await only(engine)).status, 'waiting');
    // Yes: it runs.
    clock.advance(4_000);
    processes = [{ args: '/bin/zsh -lc pnpm publish --access public', ageMs: 2_000 }];
    assert.equal((await only(engine)).status, 'working');
    processes = [];
    clock.advance(4_000);
    assert.equal((await only(engine)).status, 'working', 'answered stays answered');

    // The next one is refused: its result says so.
    appendJsonl(file, [rec(0, 'response_item', { type: 'function_call_output', call_id: 'c1', output: 'ok' })]);
    clock.t = Date.now();
    appendJsonl(file, [rec(0, 'response_item', { type: 'function_call', name: 'apply_patch', call_id: 'c2', arguments: '{}' })]);
    await ask('apply_patch', { command: '*** Begin Patch' });
    s = await only(engine);
    assert.equal(s.statusDetail, 'Needs approval: edit files');
    appendJsonl(file, [rec(1_000, 'response_item', { type: 'function_call_output', call_id: 'c2', output: 'rejected by user' })]);
    assert.equal((await only(engine)).status, 'working');

    // With Codex's own reviewer nobody is asked.
    appendJsonl(file, [rec(2_000, 'turn_context', { approvals_reviewer: 'auto_review' }), call(2_000, 'c3', 'rm -rf dist')]);
    await ask('Bash', { command: 'rm -rf dist' });
    assert.equal((await only(engine)).status, 'working');
    appendJsonl(file, [rec(3_000, 'event_msg', { type: 'task_complete' })]);
    assert.equal((await only(engine)).status, 'idle');
  } finally {
    hub.dispose();
  }
});

test('Gemini CLI 0.74: its own context is no prompt, and a tool\'s result starts no turn', async () => {
  const home = tmpHome();
  const clock = new Clock(new Date().toISOString());
  const file = path.join(home, '.gemini', 'tmp', 'p', 'chats', 'session-x.jsonl');
  writeJsonl(file, [
    { sessionId: ID, projectHash: 'h', startTime: clock.iso(-60_000), kind: 'main' },
    { id: 'c0', timestamp: clock.iso(-60_000), type: 'user', content: [{ text: '<session_context>\nThis is the Gemini CLI. We are setting up the context for our chat.' }] },
  ]);
  const engine = engineFor(new GeminiCliAdapter(), home, clock);
  assert.equal((await engine.tick()).sessions.length, 0, 'opened, nothing asked yet');
  const reply = (id: string, offset: number, more: object = {}) => ({ id, timestamp: clock.iso(offset), type: 'gemini', content: '', model: 'gemini-2.5-pro', tokens: { input: 900, output: 20, cached: 0, thoughts: 0, tool: 0, total: 920 }, ...more });
  const call = (id: string, status: string, more: object = {}) => ({ toolCalls: [{ id, name: 'run_shell_command', displayName: 'Shell', status, args: { command: 'pnpm test' }, ...more }] });
  const result = (id: string, tool: string, offset: number) => ({ id, timestamp: clock.iso(offset), type: 'user', content: [{ functionResponse: { id: tool, name: 'run_shell_command', response: { output: 'ok' } } }] });
  appendJsonl(file, [
    { id: 'u1', timestamp: clock.iso(-50_000), type: 'user', content: [{ text: 'Fix it @a.ts\n--- a.ts ---\nlong file' }], displayContent: [{ text: 'Fix it @a.ts' }] },
    reply('g1', -40_000, call('t1', 'success', { result: [{}] })),
    result('r1', 't1', -30_000),
    reply('g2', -20_000, call('t2', 'success', { result: [{}] })),
    result('r2', 't2', -10_000),
  ]);
  const s = await only(engine);
  assert.equal(s.title, 'Fix it @a.ts');
  assert.equal(s.status, 'working', 'the results go back to the model');
  assert.deepEqual(s.turn, { steps: 2, startedAt: clock.t - 50_000 });
  assert.equal(Object.values(s.daily ?? {}).reduce((n, d) => n + (d.activeMs ?? 0), 0), 40_000);
  appendJsonl(file, [reply('g3', -5_000, { content: 'Done.' })]);
  assert.equal((await only(engine)).status, 'idle');
  // Refused: it stops, and takes the end of the turn back, down to an earlier tool's result.
  appendJsonl(file, [
    { id: 'u2', timestamp: clock.iso(-4_000), type: 'user', content: [{ text: 'Publish it' }] },
    reply('g4', -4_000, call('t4', 'success', { result: [{}] })),
    result('r4', 't4', -3_000),
    reply('g5', -3_000, call('t5', 'cancelled')),
    { id: 'i1', timestamp: clock.iso(-2_000), type: 'info', content: 'Request cancelled.' },
    { $patch: { removeIds: ['g5', 'i1'] } },
  ]);
  assert.equal((await only(engine)).status, 'idle');
  appendJsonl(file, [{ id: 'u3', timestamp: clock.iso(-1_000), type: 'user', content: [{ text: 'Go on' }] }]);
  assert.equal((await only(engine)).status, 'working');
});

test('Gemini CLI: its notification hook tells when it asks', async () => {
  const home = tmpHome();
  const clock = new Clock(new Date().toISOString());
  const liveDir = path.join(home, 'live');
  const file = path.join(home, '.gemini', 'tmp', 'p', 'chats', 'session-x.jsonl');
  const at = (o: number) => clock.iso(o);
  writeJsonl(file, [
    { sessionId: ID, projectHash: 'h', startTime: at(-9_000) },
    { id: 'u', timestamp: at(-8_000), type: 'user', content: 'Clean up' },
    { id: 'g', timestamp: at(-2_000), type: 'gemini', content: '', toolCalls: [{ id: 'c', name: 'run_shell_command', displayName: 'Shell', description: 'This tool executes a given shell command as `bash -c <command>`.', status: 'scheduled', timestamp: at(-2_000), args: { command: 'rm -rf build' } }] },
  ]);
  const engine = engineFor(new GeminiCliAdapter(), home, clock, { liveDir, processes: async () => [] });
  let s = await only(engine);
  assert.equal(s.status, 'working');
  assert.equal(s.activity?.detail, 'rm -rf build', "not the tool's own description");
  const ev = normalizeHookPayload('gemini-cli', { session_id: ID, hook_event_name: 'Notification', notification_type: 'ToolPermission', message: 'Tool Confirm Shell Command requires execution', details: { type: 'exec', command: 'rm -rf build' } }, clock.t);
  assert.deepEqual({ ...ev, at: 0 }, { sessionId: ID, event: 'Notification', notificationType: 'ToolPermission', message: undefined, toolName: 'Bash', cwd: undefined, transcriptPath: undefined, at: 0 });
  writeText(path.join(liveDir, 'gemini-cli', `${ID}.json`), JSON.stringify(ev));
  s = await only(engine);
  assert.equal(s.status, 'waiting');
  assert.equal(s.statusDetail, 'Needs approval: Shell');
  appendJsonl(file, [{ $patch: { id: 'g', toolCalls: [{ id: 'c', status: 'success', result: [{ text: 'ok' }] }] } }]);
  clock.advance(1_000);
  assert.equal((await only(engine)).status, 'working');

  // Versions that record a call only once it is over: the prompt is newer than all there is.
  appendJsonl(file, [{ id: 'g2', timestamp: at(2_000), type: 'gemini', content: 'Next, the notes.' }]);
  clock.advance(3_000);
  assert.equal((await only(engine)).status, 'idle');
  writeText(path.join(liveDir, 'gemini-cli', `${ID}.json`), JSON.stringify({ ...ev, toolName: 'edit', at: clock.t }));
  s = await only(engine);
  assert.equal(s.statusDetail, 'Needs approval: edit files');
  appendJsonl(file, [{ id: 'g3', timestamp: at(9_000), type: 'gemini', content: 'Done.' }]);
  assert.equal((await only(engine)).status, 'idle');
});

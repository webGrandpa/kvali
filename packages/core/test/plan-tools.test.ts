import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { noPlanReason } from '../src/format.ts';
import { disablePlanTool, enablePlanTool, planToolFile, planToolsOff } from '../src/hooks/plan-tools.ts';
import { readCalls, UNKNOWN } from '../src/util/js-calls.ts';
import { tomlEntries } from '../src/util/toml.ts';
import { tmpHome } from './helpers.ts';

test("Codex's plan tool: turned on at the end of its config, and off again as it was", async () => {
  const home = tmpHome();
  const file = planToolFile('codex', home);
  mkdirSync(path.dirname(file), { recursive: true });
  const added = '\n# Added by Kvali: the plan that becomes its progress bar. "Kvali: Turn Off" takes these lines out.\n[tools.update_plan]\nenabled = true\n';

  // Every way a config can stand beside it, tables of its own and Windows line ends included.
  for (const mine of [
    'model = "gpt-6.3-astra"\n',
    '[tools]\nweb_search = true\n\n[projects."/work/a.b"]\ntrust_level = "trusted"\n',
    'tools.web_search = true\n',
    'note = """\n[tools.update_plan]\nenabled = false\n"""\n\n\n',
    'args = [ # "tools"\n  "]", \'[tools]\',\n]\n',
    'a = 1\r\n\r\n[tui]\r\nb = 2\r\n',
  ]) {
    writeFileSync(file, mine, { mode: 0o600 });
    assert.equal(await enablePlanTool('codex', home), true, mine);
    const eol = mine.includes('\r\n') ? '\r\n' : '\n';
    assert.equal(readFileSync(file, 'utf8'), mine + added.replaceAll('\n', eol));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(`${file}.kvali-backup`, 'utf8'), mine);
    assert.equal(await enablePlanTool('codex', home), false);
    assert.equal(await disablePlanTool('codex', home), true);
    assert.equal(readFileSync(file, 'utf8'), mine);
    assert.equal(existsSync(`${file}.kvali-backup`), false);
  }
  // Codex writes its own tables after Kvali's lines; they stay.
  writeFileSync(file, 'a = 1\n');
  await enablePlanTool('codex', home);
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n[projects."/work/api"]\ntrust_level = "trusted"\n`);
  await disablePlanTool('codex', home);
  assert.equal(readFileSync(file, 'utf8'), 'a = 1\n\n[projects."/work/api"]\ntrust_level = "trusted"\n');

  // Your own choice, either way, is not Kvali's to change.
  for (const mine of [
    '[tools.update_plan]\nenabled = false\n',
    '[tools]\nupdate_plan = { enabled = true }\n',
    'tools.update_plan.enabled = false\n',
    'tools = { update_plan = { enabled = false } }\n',
    '[ tools . "update_plan" ]\nenabled = true\n',
  ]) {
    writeFileSync(file, mine);
    assert.equal(await enablePlanTool('codex', home), false, mine);
    assert.equal(await disablePlanTool('codex', home), false, mine);
    assert.equal(readFileSync(file, 'utf8'), mine);
  }
  // Where the lines would break the config, it says what to do instead.
  writeFileSync(file, 'tools = { web_search = true }\n');
  await assert.rejects(enablePlanTool('codex', home), /sets "tools" in one line.*update_plan = \{ enabled = true \}/);
  writeFileSync(file, 'model = "gpt\n');
  await assert.rejects(enablePlanTool('codex', home), /could not be read as TOML/);
  assert.equal(readFileSync(file, 'utf8'), 'model = "gpt\n');
  // No config yet: Kvali's goes with it.
  const bare = tmpHome();
  await enablePlanTool('codex', bare);
  await disablePlanTool('codex', bare);
  assert.equal(existsSync(planToolFile('codex', bare)), false);
});

test("Gemini CLI's and Qwen Code's plan tools: one setting among yours, and gone again", async () => {
  for (const [agent, keys] of [['gemini-cli', ['experimental', 'taskTracker']], ['qwen-code', ['tools', 'todoWrite', 'enabled']]] as const) {
    const home = tmpHome();
    const file = planToolFile(agent, home);
    mkdirSync(path.dirname(file), { recursive: true });
    const json = () => JSON.parse(readFileSync(file, 'utf8'));
    const at = (v: any) => keys.reduce((x, k) => x?.[k], v);
    const mine = { theme: 'Dracula', [keys[0]]: { other: 1 } };
    writeFileSync(file, JSON.stringify(mine));
    assert.equal(await enablePlanTool(agent, home), true);
    assert.equal(at(json()), true);
    assert.equal(json()[keys[0]].other, 1);
    assert.equal(await enablePlanTool(agent, home), false);
    assert.equal(await disablePlanTool(agent, home), true);
    assert.deepEqual(json(), mine);
    // Your own choice stays, and so does a file Kvali cannot write back as it was.
    for (const text of [JSON.stringify(keys.reduceRight<unknown>((v, k) => ({ [k]: v }), false)), '{ /* mine */ }']) {
      writeFileSync(file, text);
      await enablePlanTool(agent, home).catch((err: Error) => assert.match(err.message, /not plain JSON/));
      assert.equal(await disablePlanTool(agent, home).catch(() => false), false);
      assert.equal(readFileSync(file, 'utf8'), text);
    }
  }
});

test('Which plan tools are off, and why a session shows no plan', async () => {
  const home = tmpHome();
  assert.deepEqual(await planToolsOff(home), ['codex', 'qwen-code', 'gemini-cli']);
  const file = planToolFile('codex', home);
  mkdirSync(path.dirname(file), { recursive: true });
  for (const [text, on] of [
    ['[tools.update_plan]\nenabled = true # mine\n', true],
    ['tools.update_plan.enabled = true', true],
    ['[tools]\nupdate_plan = { enabled = true }', true],
    ['tools = { web_search = {}, update_plan = { enabled = true } }', true],
    ['tools = { experimental_request_user_input = { enabled = true } }', false],
    ['[tools.update_plan]\nenabled = false', false],
    ['[tools.image_generation]\nenabled = true', false],
    ['not = "toml', true], // cannot be read: nothing to say
  ] as const) {
    writeFileSync(file, text);
    assert.equal(!(await planToolsOff(home)).includes('codex'), on, text);
  }
  const why = (agent: any, more: object = {}, off = ['codex', 'qwen-code', 'gemini-cli']) => noPlanReason({ agent, ...more }, off);
  assert.equal(why('codex', { agentVersion: '0.180.0' }), 'off');
  assert.equal(why('codex', { agentVersion: '0.151.0' }), undefined, 'on by default until 0.152');
  assert.equal(why('codex', { agentVersion: '0.180.0' }, []), undefined);
  assert.equal(why('qwen-code'), 'off');
  assert.equal(why('gemini-cli', { model: 'gemini-3.1-pro-preview' }), 'experimental');
  assert.equal(why('gemini-cli', { model: 'gemini-2.5-pro' }), undefined, 'it has write_todos');
  assert.equal(why('aider', {}, []), 'none');
  assert.equal(why('claude-code'), undefined);
});

test('tomlEntries names the keys a file sets, whatever their form', () => {
  const read = (t: string) => tomlEntries(t)?.map((e) => `${e.list ? '[[]] ' : e.value === undefined ? '[] ' : ''}${e.path.join('/')}`);
  assert.deepEqual(read('\ufeffa.b . "c d" = 1 # x\n[ tools ]\n\'q\' = """a\n[no] ""\\""""\nd = [ 1, # ]\n 2 ]\n[[x.y]]\nz = { k = "}" }'), ['a/b/c d', '[] tools', 'tools/q', 'tools/d', '[[]] x/y', 'x/y/z']);
  for (const bad of ['a', 'a =', 'a = "x', '[a', '[a]b', 'a = [1', 'a = ]']) assert.equal(read(bad), undefined, bad);
});

const plain = (v: unknown): unknown => (v === UNKNOWN ? '?' : v instanceof Map ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)])) : Array.isArray(v) ? v.map(plain) : v);
const calls = (js: string): unknown[] => readCalls(js, 'update_plan').map((c) => (c.instead ? { instead: plain(c.given) } : plain(c.given)));

test('readCalls reads what a script hands over, and never runs it', () => {
  assert.deepEqual(
    calls('const r = await tools.update_plan({\n  explanation: "for " + who,\n  plan: [\n    { step: "Fix \\"it\\"", status: \'pending\' }, // next\n    { "step": `Run ${n + `${m}`} tests`, status: "in_progress", },\n  ],\n});\ntext(r);'),
    [{ explanation: '?', plan: [{ step: 'Fix "it"', status: 'pending' }, { step: 'Run … tests', status: 'in_progress' }] }],
  );
  // Variables of the script, with or without a semicolon.
  assert.deepEqual(calls('const plan = [{ step: "A", status: "pending" }]\nawait Promise.all([tools.update_plan({ plan }), tools.exec_command({ cmd: "ls" })])'), [{ plan: [{ step: 'A', status: 'pending' }] }]);
  // Worked out as it runs: unknown.
  assert.deepEqual(calls('const s = ["A"]; tools.update_plan({ plan: s.map((step) => ({ step, status: "pending" })) })'), [{ plan: '?' }]);
  assert.deepEqual(calls('tools.update_plan({ plan: [...old, { step: "A", status: ok ? "completed" : "pending" }] })'), [{ plan: ['?', { step: 'A', status: '?' }] }]);
  // Text in strings, comments and patterns is no call.
  assert.deepEqual(calls('tools.exec_command({ cmd: "echo \'tools.update_plan({plan:[]})\'" }); // tools.update_plan(1)\n/* update_plan(2) */ const q = /["\'`]/.test(s) ? a / b / c : 0; tools.update_plan(3)'), [3]);
  // An `else` does something instead, and what comes after it does not.
  assert.deepEqual(calls('if (ok) { update_plan(1) } else { update_plan(2) }\nif (ok) update_plan(3); else update_plan(4); update_plan(5); try { update_plan(6) } catch (e) { update_plan(7) }'), [1, { instead: 2 }, 3, { instead: 4 }, 5, 6, { instead: 7 }]);
  // Cut off, or no JavaScript at all.
  for (const js of ['update_plan(', 'update_plan({plan:[{step:"A"', 'update_plan({', 'update_plan)(', 'update_plan(`${`${', 'const update_plan = ', '/update_plan(']) assert.doesNotThrow(() => calls(js), js);
});

test('readCalls takes no time over scripts written to take long', () => {
  for (const js of [
    'const a = b\n'.repeat(30_000),
    'update_plan(b '.repeat(22_000),
    'const a={f(){'.repeat(20_000),
    '`${'.repeat(80_000),
    `update_plan(${'['.repeat(290_000)}`,
    `update_plan(${'{a:'.repeat(90_000)}`,
    '/ '.repeat(140_000),
    '/*'.repeat(140_000),
  ]) {
    const at = performance.now();
    readCalls(`update_plan;${js}`, 'update_plan');
    const ms = performance.now() - at;
    assert.ok(ms < 1_500, `${js.slice(0, 20)}… took ${Math.round(ms)} ms`);
  }
});

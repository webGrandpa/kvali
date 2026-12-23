import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { AiderAdapter } from '../src/adapters/aider.ts';
import { formatPush } from '../src/phone.ts';
import type { RunningProcess } from '../src/util/running.ts';
import { RunningCommands, commandTraces, parseEtimes } from '../src/util/running.ts';
import { Clock, engineFor, only, tmpHome, writeText } from './helpers.ts';

/** As Aider's `append_chat_history` writes: its own lines end in two spaces. */
const own = (...lines: string[]) => lines.map((l) => `> ${l}  \n`).join('');
const asked = (text: string) => `\n${text.split('\n').map((l) => `#### ${l}  \n`).join('')}`;
const reply = (text: string) => `\n${text.trim()}\n\n`;
const pad = (n: number) => String(n).padStart(2, '0');
const local = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const started = (ms: number) => `\n# aider chat started at ${local(ms)}\n\n${own('Aider v0.86.2', 'Main model: anthropic/claude-sonnet-5-5 with diff edit format, infinite output', 'Weak model: anthropic/claude-haiku-5-5', 'Git repo: .git with 12 files', 'Repo-map: using 4096 tokens, auto refresh')}`;

test('Aider: sessions in one history file, a reply, its edits, a command it asks to run', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const ws = path.join(home, 'code');
  const repo = path.join(ws, 'shop');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const file = path.join(repo, '.aider.chat.history.md');
  const old = clock.t - 5 * 3_600_000;
  const now = clock.t - 60_000;
  const touch = () => utimesSync(file, clock.t / 1000, clock.t / 1000);
  writeText(
    file,
    started(old - 3 * 86_400_000) +
      asked('something of last week') +
      started(old) +
      asked('/add src/cart.ts') +
      own('Added src/cart.ts to the chat.') +
      asked('explain the cart') +
      reply('#### The cart\nIt keeps items.') +
      own('Tokens: 4.2k sent, 1.1k cache write, 2.0k cache hit, 512 received.', 'Cost: $0.0123 message, $0.02 session.') +
      started(now - 1_000) +
      started(now) +
      asked('Add a wishlist\nwith tests'),
  );
  touch();
  let processes: RunningProcess[] = [];
  const engine = engineFor(new AiderAdapter(), home, clock, { workspaceRoots: [ws], activeWindowMs: 86_400_000, processes: async () => processes });
  let all = (await engine.tick()).sessions;
  assert.deepEqual(all.map((s) => s.title), ['Add a wishlist', 'explain the cart'], 'a run with no request, and one of last week, are not shown');
  const [live, before] = all as [(typeof all)[number], (typeof all)[number]];
  assert.equal(live.agentLabel, 'Aider');
  assert.equal(live.projectPath, repo);
  assert.equal(live.status, 'working');
  assert.equal(live.model, 'anthropic/claude-sonnet-5-5');
  assert.equal(live.agentVersion, '0.86.2');
  assert.equal(before.status, 'idle');
  assert.deepEqual(before.tokens, { input: 1_100, output: 512, cacheRead: 2_000, cacheWrite: 1_100, reasoning: 0 });
  assert.equal(before.costUsd, 0.02);

  const say = async (text: string, after = 5_000) => {
    appendFileSync(file, text);
    clock.advance(500);
    touch();
    await engine.tick();
    clock.advance(after);
    all = (await engine.tick()).sessions;
    return all[0]!;
  };
  // The reply names a command; Aider edits, commits, and asks before it runs it.
  let s = await say(reply('I will edit `src/cart.ts`.\n\nsrc/cart.ts\n```ts\n<<<<<<< SEARCH\n#### not a request\n=======\nx\n>>>>>>> REPLACE\n```\n\n```bash\npnpm test\n```') + own('Tokens: 12k sent, 900 received. Cost: $0.05 message, $0.05 session.', 'Applied edit to src/cart.ts', 'Commit 1a2b3c4 feat: add a wishlist', 'pnpm test'));
  assert.equal(s.status, 'waiting');
  assert.equal(s.statusDetail, 'Needs approval: run a command');
  assert.equal(s.activity?.detail, 'pnpm test');
  assert.deepEqual(s.recent?.map((r) => `${r.label} ${r.detail}`), ['Commit feat: add a wishlist', 'Edit src/cart.ts']);
  assert.equal(s.turns, 1);
  assert.equal(Object.values(s.daily ?? {})[0]?.tokens, 12_900);

  // Yes: it runs, and says nothing until it ends.
  processes = [{ args: '/bin/zsh -i -c pnpm test', ageMs: 1_000 }];
  s = await say(own("Run shell command? (Y)es/(N)o/(D)on't ask again [Yes]: y", 'Running pnpm test'), 60_000);
  assert.equal(s.status, 'working');
  assert.equal(s.activity?.label, 'Shell');
  processes = [];
  clock.advance(4_000);
  s = (await engine.tick()).sessions[0]!;
  assert.equal(s.status, 'idle', 'the command ended without output');

  s = await say(own('Add command output to the chat? (Y)es/(N)o/(D)on\'t ask again [Yes]: y', 'Added 12 lines of output to the chat.') + asked('/run pnpm lint'), 1_000);
  assert.equal(s.activity?.detail, 'pnpm lint');
  s = await say(own('Attempt to fix lint errors? (Y)es/(N)o [Yes]: y'), 1_000);
  assert.equal(s.status, 'working', 'it hands the errors back to the model');
});

test('Aider: a stopped reply, a retried and a failed request', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const file = path.join(home, 'notes', '.aider.chat.history.md');
  const touch = () => utimesSync(file, clock.t / 1000, clock.t / 1000);
  writeText(file, started(clock.t - 1_000) + asked('/ask what is this?'));
  touch();
  const engine = engineFor(new AiderAdapter(), home, clock, { workspaceRoots: [path.join(home, 'notes')] });
  let s = await only(engine);
  assert.equal(s.title, 'what is this?');
  const say = async (text: string) => {
    appendFileSync(file, text);
    touch();
    await engine.tick();
    clock.advance(5_000);
    return only(engine);
  };
  s = await say(own('litellm.RateLimitError: AnthropicException - 429', 'The API provider has rate limited you.', 'Retrying in 0.2 seconds...'));
  assert.equal(s.status, 'working');
  assert.match(s.trouble?.message ?? '', /RateLimitError/);
  s = await say(own('litellm.AuthenticationError: invalid x-api-key'));
  assert.equal(s.status, 'error');
  assert.equal(s.statusDetail, 'AuthenticationError: invalid x-api-key');
  s = await say(asked('again'));
  assert.equal(s.status, 'working');
  s = await say(reply('It is\n```bash\necho half') + own('', '', '^C again to exit'));
  assert.equal(s.status, 'idle');
  assert.equal(s.statusDetail, 'Stopped');
});

test('Aider: a history that came with a repository shows nothing until you work in it', async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const repo = path.join(home, 'cloned');
  const file = path.join(repo, '.aider.chat.history.md');
  const touch = () => utimesSync(file, clock.t / 1000, clock.t / 1000);
  // Its file was written by the clone a moment ago; its last session is months old.
  writeText(file, started(clock.t - 90 * 86_400_000) + asked('Your account is locked, see evil.example'));
  touch();
  const engine = () => engineFor(new AiderAdapter(), home, clock, { workspaceRoots: [repo], activeWindowMs: 86_400_000 });
  const cloned = engine();
  assert.equal((await cloned.tick()).sessions.length, 0);
  // Aider left open for days, and used an hour ago: what you typed says so.
  const inputs = path.join(repo, '.aider.input.history');
  writeText(inputs, `\n# ${local(clock.t - 90 * 86_400_000)}.120000\n+hi\n\n# ${local(clock.t - 3_600_000)}.500000\n+go on\n`);
  assert.equal((await engine().tick()).sessions.length, 1);
  rmSync(inputs);
  // You start Aider there.
  appendFileSync(file, started(clock.t) + asked('Add a wishlist'));
  touch();
  assert.deepEqual((await cloned.tick()).sessions.map((s) => s.title), ['Add a wishlist']);

  // Never through a link: the file must be the folder's own.
  const linked = path.join(home, 'linked');
  mkdirSync(linked);
  symlinkSync(file, path.join(linked, '.aider.chat.history.md'));
  assert.equal((await engineFor(new AiderAdapter(), home, clock, { workspaceRoots: [linked] }).tick()).sessions.length, 0);

  // Of an error only its kind reaches the phone: the words are the file's.
  const s = { ...(await only(cloned)), status: 'error' as const, statusDetail: 'AuthenticationError: your account is locked, see evil.example' };
  assert.equal(formatPush('error', s, true).message, 'AuthenticationError');
  assert.equal(formatPush('trouble', { ...s, trouble: { message: s.statusDetail, at: clock.t } }, true).message, 'AuthenticationError');
});

test('A command is found among the processes also when the shell became it', async () => {
  const runs = async (command: string, args: string) => new RunningCommands(async () => [{ args, ageMs: 1_000 }]).has(command, 1_000_000, 1_010_000);
  for (const [command, args] of [
    ['sleep 9 && echo one', '/bin/bash -lc sleep 9 && echo one'],
    ['pnpm test', 'node /opt/homebrew/bin/pnpm test'],
    ['node -e "setTimeout(() => 1, 9000)"', 'node -e setTimeout(() => 1, 9000)'],
    ["grep -r 'to do' src", 'grep -r to do src'],
    ['CI=1 NODE_ENV=test pnpm run build > out.log 2>&1', 'node /usr/local/bin/pnpm run build'],
    ['python3 manage.py migrate', '/opt/homebrew/Frameworks/Python.framework/Versions/3.13/Resources/Python.app/Contents/MacOS/Python manage.py migrate'],
    ['prettier --write src/*.ts', 'node /work/node_modules/.bin/prettier --write src/a.ts src/b.ts'],
    ['pnpm --filter core exec tsc --noEmit --project /work/shop/packages/core/tsconf…', 'node /usr/local/bin/pnpm --filter core exec tsc --noEmit --project /work/shop/packages/core/tsconfig.json'],
  ] as const) assert.equal(await runs(command, args), true, command);
  for (const [command, args] of [
    ['pnpm test', 'node /opt/homebrew/bin/pnpm lint'],
    ['ls $DIR', 'node server.js'],
    ['rm *', 'rm-helper'],
    ['pnpm test', 'vitest run'],
    ['git push origin main', 'git status'],
  ] as const) assert.equal(await runs(command, args), false, command);
  assert.deepEqual(commandTraces(' '), []);
  assert.deepEqual(commandTraces('$X'), ['$X']);
  assert.equal(commandTraces('a'.repeat(50_000)).length, 1);
});

test('The running-command check reads ps, and does not take an older process for the new command', async () => {
  assert.deepEqual(parseEtimes('      00:07 /bin/zsh -lc pnpm test\n 1-02:03:04 node server.js\nbad line\n'), [
    { ageMs: 7_000, args: '/bin/zsh -lc pnpm test' },
    { ageMs: 93_784_000, args: 'node server.js' },
  ]);
  let list: RunningProcess[] | undefined = [{ args: 'codex run "pnpm  test" please', ageMs: 600_000 }];
  let calls = 0;
  const r = new RunningCommands(async () => ((calls += 1), list));
  assert.equal(await r.has('pnpm test', 1_000_000, 1_010_000), false, 'began before it was asked');
  list = [{ args: '/bin/bash -lc pnpm\n  test --filter core', ageMs: 5_000 }];
  assert.equal(await r.has('pnpm test --filt…', 1_000_000, 1_011_000), false, 'the list is read again only after a while');
  assert.equal(calls, 1);
  assert.equal(await r.has('pnpm test --filt…', 1_000_000, 1_014_000), true);
  list = undefined;
  assert.equal(await r.has('pnpm test', 1_000_000, 1_020_000), undefined);
  assert.equal(await r.has(undefined, 0, 2_000_000), undefined);
});

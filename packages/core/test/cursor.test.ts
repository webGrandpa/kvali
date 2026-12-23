import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { CursorAdapter, cursorPrompt, readAgentState } from '../src/adapters/cursor.ts';
import { progressOf } from '../src/model.ts';
import { protoFields } from '../src/util/protobuf.ts';
import { sqliteModule } from '../src/util/sqlite.ts';
import { Clock, engineFor, only, tmpHome, writeJsonl, writeText } from './helpers.ts';

const sqlite = sqliteModule();
const skip = sqlite ? false : 'this Node has no node:sqlite';

// --- protobuf, written by hand ---------------------------------------------------------------
function varint(n: number): number[] {
  const out: number[] = [];
  while (n >= 128) {
    out.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  return [...out, n];
}
type Field = [no: number, value: number | string | Uint8Array];
function msg(...fields: Field[]): Uint8Array {
  const out: number[] = [];
  for (const [no, v] of fields) {
    if (typeof v === 'number') out.push(...varint(no * 8), ...varint(v));
    else {
      const b = typeof v === 'string' ? Buffer.from(v) : v;
      out.push(...varint(no * 8 + 2), ...varint(b.length), ...b);
    }
  }
  return Uint8Array.from(out);
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest();
const RUNNING = 1;
const COMPLETED = 2;
const run = (status: number, startedAt: number, finishedAt?: number) => msg([1, 'run-1'], [2, status], [3, startedAt], ...(finishedAt ? ([[4, finishedAt]] as Field[]) : []));

// --- an editor's database ---------------------------------------------------------------------
class Editor {
  readonly db: DatabaseSync;
  constructor(file: string, headersTable = true) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new sqlite!.DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    this.db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    if (headersTable) {
      this.db.exec(
        'CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER, recency INTEGER, checkpointAt INTEGER, value TEXT, subagentTypeName TEXT)',
      );
    }
  }
  kv(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(key, value instanceof Uint8Array ? value : JSON.stringify(value));
  }
  blob(b: Uint8Array): Uint8Array {
    const id = sha(b);
    this.kv(`agentKv:blob:${id.toString('hex')}`, b);
    return id;
  }
  header(id: string, at: number, value: Record<string, unknown>, extra: { subagent?: number; archived?: number } = {}): void {
    this.db.prepare('INSERT OR REPLACE INTO composerHeaders VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, 'ws', at, at, extra.archived ?? 0, extra.subagent ?? 0, at, at, JSON.stringify(value), null);
  }
}
const dbFile = (home: string) => path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
const cursor = () => new CursorAdapter({ platform: 'linux' });
const WS = { id: 'ws', uri: { $mid: 1, fsPath: '/work/shop', path: '/work/shop', scheme: 'file' } };
const C = '0b1c2d3e-aaaa-4bbb-8ccc-0123456789ab';

test('Cursor: the protobuf reader refuses what is not a message, and reads nested fields', () => {
  assert.equal(protoFields(Buffer.from('{"role":"user"}')), undefined);
  assert.equal(protoFields(Uint8Array.from([0x0a, 0x20, 1, 2])), undefined, 'a length past the end');
  assert.deepEqual(protoFields(msg([1, 300], [2, 'hi']))?.map((f) => f.num ?? Buffer.from(f.bytes!).toString()), [300, 'hi']);
  const big = 1_790_000_000_000;
  assert.equal(readAgentState(msg([52, run(RUNNING, big)]))?.run?.startedAt, big);
  const st = readAgentState(msg([30, msg([1, 'call-1'], [2, msg([1, 'call-1'], [4, 2], [5, 'Audit the routes'])])], [32, msg([3, 'All green'], [4, 1], [8, 4])]));
  assert.deepEqual(st?.subagents, [{ call: 'call-1', label: 'Audit the routes', status: 'running', background: true, endedAt: undefined }]);
  assert.deepEqual(st?.goal, { objective: 'All green', status: 1, checks: 4 });
  assert.equal(cursorPrompt('<user_info>\nOS\n</user_info>\n<user_query>\nFix it\n</user_query>'), 'Fix it');
  assert.equal(cursorPrompt('<user_info>\nOS\n</user_info>'), undefined);
});

test('Cursor: a conversation of the editor, its plan, an approval, its end', { skip }, async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const ed = new Editor(dbFile(home));
  const start = clock.t - 60_000;
  const todo = (id: string, content: string, status: number) => ed.blob(msg([1, id], [2, content], [3, status]));
  const state = (runBytes: Uint8Array, ...todos: Uint8Array[]) => `~${Buffer.from(msg(...todos.map((t): Field => [3, t]), [5, msg([1, 41_000], [2, 200_000])], [52, runBytes])).toString('base64')}`;
  const t1 = todo('1', 'Read the cart code', 3);
  ed.header(C, start, { name: 'Wishlist for the shop', createdAt: start, workspaceIdentifier: WS, unifiedMode: 'agent' });
  ed.kv(`composerData:${C}`, { composerId: C, status: 'aborted', generatingBubbleIds: [], createdAt: start, modelConfig: { modelName: 'default' }, fullConversationHeadersOnly: [], conversationState: state(run(RUNNING, start), t1, todo('2', 'Add the store', 2), todo('3', 'Write tests', 1)) });
  const bubble = (id: string, offset: number, b: Record<string, unknown>) => ed.kv(`bubbleId:${C}:${id}`, { bubbleId: id, createdAt: clock.iso(offset), ...b });
  bubble('u1', -60_000, { type: 1, text: 'Add a wishlist to the shop' });
  bubble('a1', -55_000, { type: 2, toolFormerData: { tool: 40, name: 'read_file_v2', params: '{"targetFile":"src/cart.ts"}', status: 'completed', result: '{}' }, modelInfo: { modelName: 'composer-2.5' } });
  bubble('a2', -50_000, { type: 2, toolFormerData: { tool: 15, name: 'run_terminal_command_v2', params: '{"command":"pnpm add nanostores","cwd":""}', status: 'loading', additionalData: { startedAtMs: clock.t - 50_000 } } });
  // Another conversation's rows, an archived one and a subagent's are not this session's.
  ed.kv('bubbleId:0b1c2d3e-aaaa-4bbb-8ccc-0123456789ac:x', { type: 1, text: 'other' });
  ed.header('archived-1', start, { name: 'Old' }, { archived: 1 });
  ed.header('sub-1', start, { name: 'Explore' }, { subagent: 1 });

  const engine = engineFor(cursor(), home, clock);
  let s = await only(engine);
  assert.equal(s.key, `cursor:${C}`);
  assert.equal(s.agentLabel, 'Cursor');
  assert.equal(s.host, 'editor');
  assert.equal(s.title, 'Wishlist for the shop');
  assert.equal(s.titleFromPrompt, undefined);
  assert.equal(s.projectPath, '/work/shop');
  assert.equal(s.model, 'composer-2.5');
  assert.equal(s.status, 'working');
  assert.equal(s.activity?.label, 'Shell');
  assert.equal(s.activity?.detail, 'pnpm add nanostores');
  assert.equal(s.turn?.steps, 2);
  assert.deepEqual(progressOf(s.tasks), { done: 1, inProgress: 1, total: 3, percent: 33 });
  assert.deepEqual(s.context, { used: 41_000, window: 200_000 });
  assert.equal(s.tokens, undefined);

  // It asks for the command's approval.
  ed.header(C, start, { name: 'Wishlist for the shop', createdAt: start, workspaceIdentifier: WS, hasBlockingPendingActions: true });
  clock.advance(2_000);
  s = await only(engine);
  assert.equal(s.status, 'waiting');
  assert.equal(s.statusDetail, 'Needs approval: Shell');

  // Approved and run, the plan done, the run over.
  ed.header(C, start, { name: 'Wishlist for the shop', createdAt: start, workspaceIdentifier: WS, hasBlockingPendingActions: false });
  bubble('a2', -50_000, { type: 2, toolFormerData: { tool: 15, name: 'run_terminal_command_v2', params: '{"command":"pnpm add nanostores"}', status: 'completed', result: '{"output":"done","exitCodeV2":0}' } });
  bubble('a3', 1_000, { type: 2, text: 'Added it.' });
  ed.kv(`composerData:${C}`, { composerId: C, status: 'completed', conversationState: state(run(COMPLETED, start, clock.t), t1, todo('2', 'Add the store', 3), todo('3', 'Write tests', 3)) });
  clock.advance(2_000);
  s = await only(engine);
  assert.equal(s.status, 'done');
  assert.equal(s.activity, undefined);
  assert.equal(progressOf(s.tasks).done, 3);
  assert.equal(Object.values(s.daily ?? {})[0]?.tasksDone, 2);
  ed.db.close();
});

test('Cursor: without a saved run, changing rows are work and the transcript tells the end', { skip }, async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const ed = new Editor(dbFile(home), false);
  // Headers in one JSON value, saved seldom: the conversation is found by its own row.
  ed.db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('composer.composerHeaders', JSON.stringify({ allComposers: [{ composerId: 'gone', name: 'Old', lastUpdatedAt: 1 }] }));
  const data = (n: number) => ed.kv(`composerData:${C}`, { composerId: C, createdAt: clock.t, workspaceIdentifier: WS, status: 'aborted', headerLog: { count: n }, contextTokensUsed: 9_000 + n, contextTokenLimit: 200_000 });
  const bubble = (id: string, b: Record<string, unknown>) => ed.kv(`bubbleId:${C}:${id}`, { bubbleId: id, createdAt: clock.iso(), ...b });
  data(1);
  bubble('u1', { type: 1, text: 'Tidy the CSS\nplease' });
  const engine = engineFor(cursor(), home, clock);
  let s = await only(engine);
  assert.equal(s.title, 'Tidy the CSS');
  assert.equal(s.titleFromPrompt, true);
  assert.equal(s.status, 'working', 'a fresh message is being answered');
  assert.equal(s.projectPath, '/work/shop');

  clock.advance(10_000);
  const todos = (raw: unknown) => ({ type: 2, toolFormerData: { name: 'todo_write', status: 'completed', rawArgs: JSON.stringify(raw) } });
  bubble('a1', todos({ merge: false, todos: [{ id: 'a', content: 'Find unused rules', status: 'in_progress' }, { id: 'b', content: 'Remove them', status: 'pending' }] }));
  data(2);
  s = await only(engine);
  assert.equal(s.status, 'working');
  assert.deepEqual(s.tasks.map((t) => t.status), ['in_progress', 'pending']);
  assert.deepEqual(s.context, { used: 9_002, window: 200_000 });

  clock.advance(5_000);
  bubble('a2', todos({ merge: true, todos: [{ id: 'a', status: 'completed' }] }));
  s = await only(engine);
  assert.deepEqual(s.tasks.map((t) => [t.title, t.status]), [['Find unused rules', 'completed'], ['Remove them', 'pending']]);
  clock.advance(5_000);
  bubble('a3', { type: 2, text: 'Done.' });
  s = await only(engine);
  assert.equal(s.status, 'working', 'its reply may still grow');
  // The transcript's last line says the turn is over.
  const transcript = path.join(home, '.cursor', 'projects', 'work-shop', 'agent-transcripts', C, `${C}.jsonl`);
  writeJsonl(transcript, [{ role: 'user', message: { content: [] } }, { type: 'turn_ended', status: 'success' }]);
  utimesSync(transcript, clock.t / 1000, clock.t / 1000);
  clock.advance(31_000);
  data(3);
  s = await only(engine);
  assert.equal(s.status, 'idle');
  ed.db.close();
});

test('Cursor: a quiet conversation ends by itself, and one left open goes stale', { skip }, async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const ed = new Editor(dbFile(home));
  ed.header(C, clock.t, { name: 'A', workspaceIdentifier: WS });
  ed.kv(`composerData:${C}`, { composerId: C });
  ed.kv(`bubbleId:${C}:u`, { type: 1, text: 'x', createdAt: clock.iso() });
  const engine = engineFor(cursor(), home, clock);
  await only(engine);
  clock.advance(3_000);
  ed.kv(`bubbleId:${C}:a`, { type: 2, text: 'Working on', createdAt: clock.iso() });
  assert.equal((await only(engine)).status, 'working');
  clock.advance(20_000);
  assert.equal((await only(engine)).status, 'idle', 'a reply that stopped growing');
  ed.kv(`bubbleId:${C}:t`, { type: 2, createdAt: clock.iso(), toolFormerData: { name: 'run_terminal_cmd', status: 'loading', params: '{"command":"pnpm dev"}' } });
  assert.equal((await only(engine)).status, 'working');
  clock.advance(31 * 60_000);
  const s = await only(engine);
  assert.equal(s.status, 'stale');
  assert.equal(s.statusDetail, 'No activity for 31m');
  ed.db.close();
});

test('Grok Build: a terminal session with its plan and its run', { skip }, async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const id = 'c0de0000-1111-4222-8333-444455556666';
  const dir = path.join(home, '.grok', 'agent-host', 'sessions', id);
  const ed = new Editor(path.join(dir, 'session.sqlite'), false);
  const m = (o: unknown) => ed.blob(Buffer.from(JSON.stringify(o)));
  const user = m({ role: 'user', content: [{ type: 'text', text: '<user_query>\nMove the API to Hono\n</user_query>' }] });
  const call = m({ role: 'assistant', content: [{ type: 'reasoning', text: '…' }, { type: 'tool-call', toolCallId: 't1', toolName: 'Shell', args: { command: 'pnpm test' } }] });
  const root = (status: number, ...messages: Uint8Array[]) => {
    const b = msg(...messages.map((x): Field => [1, x]), [3, ed.blob(msg([1, 'a'], [2, 'Port the routes'], [3, 2]))], [5, msg([1, 12_000], [2, 256_000])], [52, run(status, clock.t - 30_000, status === RUNNING ? undefined : clock.t)]);
    return Buffer.from(ed.blob(b)).toString('hex');
  };
  const save = (hex: string) => {
    ed.db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('agentHost:sessionManifest', JSON.stringify({ manifestVersion: 1, sessionId: id, latestRootBlobIdHex: hex }));
  };
  writeText(path.join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, sessionId: id, title: 'Hono move', createdAtMs: clock.t - 60_000, updatedAtMs: clock.t, workspacePaths: ['/work/api'], isArchived: false }));
  ed.db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('agentHost:turnModel', JSON.stringify({ modelId: 'grok-4.7' }));
  save(root(RUNNING, user, call));
  const touch = () => utimesSync(path.join(dir, 'session.sqlite-wal'), clock.t / 1000, clock.t / 1000);
  touch();
  utimesSync(path.join(dir, 'session.sqlite'), clock.t / 1000 - 5, clock.t / 1000 - 5);
  const engine = engineFor(cursor(), home, clock);
  let s = await only(engine);
  assert.equal(s.agent, 'cursor');
  assert.equal(s.agentLabel, 'Grok Build');
  assert.equal(s.host, 'terminal');
  assert.equal(s.id, id);
  assert.equal(s.title, 'Hono move');
  assert.equal(s.projectPath, '/work/api');
  assert.equal(s.model, 'grok-4.7');
  assert.equal(s.status, 'working');
  assert.equal(s.activity?.detail, 'pnpm test');
  assert.deepEqual(s.tasks.map((t) => [t.title, t.status]), [['Port the routes', 'in_progress']]);
  assert.deepEqual(s.context, { used: 12_000, window: 256_000 });

  clock.advance(5_000);
  const result = m({ role: 'tool', content: [{ type: 'tool-result', toolCallId: 't1', toolName: 'Shell', result: 'Exit code: 0\nok' }] });
  save(root(COMPLETED, user, call, result, m({ role: 'assistant', content: [{ type: 'text', text: 'Moved.' }] })));
  touch();
  s = await only(engine);
  assert.equal(s.status, 'idle');
  assert.equal(s.turn?.steps, 1);
  ed.db.close();
});

test('Cursor CLI: a chat database, its folder checked against its MD5', { skip }, async () => {
  const home = tmpHome();
  const clock = new Clock('2026-12-23T10:00:00.000Z');
  const cwd = '/work/notes';
  const id = 'aaaa0000-1111-4222-8333-444455556666';
  const file = path.join(home, '.cursor', 'chats', createHash('md5').update(cwd).digest('hex'), id, 'store.db');
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new sqlite!.DatabaseSync(file);
  db.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)');
  const blob = (b: Uint8Array) => {
    db.prepare('INSERT OR IGNORE INTO blobs VALUES (?, ?)').run(sha(b).toString('hex'), b);
    return sha(b);
  };
  const m = (o: unknown) => blob(Buffer.from(JSON.stringify(o)));
  const root = blob(
    msg(
      [1, m({ role: 'system', content: 'You are…' })],
      [1, m({ role: 'user', content: [{ type: 'text', text: `<user_info>\nOS Version: linux\n\nWorkspace Path: ${cwd}\n</user_info>` }] })],
      [1, m({ role: 'user', content: [{ type: 'text', text: '<user_query>\nSort the notes\n</user_query>' }] })],
      [1, m({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'q', toolName: 'AskQuestion', args: {} }] })],
    ),
  );
  db.prepare('INSERT INTO meta VALUES (?, ?)').run('0', Buffer.from(JSON.stringify({ agentId: id, latestRootBlobId: root.toString('hex'), name: 'New Agent', mode: 'default', createdAt: clock.t - 1_000, lastUsedModel: 'composer-2.5' })).toString('hex'));
  db.close();
  utimesSync(file, clock.t / 1000, clock.t / 1000);
  const s = await only(engineFor(cursor(), home, clock));
  assert.equal(s.agentLabel, 'Cursor');
  assert.equal(s.host, 'terminal');
  assert.equal(s.title, 'Sort the notes');
  assert.equal(s.projectPath, cwd);
  assert.equal(s.model, 'composer-2.5');
  assert.equal(s.status, 'waiting');
  assert.equal(s.statusDetail, 'Asked you a question');
});

# Writing an adapter

An adapter teaches Kvali to read one agent. It turns the agent's local files into normalized `AgentSession` objects (see `packages/core/src/model.ts`); the VS Code extension and the CLI render those without knowing which agent produced them.

## 1. Find the data

Before writing code, answer these from the agent's source or its files on disk:

| Question | Example (Codex) |
| --- | --- |
| Where are sessions stored, and how are files named? | `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl` (`$CODEX_HOME` overrides) |
| Append-only JSONL, or rewritten JSON? | JSONL, one `{ timestamp, type, payload }` per line |
| Where is the project path? | `session_meta.payload.cwd` |
| Where is the plan / todo list? | `function_call` named `update_plan`, arguments `{ plan: [{ step, status }] }`; newer models call it from a script (`custom_tool_call` `exec`) |
| How do turns start and end? | `event_msg` `task_started` / `task_complete` (with an `error` when it failed) / `turn_aborted` |
| Token usage: per request or running totals? Does input include cached tokens? | running totals in `token_count`; `input_tokens` includes `cached_input_tokens` |
| Anything about limits, approvals, errors? | `token_count.rate_limits.primary/secondary` |

Prefer reading the agent's open source code over guessing from one file. Note the version you checked in the adapter's header comment.

## 2. Implement

Most agents write one JSONL file per session. Extend `JsonlSessionAdapter` and implement four methods; the base class handles discovery throttling, the active-time window, incremental tailing and file truncation:

```ts
import { JsonlSessionAdapter, type AdapterContext, type Candidate } from '../adapter.ts';

interface MyState { file: string; startedAt?: number; updatedAt: number; /* … */ }

export class MyAgentAdapter extends JsonlSessionAdapter<MyState> {
  readonly id = 'my-agent';
  readonly label = 'My Agent';

  protected async discover(ctx: AdapterContext): Promise<Candidate[]> {
    // list session files with their mtime; keep it cheap (runs every 5 s)
  }
  protected createState(file: string): MyState {
    return { file, updatedAt: 0 };
  }
  protected onRecord(state: MyState, record: unknown, ctx: AdapterContext): void {
    // fold ONE parsed line into state; never throw on unexpected shapes
  }
  protected toSession(state: MyState, ctx: AdapterContext) {
    // build the AgentSession, or return undefined to hide it
  }
}
```

Agents with other layouts implement the `Adapter` interface directly:

- **Whole-file JSON, rewritten on each change**: re-read when the mtime or size changes, and fold the whole file into a summary; see `gemini-cli.ts` (legacy `.json` sessions) and `cline.ts` (Cline and Roo Code's `ui_messages.json`, which also throttles very large files).
- **One directory per conversation**: see `antigravity.ts`.
- **An editor extension's global storage**: `util/editors.ts` lists `<userData>` of every editor built on VS Code on each OS, remote servers included; scan `<userData>/User/globalStorage/<publisher.name>` and `User/profiles/*/globalStorage` (folder names are lower case). The extension passes its own editor's folder too (`extraEditorStorageDirs`). See `cline.ts`.
- **A change log of one JSON document**: replay it; see `vscode-chat.ts` (VS Code's `chatSessions/*.jsonl`).
- **One text file in the project**: see `aider.ts`. A repository can bring such a file along: read it only where it is itself in the folder, never through a link, and let none of its words reach the phone.
- **SQLite**: open the database with `ReadOnlyDb` (`util/sqlite.ts`, through the runtime's built-in `node:sqlite`; it returns `undefined` where there is none). `changed()` says whether another connection wrote since the last poll, so an idle poll costs one pragma; read only the rows whose `time_updated` moved. See `opencode.ts`. A database that holds more than sessions (Cursor's `state.vscdb` has its sign-in in it) is asked for the sessions' own keys, by name or key range, and never listed; check with `EXPLAIN QUERY PLAN` that each query uses the index, because these files grow to gigabytes. See `cursor.ts`.

The adapters, and what they were checked against:

| Adapter | File | Reads | Format checked against |
| --- | --- | --- | --- |
| Claude Code | `claude-code.ts` | `~/.claude/projects/*/<session>.jsonl`, `~/.claude/tasks/`, the plugin's heartbeat | Claude Code's current transcripts |
| Codex | `codex.ts` | `~/.codex/sessions/**/rollout-*.jsonl` | Codex 0.180.0, with models that call tools directly and from scripts, and with subagents; forks of 0.130.0 and 0.151.0 |
| Gemini CLI | `gemini-cli.ts` | `~/.gemini/tmp/*/chats/session-*.jsonl` | Gemini CLI 0.74.1 and its older JSON sessions |
| Cursor, Grok Build | `cursor.ts` | `<userData>/User/globalStorage/state.vscdb` (`composerHeaders`, `composerData:`, `bubbleId:`, `agentKv:blob:`); `~/.grok/agent-host/sessions/<id>/session.sqlite`, `~/.cursor/chats/<md5 of the folder>/<id>/store.db`; `~/.cursor/projects/*/agent-transcripts` | the formats of Cursor's SDK 1.7.0 and of the editor as of December 2026 |
| Qwen Code | `qwen-code.ts` | `~/.qwen/projects/<project>/chats/<id>.jsonl` and `<id>.runtime.json` | Qwen Code 0.31.0, run in a terminal |
| Antigravity | `antigravity.ts` | `~/.gemini/antigravity*/brain/*/` | Antigravity's brain folders |
| GitHub Copilot | `copilot.ts` | `~/.copilot/session-state/<id>/events.jsonl`, `workspace.yaml`, `inuse.<pid>.lock`, `session.db` | Copilot CLI 1.0.106 (its `session-events.schema.json`) |
| Cline, Roo Code | `cline.ts` | `<globalStorage>/<extension>/tasks/<id>/ui_messages.json` (+ `state/taskHistory.json`, `history_item.json`); Cline's SDK sessions in `~/.cline/data/sessions/` | Cline 4.0.12 (legacy) and 4.1.26 (SDK), Roo Code 3.53 |
| OpenCode, Kilo Code | `opencode.ts` | `~/.local/share/opencode/opencode.db` (`session_v2`, `session_message`, `session_part`), `~/.local/share/kilo/kilo.db` (`session`, `message`, `part`, `todo`) | OpenCode 2.2.5, Kilo Code 7.8.27 |
| VS Code's "Local" Copilot chats | `vscode-chat.ts` (through `copilot.ts`) | `<userData>/User/workspaceStorage/*/chatSessions/*.jsonl`, `globalStorage/emptyWindowChatSessions` | VS Code's own `ObjectMutationLog`; it saves a running chat about once a minute |
| Aider | `aider.ts` | `.aider.chat.history.md` in the open folders, the repositories directly inside them and the home folder | Aider 0.86.2 |
| Progress protocol | `progress-file.ts` | `<repo>/.agents/progress.md` | [PROTOCOL.md](PROTOCOL.md) |

Then add it to `createDefaultAdapters()` in `engine.ts`, to the `kvali.agents.disabled` enum in `packages/vscode/package.json`, a color to `packages/vscode/webview/styles.css` and to `agentTag` in the CLI, and, for an agent that runs in a terminal, its process to `packages/vscode/src/processes.ts`.

## 3. Rules of thumb

- **Read-only, local, cheap.** Never write to the agent's files or databases. Make no network calls, except read-only requests to the agent's own service on this computer (a loopback address) for what its files cannot tell, the way `opencode.ts` asks OpenCode for open permission prompts. `poll()` runs every 1.5 s, so read only appended bytes (`JsonlTail`) and re-read side files only when their mtime changes.
- **Be liberal in what you accept.** Agent formats change. Check types (`typeof x === 'string'`) instead of trusting shapes, and skip what you do not understand.
- **Do not double count tokens.** Find out whether usage is per request (sum it, de-duplicated by request or message id) or a running total (take the latest), and what a fork or a resumed session brings along.
- **Approvals the files don't tell**: an agent with hooks can report the prompt to Kvali's hub (`hooks/approvals.ts`, as for Codex and Gemini CLI). Such a hook only tells, goes in with the person's consent, and `ApprovalWatch` ends the wait when the call has a result or its command runs. A subagent's prompt is matched with the subagent's own calls, not with the session's.
- **Try it with the agent itself.** Its source tells the format; only a run tells what it writes by default (the plan tools of Codex and Qwen Code are off, Gemini CLI has none for its newest models, and Qwen Code's terminal records no start of a command). A small local server that answers like the model's API is enough to drive most agents through a plan, a command, an approval and a refusal.
- **Status from facts, time as a fallback.** Prefer explicit turn events. When the format has none, use `staleness()` and clear, conservative timeouts.
- **Never store prompts or code.** The session model carries titles, plan items, activity labels and numbers only.
- **Hide subagents** as separate sessions; count their tokens toward the parent when the format allows.
- **Say where the agent runs** (`host`: `terminal`, `editor` or `app`, and `pid` when the files name the process), so "Go to agent" can take the person there.

## 4. Test

Add `packages/core/test/<agent>.test.ts`. Build fixtures in code with the helpers in `test/helpers.ts` (`tmpHome`, `writeJsonl`, `appendJsonl`, `Clock`), so the test documents the format. Cover at least: a working session with a plan and activity, the transition to idle/done after appending lines, token math, and one malformed or unexpected line.

```bash
pnpm test
```

Attach a sanitized snippet of real files to your pull request (remove prompts, code and paths you do not want to share).

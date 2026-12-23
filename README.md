# Kvali

**One progress bar for every AI coding agent.**
Live task progress, the current step and the time left, tokens, cost and plan limits for Claude Code, Codex, Cursor, Gemini CLI, Antigravity, GitHub Copilot, Cline, Roo Code, Kilo Code, OpenCode, Qwen Code and Aider — and any other agent that reads `AGENTS.md`. Grouped by project, right inside VS Code, Antigravity, Cursor or Windsurf, or in your terminal, and on your phone.

<p align="center">
  <img src="docs/images/agents-dark.png" width="340" alt="Kvali's Agents view: sessions grouped by project with progress bars, current step, tokens and cost" />
  &nbsp;&nbsp;
  <img src="docs/images/agents-light.png" width="340" alt="The same view in a light theme" />
</p>

> *Kvali* (კვალი) is Georgian for "trace": every agent leaves one on disk. Kvali reads it so you never have to type "what's the progress?" again.

## Why

Long agent runs are a black box. You either babysit the chat or keep asking for a status update, which costs tokens and breaks the agent's flow. Meanwhile, every agent already writes everything Kvali needs to your disk: its plan, the tool it is running, and the tokens it spent. Kvali turns that into:

- **Progress to 100%**: the agent's own plan (Claude Code Tasks, Codex `update_plan`, Cursor's to-dos, Gemini CLI's `write_todos` and task tracker, Antigravity `task.md`, Copilot `update_todo`, Cline's focus chain, Roo Code's todo list, OpenCode's `todowrite`, Qwen Code's `todo_write`) as a progress bar with the step it is on.
- **Time left**: "~20m left", from how long the plan's earlier steps took.
- **What it is doing right now**: "Running `pnpm test` · 41s", "Editing `src/app.tsx`", the last few actions, and how long the current step is taking compared with the earlier ones ("4m of ~6m").
- **Going in circles**: when the same action fails again and again with the same error, Kvali says so, with the tokens it has cost, before it burns through your budget.
- **Go to agent**: one click from a card or a notification to the terminal, window or panel the agent runs in.
- **Stopped at a limit?** The card says which one and when it resets ("Stopped at the 5-hour limit · resets at 19:00"), and **Continue** picks the work up again: at once after the reset, by itself at the reset, or now with another model when the limit is one model's own.
- **Stuck or working?** Each working agent shows whether it is active, waiting for a long command, retrying after a connection/API error, or silent with nothing running. With the [Claude Code plugin](#claude-code-plugin) this is exact for Claude Code: thinking, writing, running a tool, waiting for you, no data from the API, or closed.
- **Work in the background counts**: agents, commands and monitors Claude Code left running keep its session "working" until each one ends ("Waiting for 1 background command"), so "finished" comes once, at the real end. A dev server or a watcher, which runs until stopped, doesn't count.
- **Goals and subagents**: a Claude Code session's `/goal` on its card, with the last check's word on it ("not yet: 2 tests fail") until it is met, and a short report of the subagents of your latest request: what each was asked to do, how it went, its tokens and time.
- **Needs you**: permission prompts and questions surface in the status bar and as notifications, including OS notifications when the editor is in the background. Codex and Gemini CLI don't write theirs to disk; a small hook of Kvali's tells it the moment one opens.
- **On your phone**: each task's progress as one silent notification that every finished step updates, and an alert when an agent needs you, finishes, fails, goes quiet or goes in circles, or a plan limit is about to run out, through the free [ntfy](https://ntfy.sh) app (iPhone and Android), a Telegram bot or a Discord channel, for every agent. See [Phone notifications](#phone-notifications).
- **Tokens and API value**: per session, per project and per day, with input, output, cache and context usage. API value is what the tokens would cost at list prices (built in for Anthropic models, configurable for others); subscriptions are not billed per token.
- **Plan limits, with a forecast**: 5-hour and weekly usage of Claude Code (through Kvali's plugin) and Codex subscriptions, and when each runs out at the current pace: "5h 72% · runs out in ~40m".
- **A daily token limit per project**: choose how many tokens a day a project may use, and Kvali tells you at 80% and at 100%. See [Daily token limit](#daily-token-limit).
- **Every project at once**: sessions are grouped by project. A project with a session that waits for you comes first, then the current workspace. The × on a finished card hides it until it is active again, and **Hide N finished** clears a project's.
- **Can't see your agent?** One command shows, for each agent, where Kvali looks for its sessions and what it found there, and what to do about it. See [Can't see your agent?](#cant-see-your-agent).
- **Share your week**: your agents' last seven days as an image to post, counts only. See [Share your week](#share-your-week).

Everything is local and read-only, with no telemetry. Kvali sends nothing anywhere unless you turn on phone notifications, and then only short status lines (agent, project, step, progress), never code or prompts. See [PRIVACY.md](PRIVACY.md).

## Supported agents

| Agent | Progress from | Current step | Tokens | Cost | Plan limits | "Needs you" |
| --- | --- | --- | --- | --- | --- | --- |
| **Claude Code** (CLI, VS Code, Desktop) | Tasks / TodoWrite | ✓ | ✓ incl. subagents | ✓ built in | ✓ 5h + weekly, with the plugin¹ | ✓ exact, with the plugin¹ |
| **Codex** (CLI, IDE, app) | `update_plan`⁹ | ✓ | ✓ incl. subagents | via `kvali.pricing` | ✓ 5h + weekly | ✓ exact, with the hook⁵ |
| **Cursor / Grok Build** (editor, `cursor-agent`, `grok`) | to-dos | ✓ | context only⁶ | — | — | ✓ |
| **Gemini CLI** | `write_todos`, task tracker¹⁰ | ✓ | ✓ | via `kvali.pricing` | — | ✓ exact, with the hook⁵ |
| **Antigravity** (the IDE's agent, and the `agy` CLI⁴) | `task.md` | ✓ | ✓ with the CLI, incl. subagents | via `kvali.pricing` | — | ✓ |
| **GitHub Copilot** (CLI, and VS Code's chats²) | `update_todo`, the session's todo table | ✓ | ✓ | ✓ Claude models built in, others via `kvali.pricing` | — | ✓ exact |
| **Cline** (any VS Code-based editor, standalone, SDK) | focus chain | ✓ | ✓ | ✓ as Cline priced it | — | ✓ |
| **Roo Code** | `update_todo_list` | ✓ | ✓ | ✓ as Roo Code priced it | — | ✓ |
| **Kilo Code** (extension and CLI) | `todowrite` | ✓ | ✓ | ✓ as Kilo Code priced it | — | ✓ questions³ |
| **OpenCode** | `todowrite` | ✓ | ✓ | ✓ as OpenCode priced it | — | ✓ exact³ |
| **Qwen Code** (CLI, editor extension) | `todo_write`⁸ | ✓ | ✓ | via `kvali.pricing` | — | ✓ |
| **Aider**⁷ | — (it keeps no plan) | ✓ | ✓ | ✓ as Aider priced it | — | ✓ |
| **Anything that reads AGENTS.md** — Windsurf, Amp, … | [`.agents/progress.md`](docs/PROTOCOL.md) | ✓ | — | — | — | ✓ |

¹ Claude Code's transcript does not record permission prompts or plan usage. **Turn on** installs Kvali's Claude Code plugin, which reports them as they happen (see [Claude Code: plugin first, hooks as a fallback](#claude-code-plugin-first-hooks-as-a-fallback)). Without it, everything else still works.
² VS Code runs new Copilot chats on the Copilot CLI's runtime by default on the desktop. Chats on its own "Local" runtime it saves about once a minute while they run, so their cards can be up to a minute behind.
³ OpenCode and Kilo Code keep their sessions in SQLite, as Cursor does, which Kvali reads with the built-in SQLite of current editors (VS Code 1.10x, Cursor, Windsurf, Antigravity) and of Node 22.13 or later for `kvali`. An open permission prompt is not in the database: Kvali asks OpenCode's local service for it; for Kilo Code it shows questions, and an approval as working.
⁴ The Antigravity CLI records each model call's tokens, and keeps each conversation's title and run status in `~/.gemini/antigravity/conversation_summaries.db`, which Kvali reads the same way, read-only: the status is exact, not a guess from the time since the last step. A subagent's conversation shows on its parent's card. Versions that record no tokens show none.
⁵ Neither writes an open approval prompt to its session file. **Turn on** adds a hook to each, which tells Kvali when a prompt opens (see [What "Turn on" does](#what-turn-on-does)). Without it, Kvali shows "Working" until you answer.
⁶ Cursor's files hold the context each chat uses, but for most chats no count of the tokens it spent. An approval shows as Cursor marks the chat; the end of a turn is read from what Cursor writes at its end.
⁷ Aider keeps its history in the project (`.aider.chat.history.md`), not in one place, so Kvali looks in the folders open in the editor, the ones directly inside them and your home folder; `kvali` looks in the folder you run it in.
⁸ Qwen Code's to-do tool is off by default, and without it Qwen Code keeps no plan. **Turn on** turns it on (`tools.todoWrite.enabled` in `~/.qwen/settings.json`; in Qwen Code: `/settings`, **Enable Todo Write**). In the terminal it does not record that it waits for an approval either: Kvali sees it from a command that has not begun or an edit that stays open, so for its other tools the card says "Working".
⁹ Codex has had this tool off by default since version 0.152, and without it Codex keeps no plan. **Turn on** turns it on (`enabled = true` under `[tools.update_plan]` in `~/.codex/config.toml`); new sessions then keep one.
¹⁰ Gemini CLI gives `write_todos` to Gemini 2 models only. Gemini 3 models can keep a plan with its task tracker alone, which Gemini CLI still calls experimental (`experimental.taskTracker` in `~/.gemini/settings.json`), so **Turn on** leaves it off; the card of a session without a plan offers it.

Kvali finds Cline and Roo Code in every editor built on VS Code (VS Code, Insiders, VSCodium, Cursor, Windsurf, Antigravity, Trae, Kiro, Positron), in editor profiles and on remote servers (SSH, WSL, containers), with no setup.

Want another agent? Adapters are small; see [docs/ADAPTERS.md](docs/ADAPTERS.md).

## Claude Code plugin

Use Claude Code without an editor (terminal, desktop app), or want exact liveness? Kvali also ships as a Claude Code plugin ([packages/claude-plugin](packages/claude-plugin)): a pane beside the chat with the plan's progress bar, the current step and its time, what Claude is doing right now and the session's tokens, plus a status line entry. It reads Claude Code's own events (the model's stream, tool calls, permission prompts), so it never has to guess whether the agent is thinking or stuck.

With the editor extension it is installed for you when you click **Turn on** (or run `kvali setup`). Without Kvali's extension or CLI, add it straight from GitHub, at the prompt of a terminal Claude Code session:

```
/plugin install kvali --marketplace webGrandpa/kvali
```

With the editor extension installed too, the plugin's heartbeat (`~/.kvali/live/claude-code/<session>.mod.json`) makes the sidebar exact for every Claude Code session, and a Claude Code that was closed or froze mid-task is reported within 30 seconds.

## Phone notifications

Follow your agents from your phone, for every agent Kvali sees:

- **Progress**: one silent notification per task, `Claude Code · storefront · 3/7` with a bar and the step it is on, updated as steps finish (at most once a minute). When the task ends, the same notification turns into "finished" or "stopped at 5/7". On Android it is updated in place; the iPhone app lists each update, silently.
- **Alerts**: an agent finished a task (two minutes or more, or any task whose progress you were following), failed, or went quiet, and a question that has waited **a minute** for your answer (high priority). A question you answer at the computer sends nothing, and neither does a stop in the middle of a plan that you pick up within a minute.

1. At the top of the Kvali view click **Get alerts on your phone** (or run **Kvali: Send Notifications to My Phone**, or `kvali phone` in a terminal). Kvali makes a private topic and shows a QR code.
2. Install the free **ntfy** app. On Android scan the code with the phone's camera. On an iPhone, or when the code opens a web search (a scanner that doesn't hand `ntfy://` links to the app), tap **+** in ntfy, put the topic in **Topic name**, leave **Use another server** unticked, and tap **Subscribe**.
3. Click **Send a test** on the card: "Kvali is connected" arrives. That's it.

- **Telegram or Discord instead (or as well)**: **Telegram** on the phone card (or `kvali phone telegram`) asks for the token of a bot you make with [@BotFather](https://t.me/BotFather), then for a one-time code you send it (pressing Start in the link Kvali opens does it), so it writes only to you. **Discord** (or `kvali phone discord`) asks for a channel's webhook URL (Channel settings → Integrations → Webhooks). The progress message is edited in place on both. `kvali phone telegram off` / `kvali phone discord off` stop one channel.
- **Who sends**: the editor window that holds the hook port (one per machine, so each event arrives once), `kvali` or `kvali watch` (no dashboard, for terminal-only setups). Kvali's Claude Code plugin sends for its own sessions by itself, with exact "needs you" and "no data from the API" alerts.
- **What a push says**: the agent, the project, the step and progress, for example "Claude Code needs you · storefront / Needs approval: Bash / 3/7 tasks · Writing tests". Never code or prompts: a session title that is only your first message stays on the computer. `kvali phone --private` leaves out project and step names too. [PRIVACY.md](PRIVACY.md) has the details, ntfy.sh's own policy included.
- **Privacy**: on ntfy.sh anyone who knows a topic's name can read it, so Kvali generates an unguessable one (80 random bits). Keep it to yourself, or use your own ntfy server: `kvali phone --server https://ntfy.example.com --token tk_…`.
- **Your choice**: the phone card has a checkbox for each kind of notification: a question that waited a minute, a task done (of any length, or only from 30 s, 2 min or 5 min), each finished step, every action live (at most twice a minute), an error, an agent gone silent or going in circles, a plan limit about to run out, a project near its [daily token limit](#daily-token-limit). In a terminal: `kvali phone --events needs-you,done,steps,actions,error,stuck,limits,budget --done-after 30`. The setup is `~/.kvali/config.json` (`phone.events`, `phone.doneAfter` in seconds). **Kvali: Stop Phone Notifications** or `kvali phone off` turns it all off.
- **ntfy.sh's daily limit**: 250 notifications a day per network address. When fewer than 50 are left, Kvali pauses the silent updates (steps, actions) and keeps the rest for alerts. Your own ntfy server has the limits you give it.
- Using Claude Code with a Pro or Max plan? Claude's own [Remote Control](https://code.claude.com/docs/en/remote-control) also shows a session in the Claude app with push notifications; Kvali adds every other agent and one view of all of them.

## Daily token limit

An agent left alone can spend a day's worth of tokens in an hour. Give a project a daily limit, and Kvali tells you before that happens:

- In the view, **Set a daily limit** under the project you work in, or **Kvali: Set Daily Token Limit…** in the Command Palette for any project. Pick a number (it shows what the project used today) or type your own: `2M`, `750k`.
- In a terminal: `kvali budget 5M` in the project's folder, `kvali budget` for today's use of every limit, `kvali budget off` to remove it.

The project then shows today's share of its limit, and the status bar shows it from 80% on. Kvali speaks twice a day at most: once at 80%, once when the limit is reached, in the editor and on your phone. A limit covers every agent that works in the folder or below it, counts the tokens as the view does (cached input included), and starts over at midnight. It is a warning, not a brake: Kvali never stops an agent. Agents that record no tokens (most Cursor chats, VS Code's "Local" chats) can't be counted. Limits are kept in `~/.kvali/config.json` (`budgets`), so every editor and the terminal share them.

## Go to agent

Each card has **Go to agent**, and so do the editor's notifications. Kvali takes you to:

1. The terminal of this window that runs the agent. It finds the agent's process under the terminals (its own process when the agent's files name it, as Copilot's do, or a `claude`, `codex`, `cursor-agent`, `grok`, `gemini`, `copilot`, `opencode`, `kilo`, `cline`, `qwen` or `aider` process started in the session's project). If more than one terminal fits, you pick.
2. The window that has the session's project open: that window comes to the front and focuses the terminal.
3. The agent's own panel, for agents that live in the editor: the session's own chat in the Claude Code extension (opened again if its tab was closed) and in Cursor, Cline, Roo Code, Kilo Code, Copilot Chat, and the views the Codex and Qwen Code extensions add.

**Kvali: Go to Agent…** in the Command Palette lists every session, the ones that need you first. The process list is read only when you ask, on your computer, with no shell in between.

## Share your week

**Kvali: Share My Week** (or **Share my week** at the top of the view) draws the last seven days of all your agents: hours of agent work, tasks done, tokens, sessions, the agents you used and a bar per day. Wide (1200×630) for X and link previews, tall (1080×1350) for LinkedIn and Instagram. Save the PNG or copy it, copy the ready post, or open X or LinkedIn with the text filled in; you post it yourself. The card holds counts only: no project names, titles or prompts, and the API value only when you tick it. In a terminal: `kvali week`, and `kvali week --svg` writes the card as SVG.

## Can't see your agent?

**Kvali: Can't See Your Agent?** (in the view's **…** menu, and as a link at the bottom of the view) checks, for every agent, the folders Kvali reads its sessions from, and says what it found in plain words: sessions it shows, a folder that doesn't exist (the agent isn't used on this computer), sessions older than `kvali.activeWindowHours`, or an agent turned off in `kvali.agents.disabled`. It also says when the window runs in WSL, over SSH or in a container (Kvali then reads the agents' folders there), when agents keep sessions inside WSL that a Windows window can't read, and that agents running in the cloud keep no files on your computer.

When an agent keeps writing to its folder while Kvali shows none of its sessions, the view says so by itself, with **Check why**. **Report a problem** on the check opens an issue with what was found (no paths), and Kvali's log (**Kvali: Show Log**) names each agent's folders and how many sessions it found.

## Install

**Editor extension** (VS Code ≥ 1.90, Antigravity, Cursor, Windsurf, VSCodium):

- Search for **Kvali** in the Extensions view: VS Code installs it from the VS Code Marketplace; Antigravity, Cursor, Windsurf and VSCodium from Open VSX.
- Or download `kvali-x.y.z.vsix` from [Releases](https://github.com/webGrandpa/kvali/releases) and run **Extensions: Install from VSIX…** (or `code --install-extension kvali-x.y.z.vsix`).
- From source: `pnpm install && pnpm package`, which writes `packages/vscode/kvali-<version>.vsix`.

Open the **Kvali** icon in the activity bar and click **Turn on** once. That is the whole setup: Kvali finds the agents on your machine, turns on "needs you" alerts and makes every agent keep a plan, so each task gets a real progress bar. Sessions from the last 24 hours appear automatically.

**Terminal** (any editor, including JetBrains):

```bash
npx @kvali/cli          # live dashboard, q to quit
npx @kvali/cli --here   # only this project
npx @kvali/cli --json   # one snapshot as JSON, for scripts
```

`npm install -g @kvali/cli` installs the `kvali` command (`kvali setup`, `kvali phone`, `kvali watch`; add `--keep-awake` to keep the computer awake while an agent works). From source: `pnpm install && pnpm build && node packages/cli/dist/kvali.mjs`.

## What "Turn on" does

One consent, everything marked and reversible (also `kvali setup` / `kvali setup off` in a terminal):

| Agent found | Change | Why |
| --- | --- | --- |
| Claude Code | Kvali's plugin, added with Claude Code's own `claude plugin` command, and `CLAUDE_CODE_ENABLE_TODO_TOOLS` in the `env` of `~/.claude/settings.json` | The live pane, exact status and "Needs you", phone alerts, and while a session has no unfinished plan, a request to keep a task list (about 100 tokens, only then). Claude Code gives its task-list tools (TaskCreate, TaskUpdate) to current Claude models only when that variable is set, and without them Claude cannot keep a plan. Kvali leaves a value you set yourself as it is, and removes its own with automatic plans off (`kvali.autoPlan`). For a Claude Code without plugins: 4 hooks in `~/.claude/settings.json`, kept beside the plugin |
| Codex | a 4-line rule in `~/.codex/AGENTS.md`, `[tools.update_plan]` turned on in `~/.codex/config.toml`, and two hooks in `~/.codex/hooks.json`: `PermissionRequest`, and `PostToolUse` for `update_plan` | Codex keeps an `update_plan` list for multi-step work, which it does only with that tool, off by default since Codex 0.152, and tells Kvali when it asks for your approval and what its plan is. A value you set yourself stays |
| Gemini CLI / Antigravity | the same rule in `~/.gemini/GEMINI.md`; for Gemini CLI, a `Notification` hook in `~/.gemini/settings.json` | `write_todos` / `task.md` for multi-step work, and "needs you" for Gemini CLI's approvals |
| Qwen Code | `tools.todoWrite.enabled` in `~/.qwen/settings.json` | Qwen Code keeps a plan only with its to-do tool, which is off by default. A value you set yourself stays |

- **Codex asks you once** to review Kvali's hooks, when a new session starts (or type `/hooks`): choose to trust them. Until then they don't run, and everything else works. Kvali never makes that choice for you.
- The hooks in Codex and Gemini CLI only tell: they hand the event to Kvali on `127.0.0.1`, which keeps nothing of it but the kind of approval, or the steps of the plan, print nothing and always succeed, so they neither allow nor refuse anything. They take a few milliseconds, a second at most, also when no Kvali runs. If you turned Kvali on before 0.8, it asks before it adds them, or turns on a plan tool. JSON settings with comments in them, which Kvali could not keep, are left alone, and it says so.
- Neither agent says when you answered. On macOS and Linux Kvali sees the approved command run, so the card goes back to "Working" within seconds; on Windows a long command may keep it at "Needs you" until it ends.
- Your own settings and text are never changed; Kvali only adds its marked entries, and removes only what lies between its own start and end markers (a section whose end marker was deleted is left as it is).
- Kvali keeps them current after updates, and **uninstalling the extension removes all of them** automatically.
- **Kvali: Turn Off** removes them while keeping the extension.
- Without a plan (before the agent writes one, or with setup off) Kvali still shows an indeterminate bar with the steps taken this turn.
- Cursor, Copilot, Cline, Roo Code, Kilo Code, OpenCode and Aider need no setup: they are read as they are.
- Agents Kvali cannot read (Windsurf, Amp, …): run **Kvali: Add Progress Protocol to AGENTS.md** in a repository.
- Codex / Gemini on API keys: add prices in `kvali.pricing` to see their API value (tokens are always shown).

## Claude Code: plugin first, hooks as a fallback

**Turn on** puts the plugin that ships with Kvali into `~/.kvali/claude-plugin` and registers it with Claude Code's own command (`claude plugin marketplace add` and `claude plugin install`), using the `claude` command inside the Claude Code editor extension when there is no `claude` on your PATH. Claude Code reads that folder in place, so when Kvali updates, new sessions run the new plugin with nothing to reinstall. Kvali first asks Claude Code to validate the plugin; a Claude Code that cannot load it gets the hooks below instead. The hooks stay beside the plugin too, for an older Claude Code in another editor (it reads the same settings but cannot load the plugin); in a session where the plugin runs, Kvali listens only to the plugin, so nothing is reported twice.

The hooks are plain `curl` commands that send the event JSON to Kvali on `127.0.0.1:47821` (bypassing any HTTP proxy) and always exit 0:

```bash
# UserPromptSubmit (synchronous, capped at 1 s, usually a few ms): may print Kvali's planning reminder
curl -s --noproxy '*' -m 1 --connect-timeout 0.3 -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:47821/v1/events/claude-code || true
# Notification, Stop, SessionEnd (async, fire and forget)
curl -s --noproxy '*' -m 2 -o /dev/null -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:47821/v1/events/claude-code || true
```

- When no editor with Kvali is running, nothing answers and Claude Code continues as if the hooks did not exist.
- Kvali stores only the event name, session id, notification type and message in `~/.kvali/live/`. Prompts, tool inputs and code are never stored. The planning reminder is a fixed text and never contains anything from your prompt.
- Claude Code reports when a permission prompt appears, but not the moment you approve it. Kvali clears "Needs you" as soon as the transcript moves on, so a long command you approved may show "Needs you" until it finishes.
- Set `kvali.autoPlan` to `false` to keep the alerts but stop the planning reminder (the plugin reads the same setting from `~/.kvali/config.json`).

## Settings

| Setting | Default | |
| --- | --- | --- |
| `kvali.scope` | `all` | `all` projects (this workspace first) or only `workspace` |
| `kvali.activeWindowHours` | `24` | How far back sessions are shown |
| `kvali.staleAfterMinutes` | `30` | A working session that goes quiet this long is marked stale |
| `kvali.notifications.onFinish` | `true` | Notify when an agent finishes |
| `kvali.notifications.onNeedsInput` | `true` | Notify when an agent needs you |
| `kvali.notifications.system` | `true` | Also use macOS / Linux notifications when the editor is in the background |
| `kvali.statusBar.enabled` | `true` | Status bar item for this workspace |
| `kvali.autoPlan` | `true` | Remind Claude Code to keep a plan while a session has none, and keep the plan tools of Codex and Qwen Code on |
| `kvali.continueIn` | `auto` | Where Resume and Continue open a Claude Code session: Claude Code's panel for sessions that ran there (`auto`), the panel for every session of the open folder (`panel`), or a terminal (`terminal`) |
| `kvali.keepAwake` | `whenPluggedIn` | Keep the computer from idle sleep while an agent works: `whenPluggedIn`, `always` (on battery too) or `off`; it may sleep a minute after the last agent stops |
| `kvali.cost.show` | `true` | Show API value (what the tokens would cost at API list prices) |
| `kvali.pricing` | `{}` | Prices in USD per million tokens, e.g. `{ "gpt-5.5*": { "input": 1.25, "output": 10, "cacheRead": 0.125 } }` |
| `kvali.agents.disabled` | `[]` | Agents Kvali should not read |
| `kvali.antigravity.brainDirs` | `[]` | Extra Antigravity data folders |
| `kvali.hooks.port` | `47821` | Local port for agent hooks |

## How it works

```
 Claude Code ─┐ ~/.claude/projects/*.jsonl, ~/.claude/tasks/
 Codex ───────┤ ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 Cursor ──────┤ <editor>/User/globalStorage/state.vscdb, ~/.grok, ~/.cursor
 Gemini CLI ──┤ ~/.gemini/tmp/*/chats/session-*.jsonl
 Qwen Code ───┤ ~/.qwen/projects/*/chats/*.jsonl
 Antigravity ─┤ ~/.gemini/antigravity-ide/brain/*/, ~/.gemini/antigravity/ (agy)
 Copilot ─────┤ ~/.copilot/session-state/*/events.jsonl          ┌──────────────┐    ┌───────────────────┐
 Cline, Roo ──┤ <editor>/User/globalStorage/<ext>/tasks/*/  ──▶ │ @kvali/core  │──▶ │ VS Code extension │
 OpenCode ────┤ ~/.local/share/opencode/opencode.db (read-only)  │ engine       │    │ CLI dashboard     │
 Kilo Code ───┤ ~/.local/share/kilo/kilo.db (read-only)          │ (normalizes) │    │ Claude Code pane  │
 Aider ───────┤ <repo>/.aider.chat.history.md                    │              │    │                   │
 AGENTS.md ───┘ <repo>/.agents/progress.md                       └──────────────┘    └───────────────────┘
 plugin/hooks ─▶ ~/.kvali/live/ (heartbeat, events, limits) ─────────────▲
```

- `packages/core` is editor-agnostic. Each adapter reads its agent's files incrementally (only appended bytes, changed files or changed rows) and produces one normalized `AgentSession` model: status, plan, current activity, tokens, cost, context and limits.
- It polls every 1.5 s (`kvali.pollIntervalMs`). On macOS and Windows it also watches the folders of Claude Code, Codex, Gemini CLI and Antigravity, so a new session, or one resumed from any day's folder, shows the moment the agent writes it.
- `packages/vscode` renders the model as a sidebar view, a status bar item and notifications.
- `packages/cli` renders the same model in a terminal.

## Development

```bash
pnpm install
pnpm test        # adapter and engine tests (node:test, no extra deps)
pnpm typecheck
pnpm build
```

Press <kbd>F5</kbd> in VS Code to launch an Extension Development Host. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © 2026 Giorgi Khiladze. Kvali bundles [Preact](https://preactjs.com) and [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator), both MIT-licensed: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

[Privacy](PRIVACY.md) · [Security policy](SECURITY.md)

Kvali is an independent open-source project, not affiliated with or endorsed by Anthropic, OpenAI, Google, Microsoft or the makers of the other tools it works with. Claude Code, Codex, Cursor, Grok Build, Gemini CLI, Antigravity, GitHub Copilot, Cline, Roo Code, Kilo Code, OpenCode, Qwen Code, Aider, VS Code, Windsurf, Telegram, Discord and the other product names here are trademarks of their owners, used only to say what Kvali works with.

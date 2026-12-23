# Changelog

## 0.8.0 — 2026-12-23

- **Four more agents.**
  - **Cursor**, now also called **Grok Build**: the editor's chats and the terminal agent (`cursor-agent`, `grok`). The to-do list becomes the progress bar, with the step and the action it is on, the context it uses, its goal and its subagents, and "needs you" when Cursor waits for your approval or your answer. Go to agent opens the chat itself when Kvali runs in the same window. Cursor's files hold no token counts for most chats, so those cards say "tokens n/a".
  - **Qwen Code**: the plan, the current action, tokens, context, `/goal`, subagents, and "needs you" for questions and for the commands and edits it asks about. Its to-do tool is off by default, and without it Qwen Code keeps no plan: **Turn on** turns it on in `~/.qwen/settings.json`, and **Turn Off** takes that back.
  - **Aider**: the request it works on, its edits, commits and commands, tokens and cost as Aider counts them, and "needs you" when it asks before it runs a command. Aider keeps no plan, so its cards show the steps without a percentage. Kvali finds it in the folders you have open.
  - **VS Code's own "Local" Copilot chats**, beside the ones on the Copilot CLI's runtime that Kvali already read. VS Code saves these about once a minute while they run, so their cards can be up to a minute behind.
- **Codex has its progress bar again.** Since version 0.152 (September 2026) Codex has its plan tool, `update_plan`, off by default, and without it it keeps no plan: its cards lost their percentage. **Turn on** now turns the tool on in `~/.codex/config.toml`, and **Turn Off** takes that back; a value you set there yourself stays. Codex's newer models set the plan from short scripts, which Kvali now reads, and a small hook tells it the plan when a script works it out as it runs. A card whose agent keeps no plan because its tool is off says so, with **Turn it on**.
- **Codex and Gemini CLI say when they wait for your approval.** Neither writes it to its session file, so a prompt could sit there unseen while the card said "Working". Kvali now adds a hook to each, which tells it the moment the prompt opens, a subagent's too: the card, the status bar, the notifications and the phone say "Needs approval: Shell", and go back to "Working" when the command runs or its result arrives. The hook only tells; it can't allow or refuse anything. If you turned Kvali on before, it asks you once before it adds anything to these agents' settings. Codex runs new hooks only after you trust them: it asks when a new session starts (or type `/hooks`).
- **The rest of what Codex does, on its card.** Its subagents' tokens count for the session, and it stays "Working" while one of them still works. A question Codex asks in Plan mode says "Asked you a question". A turn that failed says why, where current versions of Codex left the card at "Idle", and one stopped by the usage limit says "Stopped at the 5-hour limit · resets at 19:00", with **Continue**. While Codex waits for a long command the card shows that command. A forked thread counts its own tokens only, and is no longer taken for the thread it came from.
- **A daily token limit for a project.** Click **Set a daily limit** under a project in the view (or run **Kvali: Set Daily Token Limit…**, or `kvali budget 5M` in its folder) and choose how many tokens a day it may use. The project then shows today's share of it, and Kvali tells you once at 80% and once at 100%: in the editor, in the status bar, and on your phone. It counts every agent that works in the folder. It is a warning, not a brake: Kvali never stops an agent.
- **Gemini CLI's cards follow its newest versions.** The title could read `<session_context>`, which is the CLI's own first message, a session showed "Working" before you had asked anything, each tool's result counted as a new request, so the card's steps and time began again with every one, and a turn you stopped by refusing a command stayed "Working". Gemini CLI gives its Gemini 3 models no plan tool but its task tracker, which it still calls experimental: Kvali reads that tracker's tasks, and the card of a session without a plan offers to turn it on.
- **Phone setup says what to do when the QR code opens a web search.** Some scanners, Google Lens among them, don't hand the code's `ntfy://` link to the ntfy app and search the web for it instead, and the steps for adding the topic by hand were written for iPhones only. The phone card now gives them to everyone: in ntfy tap **+**, put the topic in **Topic name**, leave **Use another server** unticked, and tap **Subscribe**. The topic is shown large enough to read off the screen. The same in `kvali phone`.
- **Claude Opus 5.6 and Sonnet 5.6 have their prices** ($4 / $20 and $2 / $10 per million tokens), and Fable 5.2 its fast mode's. **Continue** offers the new models when a session stopped at the limit of another one.
- In a narrow side bar a project's name no longer disappears behind its badges.

## 0.7.11 — 2026-12-04

- **Can't see your agent?** A new command (in the view's **…** menu, and a link at the bottom of the view) checks, for every agent, the folders Kvali reads its sessions from and says what it found, in plain words: the sessions it shows, a folder that doesn't exist because the agent isn't used on this computer, a last session older than the hours Kvali shows (`kvali.activeWindowHours`), or an agent turned off. It says when the window runs in WSL, over SSH or in a container, when agents keep sessions inside WSL that a Windows window can't read, and that agents running in the cloud keep no files on your computer. When an agent keeps writing to its folder while Kvali shows none of its sessions, the view says so by itself, with **Check why**. Kvali's log names each agent's folders and how many sessions it found, and **Report a Problem** includes the check, without paths.
- **The sessions that wait for you come first.** A project with a session that waits for your answer or approval now comes before every other, the current workspace too, with "1 waiting" beside its name. In the Workspace scope, a line says when a session elsewhere waits for you.
- **Hide what you are done with.** A finished card has a × that hides it until it is active again, and each project has **Hide N finished**. The hidden ones are counted at the bottom of the view, with **Show them**; their tokens still count toward today. A session that works or waits for you is never hidden.
- **Background commands and monitors count as work.** When Claude Code ended its answer while a command it had sent to the background (a test run, a build) or a monitor still ran, the session said "Idle", and "finished" came too early. Now it stays "Working" ("Waiting for 1 background command") until each one ends, is stopped, or a monitor reaches its deadline, as background agents already did. A command that runs until stopped, such as a dev server or a watcher, doesn't count: Kvali tells it by its command line and by what it prints when it starts ("Local: http://localhost:5173").
- **A session's goal on its card.** A Claude Code session with a `/goal` shows it ("Goal: all tests in test/auth pass"), with the last check's word on it ("not yet: login.test.ts still fails") and how many checks it took once it is met. While the goal is checked, and while Claude goes on toward it, the session stays "Working" rather than flickering to "Idle" between rounds; a goal that has paused (an error, a limit) says so.
- **The Antigravity CLI (`agy`): title, status and tokens.** A conversation of the `agy` command now has the title the CLI gives it ("Local Host Mobile View Issue"), and its status comes from the run status the CLI writes for each conversation: "Idle" the moment a run ends, and "Working" through a long step, where Kvali used to guess from the time since the last step. Its tokens and model show, counted from each of the model's steps, with the context it uses; Kvali reads the CLI's `conversation_summaries.db` read-only, with the editor's built-in SQLite. A subagent the conversation started (a browser agent, say) no longer shows as a card of its own: it is listed on its parent's card, and its tokens count there.
- **A short report of the subagents.** A card lists the subagents of your latest request: what each was asked to do, whether it is running, done, failed or was stopped, and its tokens and time ("Subagents · 1 running · 2 done"). For Claude Code and the Antigravity CLI, in `kvali` too.
- A tool call that stops a background task is now listed among the card's latest actions, not taken for a change to the plan.

## 0.7.10 — 2026-11-29

- **A session shows the moment the agent writes it.** Kvali looked for new sessions every few seconds, and for one resumed in an older day's folder (Codex keeps writing a resumed session where it began) only once a minute. On macOS and Windows it now watches the folders of Claude Code, Codex, Gemini CLI and Antigravity, and looks again as soon as something in them changes: a new or resumed session shows within a moment, and its card follows the agent without waiting for the next poll. Where a folder can't be watched, and on Linux, Kvali polls as before. Its log (Kvali: Show Log) names the folders it watches.
- **Codex Desktop's cards read as they should.** A thread whose first message carried pasted files was titled "# Files pasted by the user:", the heading Codex Desktop puts over them; the title is now your request. Codex Desktop runs its commands from short pieces of JavaScript (`tools.exec_command({ cmd: … })`), and the card showed the start of that code; it now shows the command itself, such as `Get-Content infra/docker/test_api.py`.

## 0.7.9 — 2026-11-28

- **Codex Desktop's checks are no longer sessions.** Under "approve for me", Codex Desktop asks a helper thread of its own, its guardian, about each command. Kvali showed every such check as a session: several "Untitled session" cards that sat idle while the real thread worked. They are no longer shown. The thread itself now has its title, from your first message (Codex Desktop writes messages differently from the Codex CLI), and its commands show on the card.
- **Different commands failing in a row are no longer a loop.** Codex Desktop's commands reached Kvali without their command lines, so six different commands failing one after another looked like one command failing six times, and the card could warn that the agent was going in circles. Each command now counts on its own, also two long scripts that begin alike, and a new message from you ends the count.
- **Resume says so when the codex command isn't installed.** Codex Desktop and Codex's editor extension bring their own copy of Codex, so `codex` is often not a command in the terminal, and Resume ended in "The term 'codex' is not recognized". Kvali now checks first, and says to continue in the Codex app or panel, or how to install the Codex CLI. Go to agent is no longer offered for a Codex Desktop session: Kvali cannot take you into the app.

## 0.7.8 — 2026-11-28

- **A session a plan's limit stopped says so, and continues with one click.** When Claude Code stopped at the 5-hour limit, the weekly limit or a model's own (the Fable limit), the card said "Idle" and nothing more. Now it says "Stopped at the 5-hour limit · resets at 19:00", so does the status bar, and the card has **Continue**. After the reset, Continue picks the work up again at once: the session opens with "Continue where you left off" already sent. Before the reset, pick "Continue at 19:01" and Kvali continues it by itself once the limit resets, while the editor is open, or, when the limit is one model's own, continue now with another model. Claude Code also continues a session that is still open by itself at the reset ("Continue automatically at usage limit" in its `/config`); Kvali then sends nothing more.
- **Resume opens a session of Claude Code's panel in the panel.** A session started in Claude Code's editor panel opened as a second copy in a terminal, beside the one still open in the panel, and the two wrote into one conversation. Resume now opens it in Claude Code's panel, also after a terminal took it up; there Continue types the message into the box, and you press Enter. `kvali.continueIn` chooses where both open a Claude Code session: `auto` (the panel for sessions that ran there), `panel` or `terminal`.
- **Codex sessions resumed days after they began show again.** Codex keeps writing a resumed session into the folder of the day it began, and Kvali looked only into the last two days' folders, so a session picked up again (`codex resume`, the thread list) stayed hidden, "No agent activity", while it worked. Kvali now also looks through older folders, once a minute, for sessions written lately. A reverted thread's session keeps its thread's id.

## 0.7.7 — 2026-11-27

- **The computer stays awake while an agent works.** A long run no longer stops halfway because the Mac or PC went to sleep while you were away. While any agent Kvali sees is working (Claude Code, Codex, Gemini CLI, Antigravity, Copilot, Cline, Roo Code, Kilo Code, OpenCode), Kvali keeps the computer from idle sleep, and lets it sleep again a minute after the last one stops. A coffee cup in the status bar shows when it does. It is on by default while the computer runs on mains power: set `kvali.keepAwake` to `always` to hold it on battery too, or `off`. The display still turns off, and closing a laptop's lid still puts it to sleep. A session that has gone quiet for ten minutes with nothing running doesn't count, so a stuck one can't keep the computer up. In the terminal: `kvali --keep-awake` or `kvali watch --keep-awake` (`--keep-awake=always` on battery too). It uses `caffeinate` on macOS, `systemd-inhibit` on Linux and the system's own power request on Windows, and each ends by itself if Kvali stops.
- **Claude Fable 5.2 has its price.** Claude Code's default Fable model since 2.1.321 ($8 / $40 per million tokens, $0.20 cached) showed no cost on the cards.

## 0.7.6 — 2026-11-11

- **/compact no longer starts a turn that never ends.** After a compaction Claude Code writes a summary of the conversation as a user message. Kvali took it for a new prompt and showed the session "Working · 0 steps", then "No output for 22m… it may be stuck", though Claude had finished and nobody had asked anything. The summary no longer counts as a prompt or as the session's title, and a turn whose context fills up mid-way goes on as one turn.

## 0.7.5 — 2026-11-11

- **An API error Claude Code retries is no longer shown as the session's error.** When a request failed and Claude Code was about to try it again (an overloaded API, a dropped connection), the card said "Error" with "[object Object]" while Claude worked on. Now it stays "Working" and says what happened, such as "Overloaded (529)", with the attempt; only an error that ends the turn shows as an error, and once Claude works again the card follows. Error messages from Claude Code, Antigravity and Cline read as words, never "[object Object]".

## 0.7.4 — 2026-11-11

- **A Claude Code turn that ends without last words ends on the card too.** When Claude finished a turn right after a tool, with nothing more to say, Claude Code wrote no last message, and Kvali kept the session "Working", then warned "No output for 22m… it may be stuck" while Claude was waiting for you. Kvali now ends the turn on Claude Code's own record of it, and where Kvali's Claude Code plugin runs, on the plugin's word that the turn ended.
- A background command's result that arrives after a turn has ended, and that Claude does not answer, no longer keeps the session "Working": after two minutes with no answer it is idle again.

## 0.7.3 — 2026-11-10

- **Time left no longer guesses for a step that runs long.** A step that had run for 30 minutes, in a plan whose earlier steps took a minute and a half, showed "~1m left": Kvali counted it as nearly done. Now a step past twice its usual time shows no estimate (the card still says it is slower than the earlier steps), and one just past its usual time still counts a quarter of a step. On the cards, in the status bar, `kvali`, the Claude Code pane and the phone.
- **A subagent's plan no longer takes over the session's.** When a subagent Claude started kept a to-do list of its own, Kvali's Claude Code plugin showed that list as the session's plan ("6/6 · 100%" while the session was at 3 of 5), in its status line, its pane and the phone's progress notification. The plugin and the editor now follow the session's own plan, and leave out tasks a subagent adds to the session's task list. An agent team's shared list still counts.

## 0.7.2 — 2026-11-09

A security release: an independent review of Kvali found ways a project's files, a web page or another program could misuse it. Each is fixed below, and kept fixed by tests.

- **Phone notifications never carry command lines.** An approval now says only what kind it is ("Needs approval: run a command"), and "going in circles" names the action, not its command. A project's `.agents/progress.md` no longer words a notification: its note for "waiting" stays on your computer, and an agent name in it that is more than a short name is sent as "An agent".
- **Turning Kvali off never removes your text.** Kvali's start and end markers count only on lines of their own, outside code blocks, and a section whose end marker is gone is left as it is; before, Turn Off removed everything after the start marker. Files Kvali changes (`~/.claude/settings.json`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, its own settings) are written beside them and renamed into place, so they are never left half-written, and keep their permissions and their links when they were links; instruction files keep their Windows line endings. `~/.kvali`, Kvali's settings and its backups are readable only by your user account.
- **Text from files is only text.** Titles, steps, actions and messages have terminal escape sequences, control characters and invisible or direction-changing characters removed before Kvali shows or sends them, so a file cannot clear or recolor your terminal, write your clipboard, or make a name read differently from what it is. The week card's SVG escapes every name.
- **Files cannot slow Kvali down or hide an agent.** Every pattern Kvali matches in agents' and projects' files runs in linear time. A transcript line over 8 MB is skipped, a progress file is read up to 2,000 characters a line and 500 steps, and plan-limit readings from the future are dropped. An unexpected error in one refresh no longer stops the ones after it. One record Kvali cannot read leaves out that record, where before it could hide all of the agent's sessions. A project's progress files are read only from inside the project (never through a link out of it), the 20 most recent at most, and one joins an agent's card only when it names that agent ("Claude Code" or "Claude"), not when its name merely appears in the agent's.
- **The hook endpoint takes requests from hooks only.** It refuses requests a browser marks as sent by a web page and any type but `application/json`, so a page can no longer post an event to it as "text/plain", and it drops slow or idle connections. Its files are readable only by you.
- **Settings a project cannot change.** The hook port, the folders Kvali reads Antigravity's plans from, automatic plans, prices, the agents turned off and the polling interval are user settings only: a repository's `.vscode/settings.json` no longer sets them. Numbers are kept within their ranges, and a price with a typo is ignored instead of turning costs into NaN.
- **Go to agent and Resume** open folders and start terminals only in local folders that exist, never on a network share, hand another extension only a plain session id, and check what other Kvali windows report. The Kvali view can run only its own commands.
- **Telegram pairs with a code.** Kvali shows a one-time code (pressing Start in the link it opens sends it) and pairs with the chat that sends it, after you confirm the chat's name; before, the first message anyone sent the bot would do.
- **Kvali: Report a Problem** lists agent versions only when they are version numbers, and removes your home folder from error messages whole, a user name with a space in it included.
- `kvali`: `--window` and `--port` must be numbers in range, and `kvali week --svg` does not write through a link.
- Releases: every GitHub Action is pinned to a commit, checkouts keep no credentials, CI runs with read-only permissions, and Dependabot keeps the pins current.
- The README said the plan request costs ~60 tokens; it is about 100.

## 0.7.1 — 2026-11-09

- **Claude Code's progress bar fills again with current Claude models.** Recent Claude Code gives its task-list tools (TaskCreate, TaskUpdate) only to models up to Opus 4.7 and Sonnet 4.6, unless `CLAUDE_CODE_ENABLE_TODO_TOOLS` is set. With a newer model Claude could not keep a plan: it searched for the tools, found none, and the card showed only the moving bar. With automatic plans on, Kvali now sets that variable in `~/.claude/settings.json`, for Claude Code sessions started from then on. A value you set yourself is left as it is; Turn Off, or automatic plans off (`kvali.autoPlan`), removes Kvali's. When the tools are not there, the plan request now stops after one search.
- With Kvali in two editors, the one not updated yet no longer puts its older Claude Code plugin back each time it starts.

## 0.7.0 — 2026-11-08

- **Five more agents, with no setup**: GitHub Copilot (the Copilot CLI, and VS Code's Copilot chats that run on the same agent runtime), Cline, Roo Code, Kilo Code and OpenCode. Their plans become progress bars (Copilot's `update_todo` and todo table, Cline's focus chain, Roo Code's todo list, OpenCode's and Kilo Code's `todowrite`), with the step they are on, tokens and API value as each agent priced them, and "needs you" for approvals and questions: exact for Copilot and OpenCode, after three seconds for Cline and Roo Code (a step they approve by themselves passes at once). Cline and Roo Code are found in every editor built on VS Code (VS Code, Cursor, Windsurf, Antigravity, VSCodium, …), editor profiles and remote servers included. OpenCode and Kilo Code keep their sessions in SQLite, which Kvali reads with the editor's built-in SQLite (current VS Code, Cursor and Windsurf; Node 22.13 or later for `kvali`).
- **Time left**: a working agent with a plan shows how long the rest should take, "~20m left", from how long its earlier steps took: on the card, in the status bar, the Claude Code plugin's pane, `kvali` and the phone's progress notification.
- **Plan limits with a forecast**: Claude Code's 5-hour and weekly limits (through Kvali's Claude Code plugin) and Codex's, with when each runs out at the pace of the last hour, if that comes before it resets: "5h 72% · runs out in ~40m". At the top of the view, in the status bar and in `kvali`, and a phone notification when one is about to run out (the new **limits** choice).
- **Going in circles**: when an agent's same action fails again and again with the same error (four times in a row, or eight failures of any kind), its card says so with the tokens it cost, and an editor notification (and the phone's **stuck** choice) suggests giving it a hint. For Claude Code, Codex, Copilot, Cline, Roo Code, Kilo Code and OpenCode.
- **Go to agent**: one click on a card, or **Go to agent** on a notification, takes you to the terminal that runs the agent (Kvali finds its process), the window that has its project open, or the agent's own panel: the session's own chat in the Claude Code extension, opened again if you closed its tab, Cline, Roo Code, Kilo Code, Copilot Chat, and the views of the Codex extension. **Kvali: Go to Agent…** lists every session, those that need you first. The card's "Open" link is now "Transcript".
- **Plans in current Claude Code**: Claude Code keeps its task tools (TaskCreate, TaskUpdate) behind ToolSearch, where a model asked for a plan often does not find them, so the card's bar only moved back and forth ("% appears as soon as the agent writes its plan"). With automatic plans on, Kvali's plugin keeps them in Claude's tool list from a session's start, the plan request (hooks too) says how to load them otherwise, and a turn that began without a plan (a resumed session, a prompt the model planned nothing for) is asked for one once, after six tool calls, beside a tool's result. Kvali's hooks also stay beside its plugin now, so a Claude Code that cannot load the plugin (an older one in another editor, such as Antigravity's) still gets the plan request, and Kvali writes Claude Code's settings only when its hooks there need to change.
- **Telegram and Discord**: the same notifications through a Telegram bot of your own or a Discord channel's webhook, besides ntfy or instead of it, with the progress message edited in place. Set them up from the phone card, or with `kvali phone telegram` and `kvali phone discord`.
- **Share my week**: **Kvali: Share My Week** draws your agents' last seven days as an image: hours of agent work, tasks done, tokens, sessions, the agents you used and a bar per day, wide for X and link previews or tall for LinkedIn and Instagram. Save or copy it with a ready post, or open X or LinkedIn with the text filled in. Counts only: no project names, titles or prompts. In a terminal: `kvali week` (`--svg` writes the card).
- Model ids written with a dot (`claude-sonnet-4.5`) get Anthropic prices.

## 0.6.8 — 2026-11-06

- **Agents in the background count as work.** When Claude ended its answer while agents it had started in the background worked on, Kvali showed the session as Idle and sent "finished". Now the session stays "working" ("Waiting for 2 background agents") until each one reports back, and the "finished" notification, on the phone too, comes once at the real end, timed from the start. A workflow run in the background counts the same way, and its agents' tokens are added to the session.
- The subagent count on a card no longer lights up for old subagents right after Kvali starts.

## 0.6.7 — 2026-11-02

- **A turn's clock starts with each run.** When something other than your prompt set Claude Code going (a scheduled wake-up, a PR or task notification, a slash command), Kvali counted the time and steps from your last prompt, so a session woken after two days showed "9 steps · 2d 8h". A turn now starts whenever the agent sets off again after its last turn ended.

## 0.6.6 — 2026-11-01

- **No false "Needs you" in auto mode.** In Claude Code's auto mode a classifier approves or blocks most actions by itself, and Kvali's plugin took each of those checks for a question to you. Now a call shows "Needs you" only when Claude Code puts it to you: an ask rule or a hook's ask, and the prompts auto mode falls back to (after its classifier blocks three in a row, say).
- **Calmer editor notifications**: a "needs you" notification waits 5 seconds, so a question answered or settled in that time sends nothing, and comes at most once a minute per session. The status bar shows every question as before.

## 0.6.5 — 2026-11-01

- The extension is listed as "Kvali — AI Agent Progress Tracker", so a search for a progress tracker finds it.

## 0.6.4 — 2026-11-01

- **`kvali setup` from npm installs the Claude Code plugin again.** Since 0.6.0 the npm package was missing the plugin's manifest (`.claude-plugin/`), so a setup from the terminal fell back to hooks. The release workflow now keeps that folder, and it stops before publishing an npm package without it.
- The Marketplace and Open VSX pages open with a short demo of Kvali at work.

## 0.6.3 — 2026-11-01

- **Your prompts stay on your computer.** When an agent gives a session no title of its own, Kvali titles it with your first message; phone notifications now leave such a title out.
- **Licenses and policies**: the extension and the npm package include `THIRD_PARTY_NOTICES.md`, the licenses of the two libraries they bundle (Preact and qrcode-generator), and the release build stops when a bundled library is missing from it. New `PRIVACY.md` (what Kvali reads, writes and sends) and `SECURITY.md` (how to report a vulnerability privately). The Claude Code plugin ships its MIT license.
- **Kvali: Report a Problem** removes file paths from the error messages it quotes.
- The hook endpoint on 127.0.0.1 refuses requests addressed to any other host name, so a web page cannot reach it through DNS rebinding.

## 0.6.2 — 2026-11-01

- **Choose what reaches your phone.** The phone card has a checkbox for each kind of notification: a question that waited a minute, a task done, each finished step, every action, an error, an agent gone silent, and how long a task must be to be worth one (any length, 30 s, 2 min or 5 min). In a terminal: `kvali phone --events needs-you,done,steps,actions,error,stuck --done-after 30`. The Claude Code plugin follows the same choices.
- **Every action, live**: what the agent is running right now, in the task's one silent notification, at most twice a minute.
- ntfy.sh allows 250 notifications a day per network address. When fewer than 50 are left, Kvali pauses the silent updates so alerts still get through.

## 0.6.1 — 2026-10-31

- The extension's listing has a plainer name and keywords: "Kvali — AI Agent Progress".
- The release and CI workflows use the current GitHub Actions (Node 24).
- The Claude Code plugin's version follows Kvali's, so a plugin installed from GitHub (`/plugin install kvali --marketplace webGrandpa/kvali`) gets each release with `claude plugin update`.

## 0.6.0 — 2026-10-31

- **Turn on installs Kvali's Claude Code plugin** with Claude Code's own `claude plugin` command (found inside the Claude Code editor extension when there is no `claude` on PATH). No terminal step, and Kvali keeps the plugin updated: Claude Code reads it in place from `~/.kvali/claude-plugin`.
- **One connection per agent**: with the plugin on, Kvali removes its Claude Code hooks; they remain only as the fallback for a Claude Code that cannot load plugins. Existing setups move over by themselves.
- Automatic planning lives in the plugin (it follows `kvali.autoPlan`). Turn Off and uninstalling remove the plugin too.
- The CLI ships the plugin as well: `kvali setup` installs it.
- Release automation: one version tag publishes to the VS Code Marketplace, Open VSX, npm (`npx @kvali/cli`) and a GitHub release (see RELEASING.md).
- **Progress on your phone**, on by default: one silent notification per task with a progress bar and the current (or next) step, updated as steps finish, at most once a minute; when the task ends the same notification turns into "finished" or "stopped at 5/7" (ntfy updates it in place on Android; the iPhone app lists each update). The **Progress** switch in the phone card or `kvali phone --no-steps` turns it off. Setups saved by 0.5 get it too.
- **A question reaches the phone only after a minute without an answer**, and so does a stop in the middle of a plan: answered at the computer, it sends nothing. Before, every permission prompt was a high-priority push.
- **Fixed: only the test notification reached the phone.** "Finished", "went quiet" and "API trouble" are about time passing, but the editor and `kvali watch` looked for them only when an agent's data changed, which after a finished task it no longer does. They now look every few seconds as well (and never act on an older snapshot after a newer one).

## 0.5.1 — 2026-10-31

- Phone notifications are found at the top of the Agents view: "Get alerts on your phone" until they are set up, then "Phone alerts on · Show QR code". The card scrolls into view when it opens.

## 0.5.0 — 2026-10-31

- **Phone notifications** through the free ntfy app (iPhone and Android): "needs you", a long task finished or stopped mid-plan, an error, API trouble, a quiet or vanished agent, and optionally each finished step, for every agent. One command sets it up with a QR code (**Kvali: Send Notifications to My Phone** or `kvali phone`); one window per machine sends, so each event arrives once.
- `kvali watch`: hooks and phone notifications without the dashboard, for terminal-only setups.
- The Claude Code plugin (0.2.0) sends its own session's notifications with exact timing, and tells the extension so nothing arrives twice.

## 0.4.0 — 2026-10-31

- **Kvali for Claude Code**, a plugin (`packages/claude-plugin`): a pane beside the chat with the plan's progress bar, the current step and its time, what Claude is doing right now and the session's tokens, in the terminal, the desktop app and the VS Code extension. It reads Claude Code's own events (the model's stream, tool calls, permission prompts, compaction), so "thinking for 6 minutes" and "no data from the API for 1m 30s" are facts, not guesses.
- The extension reads the plugin's heartbeat: exact liveness in the sidebar for Claude Code sessions, "Needs you" without hooks, and a warning within 30 seconds when a working Claude Code was closed or froze.

## 0.3.0 — 2026-10-31

- **Progress inside the current step**: time on the step compared with the plan's earlier steps ("4m of ~6m"; amber when it runs long) and the number of actions taken on it. For Claude Code this also works after a long conversation is compacted, using the task files' timestamps.
- **Is it stuck?** A liveness line on every working card: active, waiting for a long command, thinking, connection/API problem with retry count, or "no output for 9m and nothing is running". The status bar shows a warning in the last two cases.
- **Latest actions**: the agent's last three tool calls with their durations (Claude Code, Codex, Antigravity).
- A `.agents/progress.md` written by Claude Code, Codex, Gemini or Antigravity now merges into that agent's card instead of showing a second card without live data; the AGENTS.md protocol tells those agents to use their built-in plan tools instead.
- The context meter reads "context 43%" instead of "ctx", and its tooltip explains what the context window is and what happens near 100%.
- README screenshots show the current panel.
- **Kvali: Add Progress Protocol to AGENTS.md** updates an older Kvali section in place, and setup keeps the global plan rules current the same way.

## 0.2.0 — 2026-10-31

- **One-click setup.** A "Turn on" card (or `kvali setup`) finds Claude Code, Codex, Gemini CLI and Antigravity and enables alerts and automatic plans in one step. Kvali keeps the setup current after updates and removes all of it when the extension is uninstalled. "Kvali: Turn Off" undoes it on demand.
- **Automatic plans for Claude Code without editing CLAUDE.md**: while a session has no unfinished plan, the prompt hook returns a short planning reminder.
- Hooks bypass HTTP proxies (fixes alerts for users with `http_proxy` set).
- "Kvali: Report a Problem" opens a pre-filled GitHub issue with agent versions and parser stats, never prompts or code.
- Sessions record the agent version; cost is labeled "API value".
- Removed the manual "Ask for a plan" step.

## 0.1.0 — 2026-10-31

First release.

- Agents view: sessions from every project with plan progress, current step and activity, tokens, cost, context usage and plan limits; this workspace first.
- Adapters: Claude Code (Tasks, TodoWrite, subagent tokens), Codex (plan, tokens, 5h/weekly limits), Gemini CLI (todos, tokens, approvals), Antigravity (`task.md`, step log, permission prompts) and the AGENTS.md progress protocol (`.agents/progress.md`).
- Status bar item and notifications when an agent finishes, needs you or fails, with OS notifications while the editor is in the background.
- Claude Code hooks installer for an exact "Needs you" status.
- Sessions without a plan show steps taken this turn and an "Ask for a plan" action; "Make Agents Always Keep a Plan" adds a global planning rule for Claude Code, Codex and Gemini CLI / Antigravity.
- Cards show today's tokens next to the conversation's lifetime total.
- Built-in Anthropic prices; custom prices for any model.
- `kvali` terminal dashboard with `--json` output.

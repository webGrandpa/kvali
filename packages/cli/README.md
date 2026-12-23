# kvali

**One progress bar for every AI coding agent, in your terminal.** Live task progress, the current step and the time left, what the agent is doing right now, tokens, plan limits and phone alerts for Claude Code, Codex, Cursor, Gemini CLI, Antigravity, GitHub Copilot, Cline, Roo Code, Kilo Code, OpenCode, Qwen Code, Aider and any agent that reads `AGENTS.md`. Grouped by project. Local and read-only.

```bash
npx @kvali/cli          # live dashboard (q to quit)
npx @kvali/cli --here   # only the project in this folder
npx @kvali/cli --json   # one snapshot as JSON, for scripts
```

Installed once with `npm install -g @kvali/cli`, the command is just `kvali`, as below.

## One-time setup

```bash
kvali setup            # alerts and automatic plans for every agent found
kvali phone            # progress and alerts on your phone (shows a QR code for the free ntfy app)
kvali phone telegram   # or through a Telegram bot of your own; kvali phone discord: a Discord channel
```

`kvali setup` installs Kvali's Claude Code plugin with Claude Code's own command (a live progress pane beside the chat, exact status, alerts), asks Codex and Gemini CLI / Antigravity to keep a plan, so every task gets a real progress bar, turns on the plan tools of Codex and Qwen Code, which are off by default, and adds small hooks that tell Kvali when Codex or Gemini CLI asks for your approval (Codex asks you once to trust them). `kvali setup off` removes all of it.

## A daily token limit

```bash
kvali budget 5M        # this project may use 5M tokens a day; Kvali warns at 80% and at 100%
kvali budget           # today's use of every limit
kvali budget off       # no limit for this project
```

The warnings come in the editor extension, and on your phone while `kvali`, `kvali watch` or an editor with Kvali runs. Kvali never stops an agent.

## Your week

```bash
kvali week             # the last seven days of all your agents, and a post to share them
kvali week --svg       # the same as a card (1200×630 SVG)
```

## Without a dashboard

```bash
kvali watch            # hooks and phone notifications only, e.g. in the background
```

## More

- `kvali phone test` / `kvali phone off`, `kvali phone telegram off` / `kvali phone discord off`; options `--events needs-you,done,steps,actions,error,stuck,limits,budget` (what reaches the phone), `--done-after <seconds>` (the shortest task worth a notification; 0: every task), `--private` (no project or step names in notifications), `--server <url>` for your own ntfy server.
- `kvali protocol [dir]` adds the progress protocol to a repository's `AGENTS.md` for agents Kvali has no adapter for (Windsurf, Amp, …).
- Cursor, OpenCode and Kilo Code sessions need Node 22.13 or later (its built-in SQLite).
- `kvali --help` lists everything.

Kvali also comes as an editor extension (VS Code, Antigravity, Cursor, Windsurf): search for "Kvali" in the Extensions view. Source and docs: https://github.com/webGrandpa/kvali

Everything stays on your computer, with no telemetry; only phone notifications, when you set them up, go to the ntfy server, Telegram bot or Discord channel you choose. [Privacy](https://github.com/webGrandpa/kvali/blob/main/PRIVACY.md) · [Security policy](https://github.com/webGrandpa/kvali/blob/main/SECURITY.md) · [Third-party notices](https://github.com/webGrandpa/kvali/blob/main/THIRD_PARTY_NOTICES.md)

MIT © Giorgi Khiladze

Kvali is an independent open-source project, not affiliated with or endorsed by Anthropic, OpenAI, Google, Microsoft or the makers of the other tools it works with. Claude Code, Codex, Cursor, Grok Build, Gemini CLI, Antigravity, GitHub Copilot, Cline, Roo Code, Kilo Code, OpenCode, Qwen Code, Aider, VS Code, Windsurf, Telegram, Discord and the other product names here are trademarks of their owners, used only to say what Kvali works with.

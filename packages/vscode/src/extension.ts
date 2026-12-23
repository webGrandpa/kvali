import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  Engine,
  HookHub,
  KeepAwake,
  Pricing,
  agentsWorking,
  fmtClock,
  fmtTokenLimit,
  fmtTokens,
  groupByProject,
  isReadableSource,
  limitStopText,
  addProgressProtocol,
  applyExtras,
  applySetup,
  budgetChoices,
  budgetFor,
  budgetUse,
  claudeHookReply,
  claudeHooksStatus,
  claudePluginEnabled,
  claudeSettingsPath,
  createDefaultAdapters,
  defaultLiveDir,
  detectAgents,
  detectedLabels,
  extrasQuestion,
  installClaudeHooks,
  newPhoneConfig,
  newTopic,
  parseTokenLimit,
  pathWithin,
  planToolsOff,
  pluginRunsIn,
  projectName,
  progressOf,
  pruneLiveDir,
  readKvaliState,
  readPhoneConfig,
  redactPaths,
  removeSetup,
  samePath,
  setBudget,
  setKvaliOption,
  sendPush,
  setupChanges,
  telegramBot,
  secureKvaliHome,
  telegramFindChat,
  telegramPairCode,
  telegramStartLink,
  discordCheck,
  channelNames,
  testPush,
  turnOnPlanTool,
  uninstallClaudeHooks,
  weekSnapshot,
  weekStats,
  writeKvaliState,
  writePhoneConfig,
  DEFAULT_DONE_AFTER_SEC,
  DEFAULT_NTFY_SERVER,
  DEFAULT_PHONE_EVENTS,
  DISCORD_WEBHOOK_RE,
  DONE_AFTER_CHOICES,
  PHONE_EVENTS,
  TELEGRAM_TOKEN_RE,
  type ExtrasResult,
  type PhoneConfig,
  type PlanToolAgent,
  type AgentSession,
  type DetectedAgents,
  type HookStatus,
  type SetupOptions,
  type Snapshot,
} from '@kvali/core';
import { checkHtml, checkLines, checkReportText, checkSummary, noteLines, wslAgentFolders } from './check.ts';
import { readConfig, type KvaliConfig } from './config.ts';
import { isWebviewCommand, type FromWebview, type SetupState } from './messages.ts';
import { Notifier } from './notifier.ts';
import { AgentsView } from './panel.ts';
import { PhoneSender } from './phone.ts';
import { SharePanel } from './share.ts';
import { StatusBar } from './statusbar.ts';
import { SESSION_PANEL, goToAgent, jumpHere, type JumpDeps } from './jump.ts';
import { CONTINUE_MODELS, CONTINUE_PROMPT, limitOfOneModel, modelFamily, onPath, resumeCommand } from './resume.ts';
import { SAFE_ID, safeFile, safeFolder } from './paths.ts';
import { WindowRegistry } from './windows.ts';

const SETUP_KEY = 'kvali.setup';

/** What a card says of the plan tools that are off by default. */
const PLAN_TOOLS: Record<PlanToolAgent, { name: string; file: string; setting: string; experimental?: boolean }> = {
  codex: { name: "Codex's plan tool", file: '~/.codex/config.toml', setting: 'tools.update_plan' },
  'qwen-code': { name: "Qwen Code's to-do tool", file: '~/.qwen/settings.json', setting: 'tools.todoWrite.enabled' },
  'gemini-cli': { name: "Gemini CLI's task tracker", file: '~/.gemini/settings.json', setting: 'experimental.taskTracker', experimental: true },
};

/** Sessions hidden with their ×, on this computer: session key → its last activity when hidden. */
const DISMISSED_KEY = 'kvali.dismissed';
const REPO = 'https://github.com/webGrandpa/kvali';

/** Public API returned from `activate`, so other extensions (and tests) can read Kvali's data. */
export interface KvaliApi {
  getSnapshot(): Snapshot;
  onDidChangeSnapshot(listener: (s: Snapshot) => void): vscode.Disposable;
  /** Takes the person to the session `key` (see "Go to agent"); says where it went. */
  goToAgent(key: string): Promise<'terminal' | 'window' | 'panel' | 'none'>;
}

export function activate(context: vscode.ExtensionContext): KvaliApi {
  const log = vscode.window.createOutputChannel('Kvali', { log: true });
  const home = os.homedir();
  const liveDir = defaultLiveDir(home);
  // Sessions' folders and messages, the phone setup: readable by you only.
  void secureKvaliHome(home, true);
  let config: KvaliConfig = readConfig();
  let claudeHooks: HookStatus = 'not-installed';
  /** How Claude Code is connected: Kvali's plugin, Kvali's hooks (older Claude Code), or not at all. */
  let claudeMode: 'plugin' | 'hooks' | 'none' = 'none';
  let plansOff: string[] = [];
  const setupOptions = (): SetupOptions => ({
    pluginDir: path.join(context.extensionPath, 'dist', 'claude-plugin'),
    claudeExtensionDirs: vscode.extensions.all.filter((x) => x.id.toLowerCase() === 'anthropic.claude-code').map((x) => x.extensionPath),
    autoPlan: config.autoPlan,
  });
  let detected: DetectedAgents = { claude: false, codex: false, gemini: false, geminiCli: false, antigravity: false, qwen: false };
  const setupState = (): SetupState => (context.globalState.get<string>(SETUP_KEY) as SetupState | undefined) ?? 'unset';

  const roots = (): string[] =>
    (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  const inWorkspace = (s: AgentSession) => roots().some((r) => pathWithin(s.projectPath, r));

  // The globalStorage of the editor Kvali runs in: Cline and Roo Code keep their tasks next to ours.
  const editorStorage = [path.dirname(context.globalStorageUri.fsPath)];
  const engine = new Engine({
    home,
    liveDir,
    intervalMs: config.pollIntervalMs,
    activeWindowMs: config.activeWindowHours * 3_600_000,
    staleAfterMs: config.staleAfterMinutes * 60_000,
    workspaceRoots: roots(),
    pricing: new Pricing(config.pricing),
    disabled: config.disabled,
    extraAntigravityBrainDirs: config.brainDirs,
    extraEditorStorageDirs: editorStorage,
    log: (m) => log.warn(m),
  });

  const windows = new WindowRegistry(path.join(home, '.kvali', 'windows'), roots, () => {
    const f = vscode.workspace.workspaceFile;
    return f?.scheme === 'file' ? f.fsPath : undefined;
  });
  const jumpDeps: JumpDeps = { windows, roots, log: (m) => log.info(m) };

  let extrasTimer: ReturnType<typeof setTimeout> | undefined;
  const hub = new HookHub({
    port: config.port,
    liveDir,
    log: (m) => log.info(m),
    // Automatic planning: while a Claude session has no unfinished plan, the prompt hook asks for one.
    respond: (agent, ev) => {
      if (agent !== 'claude-code' || !config.autoPlan) return undefined;
      const session = engine.snapshot.sessions.find((s) => s.agent === 'claude-code' && s.id === ev.sessionId);
      return claudeHookReply(ev, session, pluginRunsIn(liveDir, ev.sessionId));
    },
    onEvent: (agent, ev) => {
      log.trace(`hook ${agent} ${ev.event}${ev.notificationType ? ` (${ev.notificationType})` : ''} ${ev.sessionId}`);
      void engine.tick();
    },
    onRoleChange: (isHub) => {
      log.info(isHub ? `Listening for agent hooks on 127.0.0.1:${config.port}` : 'Another window receives agent hooks');
      if (isHub) {
        void pruneLiveDir(liveDir);
        // A moment later: at the start the agents are looked for first.
        extrasTimer ??= setTimeout(() => void offerExtras(), 5_000);
      }
      pushState();
    },
  });

  const phone = new PhoneSender(home, () => engine.snapshot, () => hub.isHub, log);
  let phoneCard = false;
  let checkPanel: vscode.WebviewPanel | undefined;
  let lastCheckReport = '';

  /**
   * "Can't see your agent?": where each agent's sessions are looked for, what is there, and what
   * hides them (a WSL or remote window, the cloud), in a panel with the report to copy or send.
   */
  async function findAgents(): Promise<void> {
    await engine.tick();
    const local = process.platform === 'win32' && !vscode.env.remoteName;
    const [checks, wsl] = await Promise.all([engine.check(), local ? wslAgentFolders() : Promise.resolve({})]);
    const now = Date.now();
    const lines = checkLines(checks, now, config.activeWindowHours, home);
    const notes = noteLines({ remote: vscode.env.remoteName, wsl });
    const version = String(context.extension.packageJSON.version ?? '?');
    const header = `Kvali ${version} · ${vscode.env.appName} · ${process.platform}-${process.arch} · checked ${new Date(now).toLocaleString()}`;
    lastCheckReport = checkReportText(lines, notes, header);
    log.info(`Can't see your agent? check:\n${lastCheckReport}`);
    if (!checkPanel) {
      checkPanel = vscode.window.createWebviewPanel('kvali.check', "Can't see your agent?", vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
      checkPanel.onDidDispose(() => {
        checkPanel = undefined;
      });
      checkPanel.webview.onDidReceiveMessage(async (m: { type?: unknown }) => {
        if (m?.type === 'again') await findAgents();
        else if (m?.type === 'report') await reportProblem();
        else if (m?.type === 'log') log.show();
        else if (m?.type === 'copy') {
          await vscode.env.clipboard.writeText(lastCheckReport);
          void vscode.window.setStatusBarMessage('Kvali: report copied', 2_000);
        }
      });
    } else checkPanel.reveal();
    checkPanel.webview.html = checkHtml(lines, notes, header, randomBytes(16).toString('base64'), checkPanel.webview.cspSource);
  }

  const view = new AgentsView(context.extensionUri, (m) => void onMessage(m));
  const statusBar = new StatusBar();
  /** Sessions Kvali continues by itself once their limit resets: session key → when, and the timer. */
  const scheduled = new Map<string, { at: number; timer: NodeJS.Timeout }>();
  // While an agent works, the computer doesn't fall asleep under it (kvali.keepAwake).
  const awake = new KeepAwake({ log: (m) => log.info(m) });
  awake.onChange((active) => statusBar.setAwake(active, config.statusBar));
  const keepAwake = () => void awake.update(agentsWorking(engine.snapshot.sessions, Date.now()), config.keepAwake);
  const notifier = new Notifier({
    config: () => config,
    // Notify for this workspace's projects; the hook hub also covers those no open window claims.
    owns: (folder) => roots().some((r) => pathWithin(folder, r)) || (hub.isHub && !windows.claimedElsewhere(folder)),
    changeBudget: (folder) => void askBudget(folder),
    reveal: () => void vscode.commands.executeCommand('kvali.show'),
    goTo: (s) => void goTo(s),
  });

  function pushState(): void {
    view.post({
      type: 'state',
      snapshot: engine.snapshot,
      workspaceRoots: roots(),
      scope: config.scope,
      showCost: config.showCost,
      claudeHooks,
      claudeMode,
      setup: setupState(),
      detected: detectedLabels(detected),
      setupChanges: setupChanges(detected),
      isHub: hub.isHub,
      activeWindowHours: config.activeWindowHours,
      home,
      phone: phone.view(),
      phoneCard,
      scheduled: Object.fromEntries([...scheduled].map(([k, v]) => [k, v.at])),
      dismissed: dismissedSessions(),
      planToolsOff: plansOff,
    });
  }

  function dismissedSessions(): Record<string, number> {
    const d = context.globalState.get<Record<string, number>>(DISMISSED_KEY);
    return d && typeof d === 'object' ? d : {};
  }

  /**
   * Hides sessions until they change again (their own ×, or a project's "Hide finished"), or shows
   * them again. Only sessions in the snapshot are kept, so the list never outgrows the active window.
   */
  async function setDismissed(keys: unknown, hide: boolean): Promise<void> {
    if (!Array.isArray(keys)) return;
    const live = new Map(engine.snapshot.sessions.map((s) => [s.key, s]));
    const next: Record<string, number> = {};
    for (const [k, v] of Object.entries(dismissedSessions())) if (live.has(k) && typeof v === 'number') next[k] = v;
    for (const k of keys.slice(0, 500)) {
      if (typeof k !== 'string') continue;
      const s = live.get(k);
      if (!hide) delete next[k];
      else if (s && s.status !== 'working' && s.status !== 'waiting') next[k] = s.updatedAt;
    }
    await context.globalState.update(DISMISSED_KEY, next);
    pushState();
  }

  function refreshStatusBar(): void {
    statusBar.update(engine.snapshot, roots(), config.statusBar, config.showCost);
  }

  engine.onSnapshot((snap) => {
    refreshStatusBar();
    keepAwake();
    notifier.update(snap);
    void windows.checkFocus();
    const hadPhone = !!phone.config;
    void phone.update().then(() => {
      if (!!phone.config !== hadPhone) pushState();
    });
    pushState();
  });

  /** One step to the phone: a private topic, the QR code in the panel, a test notification. */
  async function phoneSetup(): Promise<void> {
    let cfg = await readPhoneConfig(home);
    if (!cfg || !cfg.topic) {
      // Telegram or Discord may be set up already: ntfy joins them.
      cfg = cfg ? { ...cfg, topic: newTopic() } : newPhoneConfig();
      await writePhoneConfig(home, cfg);
      log.info(`Phone notifications set up on ${cfg.server} (topic ${cfg.topic})`);
    }
    await phone.reload(true);
    phoneCard = true;
    pushState();
    await vscode.commands.executeCommand('kvali.show');
    await phoneTest(true);
  }

  async function phoneTest(quietOnSuccess = false): Promise<void> {
    await phone.reload(true);
    const cfg = phone.config;
    if (!cfg) {
      void vscode.window.showInformationMessage('Phone notifications are not set up yet.', 'Set up').then((c) => c && phoneSetup());
      return;
    }
    const r = await sendPush(cfg, testPush());
    if (r.ok) {
      if (!quietOnSuccess) void vscode.window.showInformationMessage('Kvali sent a test notification to your phone.');
    } else {
      log.warn(`Phone test failed: ${r.error}`);
      void vscode.window.showWarningMessage(`Kvali could not send to your phone: ${r.error}. Check the network (a VPN, proxy or firewall may block ${new URL(cfg.server).host}).`);
    }
  }

  /** The phone setup to add a channel to: the existing one, or a new one without ntfy. */
  async function phoneBase(): Promise<PhoneConfig> {
    return (await readPhoneConfig(home)) ?? { server: DEFAULT_NTFY_SERVER, events: [...DEFAULT_PHONE_EVENTS], details: true, doneAfterSec: DEFAULT_DONE_AFTER_SEC };
  }

  async function channelSaved(cfg: PhoneConfig, only: Partial<PhoneConfig>, name: string): Promise<void> {
    await writePhoneConfig(home, cfg);
    await phone.reload(true);
    phoneCard = true;
    pushState();
    // The test goes to the new channel alone.
    const r = await sendPush({ ...cfg, topic: undefined, telegram: undefined, discord: undefined, ...only }, testPush());
    if (r.ok) void vscode.window.showInformationMessage(`Kvali sends notifications to ${name} now (${channelNames(cfg)}). A test is on its way.`);
    else void vscode.window.showWarningMessage(`Kvali saved ${name}, but the test was not sent: ${r.error}`);
  }

  /** Telegram: a bot of the person's own (from @BotFather) writes to them; it may only write to someone who wrote to it first. */
  async function telegramSetup(): Promise<void> {
    const raw = await vscode.window.showInputBox({
      title: 'Kvali → Telegram',
      prompt: 'In Telegram, open @BotFather, send /newbot, choose a name, and paste the token it gives you. It stays on this computer.',
      placeHolder: '123456789:AAF…',
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (TELEGRAM_TOKEN_RE.test(v.trim()) ? undefined : 'A bot token looks like 123456789:AAF… (from @BotFather)'),
    });
    const token = raw?.trim();
    if (!token) return;
    const me = await telegramBot(token);
    if (!me.ok) {
      void vscode.window.showErrorMessage(`Kvali could not use this bot: ${me.error}.`);
      return;
    }
    // Anyone can write to a bot: the code tells Kvali which message is yours.
    const code = telegramPairCode();
    const link = telegramStartLink(me.username, code);
    void vscode.window
      .showInformationMessage(
        `Open @${me.username} in Telegram and press Start (or send it the code ${code}): a bot can write only to people who wrote to it first.`,
        'Open Telegram',
      )
      .then((c) => c && vscode.env.openExternal(vscode.Uri.parse(link)));
    const chat = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Kvali: waiting for the code ${code} at @${me.username}…`, cancellable: true },
      (_progress, cancel) => {
        const ac = new AbortController();
        cancel.onCancellationRequested(() => ac.abort());
        return telegramFindChat(token, code, 180_000, fetch, ac.signal);
      },
    );
    if (!chat) {
      void vscode.window.showWarningMessage(`The code did not reach @${me.username}. Run "Kvali: Send Notifications to Telegram" again and press Start in the bot's chat while Kvali waits.`);
      return;
    }
    // Whom Kvali will write to, to check before anything is sent.
    const ok = await vscode.window.showInformationMessage(
      `Send Kvali's notifications to ${chat.name ?? 'this Telegram chat'} through @${me.username}?`,
      { modal: true },
      'Yes',
    );
    if (ok !== 'Yes') return;
    const telegram = { token, chatId: chat.id, bot: me.username };
    log.info(`Phone notifications: Telegram bot @${me.username} connected`);
    await channelSaved({ ...(await phoneBase()), telegram }, { telegram }, `Telegram (@${me.username})`);
  }

  /** Discord: a webhook of one of the person's channels. */
  async function discordSetup(): Promise<void> {
    const raw = await vscode.window.showInputBox({
      title: 'Kvali → Discord',
      prompt: 'In Discord: Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL, and paste it here. It stays on this computer.',
      placeHolder: 'https://discord.com/api/webhooks/…',
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (DISCORD_WEBHOOK_RE.test(v.trim()) ? undefined : 'A webhook URL looks like https://discord.com/api/webhooks/…'),
    });
    const webhook = raw?.trim();
    if (!webhook) return;
    const check = await discordCheck(webhook);
    if (!check.ok) {
      void vscode.window.showErrorMessage(`Kvali could not use this webhook: ${check.error}.`);
      return;
    }
    log.info('Phone notifications: Discord webhook connected');
    await channelSaved({ ...(await phoneBase()), discord: { webhook } }, { discord: { webhook } }, 'Discord');
  }

  /** "Share My Week": reads every session of the last seven days, then shows the card. */
  async function shareWeek(): Promise<void> {
    const snap = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Kvali: counting this week’s agent work…' },
      () =>
        weekSnapshot({
          home,
          liveDir,
          pricing: new Pricing(config.pricing),
          disabled: config.disabled,
          workspaceRoots: roots(),
          extraAntigravityBrainDirs: config.brainDirs,
          extraEditorStorageDirs: editorStorage,
          log: (m) => log.warn(m),
        }),
    );
    SharePanel.show(context.extensionUri, weekStats(snap.sessions, Date.now()));
  }

  /** Removes one channel; with none left, phone notifications are off. */
  async function channelOff(which: 'telegram' | 'discord'): Promise<void> {
    const cfg = await readPhoneConfig(home);
    if (!cfg?.[which]) return;
    const rest: PhoneConfig = { ...cfg, [which]: undefined };
    await writePhoneConfig(home, rest.topic || rest.telegram || rest.discord ? rest : undefined);
    await phone.reload(true);
    pushState();
    void vscode.window.showInformationMessage(
      which === 'telegram' ? 'Kvali no longer writes to Telegram. You can delete the bot with @BotFather (/deletebot).' : 'Kvali no longer posts to Discord. You can delete the webhook in the channel settings.',
    );
  }

  async function refreshHookStatus(): Promise<void> {
    const settings = claudeSettingsPath(home, process.env);
    claudeHooks = await claudeHooksStatus(settings, config.port).catch(() => 'not-installed' as const);
    claudeMode = (await claudePluginEnabled(settings)) ? 'plugin' : claudeHooks === 'installed' ? 'hooks' : 'none';
    plansOff = await planToolsOff(home, process.env);
    pushState();
  }

  function onMessageText(): string {
    const pane = claudeMode === 'plugin' ? " New Claude Code sessions show Kvali's live pane (type /reload-plugins in open ones)." : '';
    return `Kvali is fully on. New agent sessions keep a plan.${pane} Undo anytime with "Kvali: Turn Off".`;
  }

  /** Mirrors settings the Claude Code plugin reads (it cannot see VS Code's) into ~/.kvali/config.json. */
  async function shareSettings(): Promise<void> {
    await setKvaliOption(home, 'autoPlan', config.autoPlan).catch((err: Error) => log.warn(`Could not save autoPlan: ${err.message}`));
  }

  /** Turns everything on in one go: the plugin for Claude Code (hooks where it has no plugins), planning rules for Codex and Gemini/Antigravity. */
  async function turnOn(): Promise<boolean> {
    detected = await detectAgents(home, process.env);
    try {
      await shareSettings();
      const r = await applySetup(home, process.env, config.port, detected, { ...setupOptions(), extras: true });
      await context.globalState.update(SETUP_KEY, 'on');
      await refreshHookStatus();
      log.info(`Setup applied: ${setupChanges(detected).join('; ')}`);
      if (r.claude === 'plugin') log.info("Claude Code: Kvali's plugin is on (new sessions; /reload-plugins in open ones)");
      if (r.claude === 'hooks') {
        log.info(`Claude Code: using Kvali's hooks${r.claudeNote ? ` (${r.claudeNote})` : ''}`);
        if (r.claudeNote) void vscode.window.showInformationMessage(`Kvali connected Claude Code through hooks: ${r.claudeNote}. Alerts and plans work; the progress pane needs a Claude Code with plugins.`);
      }
      sayExtras(r.extras);
      return true;
    } catch (err) {
      void vscode.window.showErrorMessage(`Kvali setup failed: ${(err as Error).message}`);
      return false;
    }
  }

  /** What went into other agents' settings, and what is left to do: Codex runs new hooks only once you trust them. */
  function sayExtras(r: ExtrasResult | undefined): void {
    if (!r) return;
    if (r.changed.length) log.info(`Added to: ${r.changed.map((x) => x.file).join(', ')}`);
    if (r.changed.some((x) => x.agent === 'codex' && x.what === 'hooks')) {
      void vscode.window.showInformationMessage(
        "One step left in Codex: start a new session. It asks you to review Kvali's hooks (or type /hooks): trust them, and Kvali can tell you the moment Codex waits for your approval.",
      );
    }
    for (const f of r.failed) {
      log.warn(`Nothing added to ${f.file}: ${f.reason}`);
      void vscode.window.showWarningMessage(`Kvali left ${f.label}'s settings as they are: ${f.reason}`);
    }
  }

  /**
   * Kvali 0.8 began to add entries to other agents' settings: whoever turned Kvali on before is
   * asked once, in one window (the one that receives the hooks, whenever it becomes that), and
   * nothing changes until they say yes.
   */
  async function offerExtras(): Promise<void> {
    if (setupState() !== 'on' || !hub.isHub || (await readKvaliState(home)).extras !== undefined) return;
    detected = await detectAgents(home, process.env);
    const question = extrasQuestion(detected);
    if (!question) return;
    const choice = await vscode.window.showInformationMessage(question, 'Turn on', 'Not now');
    if (choice === 'Turn on') sayExtras(await applyExtras(home, process.env, config.port, detected, { autoPlan: config.autoPlan, asked: true }));
    else if (choice === 'Not now') await writeKvaliState(home, { extras: false });
  }

  /** "Turn it on" on the card of a session whose agent keeps no plan because its plan tool is off. */
  async function turnOnPlans(agent: string): Promise<void> {
    const tool = PLAN_TOOLS[agent as PlanToolAgent];
    if (!tool) return;
    if (tool.experimental) {
      const detail = `Gemini 3 models can only keep a plan with this feature, which Gemini CLI still calls experimental. Kvali turns it on in ${tool.file} (${tool.setting}); "Kvali: Turn Off" undoes it.`;
      if (!(await vscode.window.showInformationMessage(`Turn on ${tool.name}?`, { modal: true, detail }, 'Turn on'))) return;
    }
    try {
      const added = await turnOnPlanTool(agent as PlanToolAgent, home, process.env);
      if (added) log.info(`Added to: ${tool.file} (${tool.setting})`);
      void vscode.window.showInformationMessage(
        added ? `Kvali turned on ${tool.name} in ${tool.file}: new sessions keep a plan. "Kvali: Turn Off" undoes it.` : `You set ${tool.setting} yourself in ${tool.file}: Kvali leaves it as it is.`,
      );
    } catch (err) {
      void vscode.window.showWarningMessage(`Kvali could not turn on ${tool.name}: ${(err as Error).message}`);
    }
    await refreshHookStatus();
  }

  /** Keeps an accepted setup current after updates (new hook layout, port change, newly installed agents). */
  async function repairSetup(): Promise<void> {
    detected = await detectAgents(home, process.env);
    await refreshHookStatus();
    if (setupState() !== 'on') {
      pushState();
      return;
    }
    try {
      await shareSettings();
      const before = claudeMode;
      const r = await applySetup(home, process.env, config.port, detected, setupOptions());
      if (r.claude === 'hooks' && r.claudeNote) log.info(`Claude Code: using Kvali's hooks (${r.claudeNote})`);
      if (r.extras?.changed.length) sayExtras({ ...r.extras, failed: [] });
      await refreshHookStatus();
      if (before === 'hooks' && claudeMode === 'plugin') {
        log.info("Claude Code: moved from Kvali's hooks to Kvali's plugin");
        void vscode.window.showInformationMessage(
          "Kvali now connects Claude Code through its plugin: new Claude Code sessions show Kvali's live pane (type /reload-plugins in sessions already open).",
        );
      }
    } catch (err) {
      log.warn(`Could not refresh setup: ${(err as Error).message}`);
    }
  }

  async function offerSetup(): Promise<void> {
    if (setupState() !== 'unset') return;
    const labels = detectedLabels(detected);
    if (!labels.length) return;
    const choice = await vscode.window.showInformationMessage(
      `Kvali found ${labels.join(', ')}. Turn on "needs you" alerts and automatic plans, so every task gets a progress bar?`,
      'Turn on',
      'Not now',
    );
    if (choice === 'Turn on' && (await turnOn())) {
      void vscode.window.showInformationMessage(onMessageText());
    } else if (choice === 'Not now') {
      await context.globalState.update(SETUP_KEY, 'off');
      pushState();
    }
  }

  /** "Set limit" on a project in the panel, or "Kvali: Set Daily Token Limit": how many tokens a day this project may use before Kvali says so. */
  async function askBudget(folder: string): Promise<void> {
    const now = Date.now();
    const used = budgetUse({ [folder]: 1 }, engine.snapshot.sessions, now)[0]?.used ?? 0;
    const own = engine.snapshot.budgets?.find((b) => samePath(b.path, folder));
    type Item = vscode.QuickPickItem & { tokens?: number; other?: boolean };
    const items: Item[] = budgetChoices(used).map((tokens) => ({ label: `${fmtTokenLimit(tokens)} tokens a day`, description: tokens === own?.limit ? 'now' : undefined, tokens }));
    items.push({ label: 'Another number…', other: true });
    if (own) items.push({ label: 'No limit', description: `now ${fmtTokenLimit(own.limit)}` });
    const pick = await vscode.window.showQuickPick(items, {
      title: `Daily token limit · ${projectName(folder)}`,
      placeHolder: `${fmtTokens(used)} used today. Kvali tells you at 80% and at 100%; it never stops an agent.`,
    });
    if (!pick) return;
    let tokens = pick.tokens;
    if (pick.other) {
      const text = await vscode.window.showInputBox({
        title: `Daily token limit · ${projectName(folder)}`,
        prompt: 'Tokens a day, counted as in the panel (cached input included).',
        placeHolder: '2M, 750k, 12,000,000',
        value: own ? fmtTokenLimit(own.limit) : undefined,
        validateInput: (v) => (parseTokenLimit(v) === undefined ? 'A number of tokens, e.g. 2M or 750k' : undefined),
      });
      tokens = text === undefined ? undefined : parseTokenLimit(text);
      if (tokens === undefined) return;
    }
    try {
      await setBudget(home, folder, tokens);
    } catch (err) {
      void vscode.window.showErrorMessage(`Kvali could not save the limit: ${(err as Error).message}`);
      return;
    }
    await engine.tick();
    void vscode.window.setStatusBarMessage(tokens === undefined ? `Kvali: no daily limit for ${projectName(folder)}` : `Kvali: ${projectName(folder)} may use ${fmtTokenLimit(tokens)} tokens a day`, 4_000);
  }

  /** The projects a limit can be set for: the open folders, then those with a session or a limit. */
  function budgetFolders(): string[] {
    const snap = engine.snapshot;
    const all = [...roots(), ...groupByProject(snap.sessions, roots(), Date.now()).map((g) => g.path), ...(snap.budgets ?? []).map((b) => b.path)];
    return all.filter((p): p is string => !!p).filter((p, i, list) => list.findIndex((q) => samePath(p, q)) === i);
  }

  /** "Kvali: Set Daily Token Limit…": for which project, when there is a choice. */
  async function pickBudget(): Promise<void> {
    const folders = budgetFolders();
    if (!folders.length) {
      void vscode.window.showInformationMessage('Kvali: open a folder, or start an agent in one, to set its daily token limit.');
      return;
    }
    if (folders.length === 1) return askBudget(folders[0]!);
    const now = Date.now();
    const pick = await vscode.window.showQuickPick(
      folders.map((folder) => {
        const own = budgetFor(folder, engine.snapshot.budgets);
        const used = budgetUse({ [folder]: 1 }, engine.snapshot.sessions, now)[0]?.used ?? 0;
        return { label: projectName(folder), description: `${fmtTokens(used)} tokens today${own && samePath(own.path, folder) ? ` · limit ${fmtTokenLimit(own.limit)}` : ''}`, detail: folder, folder };
      }),
      { title: 'Daily token limit', placeHolder: 'For which project?', matchOnDetail: true },
    );
    if (pick) await askBudget(pick.folder);
  }

  function findSession(key: string): AgentSession | undefined {
    return engine.snapshot.sessions.find((s) => s.key === key);
  }

  /** "Go to agent": the session's terminal, the window that has its project, or its agent's panel. */
  async function goTo(s: AgentSession): Promise<void> {
    const result = await goToAgent(s, jumpDeps);
    log.info(`Go to agent: ${s.agent} ${s.id} → ${result}`);
    if (result !== 'none') return;
    const transcript = isReadableSource(s.sources[0]) ? 'Open transcript' : undefined;
    const resumable = canResume(s) ? 'Resume here' : undefined;
    const openProject = s.projectPath && !roots().some((r) => pathWithin(s.projectPath, r)) ? 'Open project' : undefined;
    const where =
      s.host === 'app' ? 'It runs in another app.' : s.host !== 'editor' ? 'It may run in another terminal app or window.' : s.agent === 'cursor' ? 'It runs in Cursor.' : 'It runs in another editor window.';
    const choice = await vscode.window.showInformationMessage(
      `Kvali could not find where this ${s.agentLabel} session runs. ${where}`,
      ...[resumable, openProject, transcript].filter((x): x is string => !!x),
    );
    if (choice === 'Open transcript') await openSource(s);
    else if (choice === 'Resume here') await resume(s);
    else if (choice === 'Open project') {
      const folder = await safeFolder(s.projectPath);
      if (folder) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true });
      else void vscode.window.showWarningMessage('Kvali cannot open this project: its folder is not on this computer.');
    }
  }

  /** A minute after the limit resets: its clock and Claude Code's may differ by a little. */
  const RESET_MARGIN_MS = 60_000;

  /**
   * Continue on a session a plan's limit stopped: now (with another model, when the limit is that
   * model's alone), or by itself once the limit resets.
   */
  async function continueSession(s: AgentSession): Promise<void> {
    const stop = s.limitStop;
    const now = Date.now();
    if (!stop || stop.resetsAt === undefined || stop.resetsAt <= now) return resume(s, { prompt: CONTINUE_PROMPT });
    type Item = vscode.QuickPickItem & { run: () => Promise<void> | void };
    const at = stop.resetsAt + RESET_MARGIN_MS;
    const items: Item[] = [{ label: `$(clock) Continue at ${fmtClock(at)}`, description: `once the ${stop.limit} resets`, run: () => schedule(s, at) }];
    const inPanel = opensInPanel(s);
    if (limitOfOneModel(stop.limit) && !inPanel) {
      const own = modelFamily(s.model) ?? stop.limit.split(' ')[0]!.toLowerCase();
      for (const m of CONTINUE_MODELS.filter((x) => x.family !== own)) {
        items.push({ label: `$(play) Continue now with ${m.label}`, description: `the ${stop.limit} doesn't apply to it`, run: () => resume(s, { prompt: CONTINUE_PROMPT, model: m.id }) });
      }
    }
    items.push({
      label: '$(play) Continue now',
      description: inPanel ? "in Claude Code's panel, where you can pick another model" : 'if the limit has reset already',
      run: () => resume(s, { prompt: CONTINUE_PROMPT }),
    });
    const pick = await vscode.window.showQuickPick(items, { title: `${s.title} · ${limitStopText(stop, now)}`, placeHolder: `When should ${s.agent === 'claude-code' ? 'Claude' : s.agentLabel} continue?` });
    if (pick) await pick.run();
  }

  function schedule(s: AgentSession, at: number): void {
    cancelScheduled(s.key);
    const timer = setTimeout(() => void fireScheduled(s.key), Math.max(0, at - Date.now()));
    scheduled.set(s.key, { at, timer });
    log.info(`Continue scheduled: ${s.agent} ${s.id} at ${new Date(at).toISOString()}`);
    pushState();
  }

  function cancelScheduled(key: string): void {
    const x = scheduled.get(key);
    if (!x) return;
    clearTimeout(x.timer);
    scheduled.delete(key);
    pushState();
  }

  async function fireScheduled(key: string): Promise<void> {
    cancelScheduled(key);
    const s = findSession(key);
    // Claude Code continues a session that is still open by itself once the limit resets, and you may have too.
    if (!s?.limitStop) {
      log.info(`Continue at the reset: ${key} went on already`);
      return;
    }
    log.info(`Continue at the reset: ${s.agent} ${s.id}`);
    await resume(s, { prompt: CONTINUE_PROMPT });
  }

  /** The file the session was read from, in an editor tab. */
  async function openSource(s: AgentSession | undefined): Promise<void> {
    const file = await safeFile(s?.sources[0]);
    if (file) await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
  }

  function canResume(s: AgentSession): boolean {
    return (s.agent === 'claude-code' || s.agent === 'codex') && SAFE_ID.test(s.id) && s.status !== 'working' && s.status !== 'waiting';
  }

  async function hasCommand(id: string): Promise<boolean> {
    return (await vscode.commands.getCommands(true)).includes(id);
  }

  /**
   * Opens the session again where it ran. A session of Claude Code's editor panel opens in that
   * panel (with `prompt` typed into its box, for you to send), never as a second copy in a
   * terminal; any other opens in a new terminal, with `prompt` sent at once.
   */
  /**
   * Whether Resume and Continue open this session in Claude Code's panel: one that ran there
   * (kvali.continueIn "auto"), or any of this window's ("panel"). The panel lists the open
   * folder's sessions, so one of another project opens in a terminal.
   */
  function opensInPanel(s: AgentSession): boolean {
    if (s.agent !== 'claude-code' || config.continueIn === 'terminal' || !inWorkspace(s)) return false;
    return config.continueIn === 'panel' || s.host === 'editor' || !!s.ranInEditor;
  }

  async function resume(s: AgentSession, opts: { prompt?: string; model?: string } = {}): Promise<void> {
    if (!SAFE_ID.test(s.id)) return;
    const panel = SESSION_PANEL['claude-code'];
    if (opensInPanel(s) && !opts.model && panel && (await hasCommand(panel))) {
      await vscode.commands.executeCommand(panel, s.id, opts.prompt);
      log.info(`Resume in Claude Code's panel: ${s.id}${opts.prompt ? ' (with the message to continue)' : ''}`);
      if (opts.prompt) void vscode.window.showInformationMessage("The message to continue is in Claude Code's box: press Enter to send it.");
      return;
    }
    const cmd = resumeCommand(s.agent, s.id, opts);
    if (!cmd) return;
    if (s.agent === 'codex' && !onPath('codex')) {
      const where = s.host === 'app' ? 'Continue it in the Codex app' : s.host === 'editor' ? "Continue it in Codex's panel" : 'Continue it where it ran';
      const choice = await vscode.window.showWarningMessage(
        `Kvali cannot resume this Codex session in a terminal: the codex command is not installed here. ${where}, or install the Codex CLI: npm install -g @openai/codex`,
        'Resume anyway',
      );
      log.info(`Resume: no codex on PATH for ${s.id}${choice ? ', resumed anyway' : ''}`);
      if (choice !== 'Resume anyway') return;
    }
    // The agent finds the session by its folder: resume there, or not at all.
    const cwd = await safeFolder(s.cwd ?? s.projectPath);
    if (!cwd) {
      void vscode.window.showWarningMessage('Kvali cannot resume this session here: its folder is not on this computer.');
      return;
    }
    const term = vscode.window.createTerminal({ name: `${s.agentLabel}: ${s.title.slice(0, 30)}`, cwd });
    term.show();
    term.sendText(cmd);
  }

  const STATUS_ICON: Record<AgentSession['status'], string> = {
    waiting: '$(bell-dot)',
    error: '$(error)',
    working: '$(sync)',
    stale: '$(clock)',
    idle: '$(circle-outline)',
    done: '$(pass)',
  };

  /** "Kvali: Go to Agent…": the live sessions, the ones that need you first. */
  async function pickAndGoTo(): Promise<void> {
    const order: Record<string, number> = { waiting: 0, error: 1, working: 2, stale: 3, idle: 4, done: 5 };
    const live = engine.snapshot.sessions
      .filter((s) => s.agent !== 'progress-file' && s.agent !== 'antigravity')
      .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || b.updatedAt - a.updatedAt)
      .slice(0, 30);
    if (!live.length) {
      void vscode.window.showInformationMessage('Kvali: no agent sessions to go to.');
      return;
    }
    const item = await vscode.window.showQuickPick(
      live.map((s) => ({
        label: `${STATUS_ICON[s.status]} ${s.title}`,
        description: `${s.agentLabel} · ${projectName(s.projectPath)}`,
        detail: s.statusDetail,
        key: s.key,
      })),
      { placeHolder: 'Go to which agent?', matchOnDescription: true },
    );
    const s = item && findSession(item.key);
    if (s) await goTo(s);
  }

  async function reportProblem(): Promise<void> {
    const snap = engine.snapshot;
    const version = String(context.extension.packageJSON.version ?? '?');
    const rows = new Map<string, { sessions: number; versions: Set<string>; statuses: Map<string, number>; noPlan: number; tokens: number }>();
    for (const s of snap.sessions) {
      const r = rows.get(s.agent) ?? { sessions: 0, versions: new Set(), statuses: new Map(), noPlan: 0, tokens: 0 };
      r.sessions += 1;
      // A version number, nothing else: the report goes to a public issue.
      if (s.agentVersion && /^[\w.+-]{1,32}$/.test(s.agentVersion)) r.versions.add(s.agentVersion);
      r.statuses.set(s.status, (r.statuses.get(s.status) ?? 0) + 1);
      if (progressOf(s.tasks).total === 0) r.noPlan += 1;
      if (s.tokens) r.tokens += 1;
      rows.set(s.agent, r);
    }
    const table = [...rows].map(
      ([agent, r]) =>
        `| ${agent} | ${r.sessions} | ${[...r.versions].slice(0, 3).join(', ') || '–'} | ${[...r.statuses].map(([k, v]) => `${k} ${v}`).join(', ')} | ${r.noPlan} | ${r.tokens} |`,
    );
    const check = checkSummary(checkLines(await engine.check(), Date.now(), config.activeWindowHours, home));
    const body = [
      '**What happened, and what did you expect?**',
      '',
      '',
      '---',
      `Kvali ${version} · ${vscode.env.appName} ${vscode.version} · ${process.platform}-${process.arch}`,
      `Setup: ${setupState()} · Claude hooks: ${claudeHooks} · agents found: ${detectedLabels(detected).join(', ') || 'none'}`,
      '',
      '| Agent | Sessions | Versions | Status | Without plan | With tokens |',
      '| --- | --- | --- | --- | --- | --- |',
      ...table,
      '',
      snap.errors.length ? `Errors:\n${snap.errors.map((e) => `- ${e.agent}: ${redactPaths(e.message, os.homedir())}`).join('\n')}` : 'Errors: none',
      '',
      check.length ? `Agents' folders (Can't see your agent?):\n${check.join('\n')}` : "Agents' folders: none found",
      `Window: ${vscode.env.remoteName ?? 'local'}`,
      '',
      '_Generated by "Kvali: Report a Problem". It contains no prompts, titles, paths or code._',
    ].join('\n');
    await vscode.env.clipboard.writeText(body);
    const url = `${REPO}/issues/new?title=${encodeURIComponent('Problem: ')}&body=${encodeURIComponent(body)}`;
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  async function onMessage(m: FromWebview): Promise<void> {
    switch (m?.type) {
      case 'setScope':
        if (m.scope !== 'all' && m.scope !== 'workspace') return;
        await vscode.workspace.getConfiguration('kvali').update('scope', m.scope, vscode.ConfigurationTarget.Global);
        return;
      case 'runSetup':
        // Clicking "Turn on" on the setup card, which lists every change, is the consent.
        if (await turnOn()) void vscode.window.showInformationMessage(onMessageText());
        return;
      case 'dismissSetup':
        await context.globalState.update(SETUP_KEY, 'off');
        pushState();
        return;
      case 'open':
        await openSource(findSession(m.key));
        return;
      case 'resume': {
        const s = findSession(m.key);
        if (s) await resume(s);
        return;
      }
      case 'continue': {
        const s = findSession(m.key);
        if (s) await continueSession(s);
        return;
      }
      case 'planTool':
        await turnOnPlans(m.agent);
        return;
      case 'cancelContinue':
        cancelScheduled(m.key);
        return;
      case 'dismiss':
        await setDismissed(m.keys, true);
        return;
      case 'undismiss':
        await setDismissed(m.keys, false);
        return;
      case 'goto': {
        const s = findSession(m.key);
        if (s) await goTo(s);
        return;
      }
      case 'command':
        // Only the panel's own buttons: a message is data, whatever it names.
        if (isWebviewCommand(m.command)) await vscode.commands.executeCommand(m.command);
        return;
      case 'copy':
        if (typeof m.text === 'string' && m.text.length < 500) {
          await vscode.env.clipboard.writeText(m.text);
          void vscode.window.setStatusBarMessage('Kvali: copied', 2_000);
        }
        return;
      case 'setBudget':
        // A message is data: only a project the panel shows.
        if (typeof m.path === 'string' && budgetFolders().some((p) => samePath(p, m.path))) await askBudget(m.path);
        return;
      case 'hidePhoneCard':
        phoneCard = false;
        pushState();
        return;
      case 'showPhoneCard':
        phoneCard = true;
        pushState();
        return;
      case 'phoneEvents': {
        // What the phone hears about, chosen in the panel.
        const cfg = await readPhoneConfig(home);
        if (!cfg || !Array.isArray(m.events)) return;
        const events = PHONE_EVENTS.filter((e) => m.events.includes(e));
        const doneAfterSec = DONE_AFTER_CHOICES.includes(m.doneAfterSec) ? m.doneAfterSec : (cfg.doneAfterSec ?? DEFAULT_DONE_AFTER_SEC);
        await writePhoneConfig(home, { ...cfg, events, doneAfterSec });
        await phone.reload(true);
        pushState();
        return;
      }
      default:
        return;
    }
  }

  context.subscriptions.push(
    statusBar,
    vscode.window.registerWebviewViewProvider(AgentsView.viewId, view, { webviewOptions: { retainContextWhenHidden: false } }),

    vscode.commands.registerCommand('kvali.show', () => vscode.commands.executeCommand('workbench.view.extension.kvali')),
    vscode.commands.registerCommand('kvali.refresh', async () => {
      await engine.tick();
      pushState();
    }),
    vscode.commands.registerCommand('kvali.showLog', () => log.show()),
    vscode.commands.registerCommand('kvali.toggleScope', () =>
      vscode.workspace.getConfiguration('kvali').update('scope', config.scope === 'all' ? 'workspace' : 'all', vscode.ConfigurationTarget.Global),
    ),
    vscode.commands.registerCommand('kvali.reportProblem', () => reportProblem()),
    vscode.commands.registerCommand('kvali.findAgents', () => findAgents()),
    vscode.commands.registerCommand('kvali.phoneSetup', () => phoneSetup()),
    vscode.commands.registerCommand('kvali.phoneTest', () => phoneTest()),
    vscode.commands.registerCommand('kvali.phoneOff', async () => {
      await writePhoneConfig(home, undefined);
      await phone.reload(true);
      phoneCard = false;
      pushState();
      void vscode.window.showInformationMessage('Phone notifications are off (ntfy, Telegram and Discord). You can remove the Kvali topic from the ntfy app too.');
    }),
    vscode.commands.registerCommand('kvali.shareWeek', () => shareWeek()),
    vscode.commands.registerCommand('kvali.setBudget', () => pickBudget()),
    vscode.commands.registerCommand('kvali.goToAgent', () => pickAndGoTo()),
    vscode.commands.registerCommand('kvali.telegramSetup', () => telegramSetup()),
    vscode.commands.registerCommand('kvali.discordSetup', () => discordSetup()),
    vscode.commands.registerCommand('kvali.telegramOff', () => channelOff('telegram')),
    vscode.commands.registerCommand('kvali.discordOff', () => channelOff('discord')),

    vscode.commands.registerCommand('kvali.setup', async () => {
      detected = await detectAgents(home, process.env);
      const changes = setupChanges(detected);
      if (!changes.length) {
        void vscode.window.showWarningMessage('Kvali found no agent it can set up here (Claude Code, Codex, Gemini CLI, Antigravity or Qwen Code). Every other agent Kvali reads (Cursor, Copilot, Cline, Roo Code, Kilo Code, OpenCode, Aider) needs no setup.');
        return;
      }
      const ok = await vscode.window.showInformationMessage(
        'Turn on alerts and automatic plans?',
        {
          modal: true,
          detail: `${changes.map((c) => `• ${c}`).join('\n')}\n\nEverything Kvali adds is marked, keeps your own settings, and is removed automatically if you uninstall Kvali.`,
        },
        'Turn on',
      );
      if (ok === 'Turn on' && (await turnOn())) void vscode.window.showInformationMessage(onMessageText());
    }),

    vscode.commands.registerCommand('kvali.turnOff', async () => {
      await removeSetup(home, process.env, { claudeExtensionDirs: setupOptions().claudeExtensionDirs });
      await context.globalState.update(SETUP_KEY, 'off');
      await refreshHookStatus();
      void vscode.window.showInformationMessage('Kvali removed its hooks and planning rules, and turned off the plan tools it had turned on. Tracking from agent files keeps working.');
    }),

    vscode.commands.registerCommand('kvali.installClaudeHooks', async () => {
      try {
        await installClaudeHooks(claudeSettingsPath(home), config.port);
        await refreshHookStatus();
        void vscode.window.showInformationMessage('Kvali hooks installed. New Claude Code sessions use them; restart sessions that are already running.');
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not install hooks: ${(err as Error).message}`);
      }
    }),

    vscode.commands.registerCommand('kvali.uninstallClaudeHooks', async () => {
      try {
        const r = await uninstallClaudeHooks(claudeSettingsPath(home));
        await refreshHookStatus();
        void vscode.window.showInformationMessage(r.changed ? 'Kvali hooks removed from Claude Code settings.' : 'No Kvali hooks were installed.');
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not remove hooks: ${(err as Error).message}`);
      }
    }),

    vscode.commands.registerCommand('kvali.addProgressProtocol', async () => {
      const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
      if (!folders.length) {
        void vscode.window.showWarningMessage('Open a folder first.');
        return;
      }
      const folder = folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Add the progress protocol to which folder?' });
      if (!folder) return;
      const r = await addProgressProtocol(folder.uri.fsPath);
      await vscode.window.showTextDocument(vscode.Uri.file(r.file), { preview: false });
      if (r.result === 'exists' || r.result === 'updated') {
        void vscode.window.showInformationMessage(
          r.result === 'exists' ? 'AGENTS.md already contains the current progress protocol.' : 'Updated the progress protocol in AGENTS.md to the current version.',
        );
        return;
      }
      const choice = await vscode.window.showInformationMessage(
        'Progress protocol added to AGENTS.md. Agents without a built-in plan tool will now keep .agents/progress.md up to date. Ignore that file in git?',
        'Add to .gitignore',
      );
      if (choice) {
        const gi = vscode.Uri.file(path.join(folder.uri.fsPath, '.gitignore'));
        let text = '';
        try {
          text = Buffer.from(await vscode.workspace.fs.readFile(gi)).toString('utf8');
        } catch {
          /* no .gitignore yet */
        }
        if (!/^\.agents\/progress/m.test(text)) {
          const sep = text && !text.endsWith('\n') ? '\n' : '';
          await vscode.workspace.fs.writeFile(gi, Buffer.from(`${text}${sep}.agents/progress*\n`));
        }
      }
    }),

    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      engine.configure({ workspaceRoots: roots() });
      void windows.beat();
      void engine.tick();
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('kvali')) return;
      const before = config;
      config = readConfig();
      // Automatic plans also switch the plan tools of Claude Code, Codex and Qwen Code, which setup manages.
      if (before.autoPlan !== config.autoPlan) void shareSettings().then(() => repairSetup());
      engine.configure({
        activeWindowMs: config.activeWindowHours * 3_600_000,
        staleAfterMs: config.staleAfterMinutes * 60_000,
        intervalMs: config.pollIntervalMs,
        pricing: new Pricing(config.pricing),
        disabled: config.disabled,
      });
      if (JSON.stringify(before.brainDirs) !== JSON.stringify(config.brainDirs)) {
        engine.setAdapters(createDefaultAdapters({ extraAntigravityBrainDirs: config.brainDirs, extraEditorStorageDirs: editorStorage }));
      }
      if (before.port !== config.port) {
        void vscode.window.showInformationMessage('Kvali: reload the window to use the new hook port.');
      }
      refreshStatusBar();
      statusBar.setAwake(awake.active, config.statusBar);
      keepAwake();
      pushState();
      void engine.tick();
    }),

    { dispose: () => engine.dispose() },
    { dispose: () => awake.dispose() },
    { dispose: () => { for (const x of scheduled.values()) clearTimeout(x.timer); } },
    { dispose: () => clearTimeout(extrasTimer) },
    { dispose: () => hub.dispose() },
    { dispose: () => windows.dispose() },
    { dispose: () => notifier.dispose() },
    { dispose: () => phone.dispose() },
  );

  // Time-based labels in the status bar ("done" fades after 30 minutes).
  const clock = setInterval(() => {
    refreshStatusBar();
    keepAwake();
    // A computer that slept holds timers back: catch up with any continue that is due.
    for (const [key, x] of scheduled) if (Date.now() >= x.at + 5_000) void fireScheduled(key);
  }, 30_000);
  // The log goes last: what is disposed before it may still write a line.
  context.subscriptions.push({ dispose: () => clearInterval(clock) }, log);

  windows.start();
  // Another window asks this one to take the person to a session it has open.
  windows.listen((key) => {
    const s = findSession(key);
    if (s) void jumpHere(s, jumpDeps).then((r) => log.info(`Go to agent (asked by another window): ${s.agent} ${s.id} → ${r}`));
  });
  hub.start();
  engine.start();
  phone.start();
  refreshStatusBar();
  void repairSetup().then(() => offerSetup());
  log.info(`Kvali started (home ${home}, ${roots().length} workspace folder(s))`);

  return {
    getSnapshot: () => engine.snapshot,
    onDidChangeSnapshot: (listener) => new vscode.Disposable(engine.onSnapshot(listener)),
    goToAgent: async (key) => {
      const s = findSession(key);
      return s ? goToAgent(s, jumpDeps) : 'none';
    },
  };
}

export function deactivate(): void {}

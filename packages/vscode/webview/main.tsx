import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  STATUS_LABEL,
  budgetFor,
  budgetLevel,
  budgetPercent,
  budgetText,
  currentTask,
  fmtAbout,
  fmtAgo,
  fmtClock,
  fmtDuration,
  fmtEta,
  fmtTokenLimit,
  fmtTokens,
  fmtUsd,
  fmtWhen,
  groupByProject,
  isReadableSource,
  noPlanReason,
  pathWithin,
  planEta,
  progressOf,
  projectName,
  qrMatrix,
  samePath,
  sessionTodayTokens,
  sessionTokens,
  todayUsage,
  type AgentLimits,
  type AgentSession,
  type BudgetUse,
  type Progress,
  type ProjectGroup,
  type SessionStatus,
  type SubagentRun,
  type TaskItem,
} from '@kvali/core/browser';
import type { FromWebview, PhoneView, Scope, ViewState } from '../src/messages.ts';
import { Chevron, CloseIcon, PhoneIcon, StatusIcon, TaskIcon } from './icons.tsx';

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void };
const vscode = acquireVsCodeApi();
const post = (m: FromWebview) => vscode.postMessage(m);

interface UiState {
  expanded: string[];
  collapsed: string[];
}

function shortModel(model: string): string {
  // `claude-opus-5-5`, `claude-sonnet-4.5`, `anthropic/claude-opus-4.8-fast` → "opus 5.5", "sonnet 4.5", "opus 4.8"
  const m = /claude-(fable|mythos|opus|sonnet|haiku)-(\d+)(?:[-.](\d{1,2}))?(?=[-.]|$|\[)/i.exec(model);
  if (m) return `${m[1].toLowerCase()} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
  const plain = model.replace(/^[\w-]+\//, '');
  return plain.length > 22 ? `${plain.slice(0, 21)}…` : plain;
}

function tokenTitle(s: AgentSession): string {
  const t = s.tokens;
  if (!t) return '';
  const parts = [`Input ${fmtTokens(t.input)}`, `Output ${fmtTokens(t.output)}${t.reasoning ? ` (reasoning ${fmtTokens(t.reasoning)})` : ''}`];
  if (t.cacheRead) parts.push(`Cache read ${fmtTokens(t.cacheRead)}`);
  if (t.cacheWrite) parts.push(`Cache write ${fmtTokens(t.cacheWrite)}`);
  return parts.join(' · ');
}

function StatusPill({ status }: { status: SessionStatus }) {
  return (
    <span class={`pill s-${status}`}>
      <StatusIcon status={status} />
      {STATUS_LABEL[status]}
    </span>
  );
}

function Meter({ value, label }: { value: number; label: string }) {
  const v = Math.max(0, Math.min(100, value));
  const level = v >= 90 ? 'high' : v >= 70 ? 'mid' : 'low';
  return (
    <span class={`meter ${level}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(v)} aria-label={label}>
      <span style={{ width: `${v}%` }} />
    </span>
  );
}

function ProgressBar({ p, moving, eta, typicalMs }: { p: Progress; moving: boolean; eta?: number; typicalMs?: number }) {
  const rest = p.total - p.done - p.inProgress;
  return (
    <div class="progress">
      <div class="bar" role="progressbar" aria-valuemin={0} aria-valuemax={p.total} aria-valuenow={p.done} aria-label={`${p.done} of ${p.total} tasks done`}>
        {p.done > 0 && <span class="seg done" style={{ flexGrow: p.done }} />}
        {p.inProgress > 0 && <span class={`seg active ${moving ? 'moving' : ''}`} style={{ flexGrow: p.inProgress }} />}
        {rest > 0 && <span class="seg rest" style={{ flexGrow: rest }} />}
      </div>
      <span class="count">
        <strong>
          {p.done}/{p.total}
        </strong>
        {eta !== undefined ? (
          <span class="muted eta" title={`${p.percent}% done. At this plan's pace: its finished steps took about ${fmtDuration(typicalMs ?? 0)} each.`}>
            {' '}
            · {fmtEta(eta)}
          </span>
        ) : (
          <span class="muted"> · {p.percent}%</span>
        )}
      </span>
    </div>
  );
}

/** Shown while an agent works without a plan: an indeterminate bar plus how many steps this turn took. */
/** Whether agents are asked to keep plans, and the agents that cannot: their plan tool is off here. */
interface Plans {
  auto: boolean;
  toolsOff: readonly string[];
}

function NoPlanBar({ s, now, plans }: { s: AgentSession; now: number; plans: Plans }) {
  const steps = s.turn?.steps ?? 0;
  const reason = noPlanReason(s, plans.toolsOff);
  return (
    <>
      <div class="progress">
        <div class="bar indeterminate" role="progressbar" aria-label="Working without a plan">
          <span />
        </div>
        <span class="count">
          <strong>
            {steps} step{steps === 1 ? '' : 's'}
          </strong>
          {s.turn && <span class="muted"> · {fmtDuration(now - s.turn.startedAt)}</span>}
        </span>
      </div>
      <div class="noplan">
        {reason === 'none' ? (
          <span class="muted">{s.agentLabel} keeps no plan, so there is no %.</span>
        ) : reason ? (
          <>
            <span class="muted">
              {reason === 'off' ? `${s.agentLabel}'s plan tool is off, so there is no %.` : `Gemini 3 keeps a plan only with ${s.agentLabel}'s experimental task tracker.`}
            </span>
            <button class="link" title="New sessions then keep a plan. Kvali: Turn Off undoes it" onClick={() => post({ type: 'planTool', agent: s.agent })}>
              Turn it on
            </button>
          </>
        ) : plans.auto ? (
          <span class="muted">% appears as soon as the agent writes its plan.</span>
        ) : (
          <>
            <span class="muted">No plan yet.</span>
            <button class="link" title="One-time setup: agents keep a plan automatically" onClick={() => post({ type: 'runSetup' })}>
              Turn on automatic plans
            </button>
          </>
        )}
      </div>
    </>
  );
}

const QUIET_WARN_MS = 5 * 60_000;

/** The agent repeats an action that fails the same way: it may need a hint. */
function LoopLine({ loop, now }: { loop: NonNullable<AgentSession['loop']>; now: number }) {
  const what = loop.detail ?? loop.label;
  const cut = what.length > 48 ? `${what.slice(0, 47)}…` : what;
  return (
    <div
      class="live warn loop"
      title={`The same action failed ${loop.count} times in a row${loop.sameError ? ' with the same error each time' : ''}. Agents sometimes need a hint to get out of a loop.`}
    >
      ⟳ Going in circles: “{cut}” failed {loop.count}× · {fmtDuration(now - loop.since)}
      {loop.tokens ? ` · ${fmtTokens(loop.tokens)} tokens` : ''}
    </div>
  );
}

/** The condition the session works toward (Claude Code's /goal), and the last check's word on it. */
function GoalLine({ goal }: { goal: NonNullable<AgentSession['goal']> }) {
  const checks = goal.checks ? ` · ${goal.checks} check${goal.checks === 1 ? '' : 's'}` : '';
  const title = `Goal: ${goal.condition}${goal.reason ? `\nLast check: ${goal.reason}` : ''}`;
  if (goal.state === 'met') {
    return (
      <div class="goal g-met" title={title}>
        <span class="mark">✓</span> Goal met: <span class="cond">{goal.condition}</span>
        <span class="muted">{checks}</span>
      </div>
    );
  }
  if (goal.state === 'failed') {
    return (
      <div class="goal g-failed" title={title}>
        <span class="mark">✗</span> Goal can’t be met{goal.reason ? `: ${goal.reason}` : ''}
      </div>
    );
  }
  return (
    <div class="goal g-active" title={title}>
      <span class="mark">◎</span> Goal: <span class="cond">{goal.condition}</span>
      {goal.reason && <span class="muted"> · not yet: {goal.reason}</span>}
    </div>
  );
}

const RUN_MARK: Record<SubagentRun['status'], string> = { running: '◌', done: '✓', failed: '✗', stopped: '–' };
/** Rows of the subagent report a card shows; the rest are counted. */
const RUN_ROWS = 4;

/** The subagents of the latest request: what each was asked, how it went, what it took. */
function SubagentReport({ sub, now }: { sub: NonNullable<AgentSession['subagents']>; now: number }) {
  const count = (st: SubagentRun['status']) => sub.runs.filter((r) => r.status === st).length;
  const counts = (['running', 'done', 'failed', 'stopped'] as const)
    .map((st) => (count(st) ? `${count(st)} ${st}` : ''))
    .filter(Boolean)
    .join(' · ');
  // Those at work first, then the latest to finish.
  const rows = [...sub.runs.filter((r) => r.status === 'running'), ...sub.runs.filter((r) => r.status !== 'running').reverse()].slice(0, RUN_ROWS);
  const left = sub.runs.length - rows.length + sub.more;
  return (
    <div class="subagents">
      <div class="muted small">
        Subagents · {counts}
        {left > 0 ? ` · ${left} more` : ''}
      </div>
      <ul class="recent">
        {rows.map((r, i) => (
          <li key={`${r.startedAt}-${i}`} class={`run-${r.status}`} title={[r.type, r.background ? 'in the background' : '', r.toolUses ? `${r.toolUses} tool calls` : ''].filter(Boolean).join(' · ')}>
            <span class="mark">{RUN_MARK[r.status]}</span>
            <span class="what">{r.label}</span>
            <span class="muted when">
              {r.tokens ? `${fmtTokens(r.tokens)} · ` : ''}
              {r.status === 'failed' && !r.endedAt ? 'failed' : fmtDuration((r.endedAt ?? now) - r.startedAt)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The current step: its own progress bar (elapsed vs. this plan's typical step), liveness, and the latest actions. */
function NowPanel({ s, step, now }: { s: AgentSession; step: TaskItem | undefined; now: number }) {
  const cur = s.current;
  const elapsed = cur ? now - cur.startedAt : 0;
  const ratio = cur?.typicalMs ? elapsed / cur.typicalMs : undefined;
  const slow = ratio !== undefined && ratio > 1.5;
  return (
    <div class="now">
      {step && <div class="step">{step.activeTitle ?? step.title}</div>}
      {s.loop && <LoopLine loop={s.loop} now={now} />}
      {cur &&
        (ratio !== undefined ? (
          <div class="stepbar">
            <div class={`bar mini ${slow ? 'slow' : ''}`} role="progressbar" aria-label="Time on this step compared with earlier steps">
              <span style={{ width: `${Math.min(95, Math.round(ratio * 100))}%` }} />
            </div>
            <span class={`small ${slow ? 'warn' : 'muted'}`}>
              {fmtDuration(elapsed)} of ~{fmtDuration(cur.typicalMs!)}
              {slow ? ' · slower than earlier steps' : ''}
            </span>
          </div>
        ) : (
          <div class="muted small">
            On this step {fmtDuration(elapsed)}
            {cur.steps ? ` · ${cur.steps} action${cur.steps === 1 ? '' : 's'}` : ''}
          </div>
        ))}
      <Liveness s={s} now={now} />
      {s.recent && s.recent.length > 0 && (
        <ul class="recent">
          {s.recent.slice(0, 3).map((a, i) => (
            <li key={`${a.startedAt}-${i}`} class={a.endedAt ? 'done' : 'running'}>
              <span class="mark">{a.endedAt ? '✓' : '›'}</span>
              <span class="what">
                {a.label}
                {a.detail && <code> {a.detail}</code>}
              </span>
              <span class="muted when">{a.endedAt ? fmtDuration(a.endedAt - a.startedAt) : fmtDuration(now - a.startedAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Is it working, waiting on a long command, retrying, or silent? */
function Liveness({ s, now }: { s: AgentSession; now: number }) {
  const quiet = now - s.updatedAt;
  const a = s.activity;
  const running = a && !a.endedAt && a.kind !== 'thinking' && a.kind !== 'message';
  if (s.trouble && now - s.trouble.at < 15 * 60_000) {
    const retry = s.trouble.attempt ? ` · retry ${s.trouble.attempt}${s.trouble.maxAttempts ? `/${s.trouble.maxAttempts}` : ''}` : '';
    return <div class="live warn">⚠ Connection or API problem{retry}: {s.trouble.message}</div>;
  }
  const p = s.pulse;
  if (p) {
    // Reported from inside the agent by Kvali's Claude Code plugin: no guessing needed.
    const t = fmtDuration(now - p.since);
    switch (p.phase) {
      case 'requesting':
        return <div class="live ok">● Waiting for the model · {t}</div>;
      case 'thinking':
        return <div class="live ok">● Thinking · {t}</div>;
      case 'writing':
        return <div class="live ok">● Writing the answer · {t}</div>;
      case 'tool-input':
        return <div class="live ok">● Preparing {p.label ?? 'a tool call'} · {t}</div>;
      case 'running':
        return <div class="live">◌ Running “{p.label ?? 'a tool'}” · {t}</div>;
      case 'needs-you':
        return <div class="live warn">! Needs you: {p.label ?? 'waiting for your answer'}</div>;
      case 'stalled':
        return (
          <div class="live warn">
            ⚠ No data from the API for {fmtDuration(now - (p.lastDataAt ?? p.since))}. The connection may be down; Claude Code retries on its own.
          </div>
        );
      case 'gone':
        return (
          <div class="live warn">
            ⚠ Claude Code stopped responding {fmtAgo(p.at, now)}: it was closed or froze. Check its window.
          </div>
        );
    }
  }
  if (quiet < 30_000) return <div class="live ok">● Active · last action {fmtAgo(s.updatedAt, now)}</div>;
  if (running) {
    // A bare tool name ("Shell", "Bash") says less than the command itself.
    const what = a!.kind === 'command' && a!.detail && /^(Shell|Bash)$/.test(a!.label) ? a!.detail : a!.label;
    const cut = what.length > 48 ? `${what.slice(0, 47)}…` : what;
    return (
      <div class="live">
        ◌ Waiting for “{cut}” to finish · {fmtDuration(now - a!.startedAt)}
      </div>
    );
  }
  if (quiet < QUIET_WARN_MS) return <div class="live muted">◌ Thinking · quiet for {fmtDuration(quiet)}</div>;
  return (
    <div class="live warn">
      ⚠ No output for {fmtDuration(quiet)} and nothing is running. It may be stuck or offline; check the agent’s window.
    </div>
  );
}

function TaskList({ tasks }: { tasks: TaskItem[] }) {
  let group: string | undefined;
  const rows = [];
  for (const t of tasks) {
    if (t.group && t.group !== group) {
      group = t.group;
      rows.push(
        <li key={`g-${t.id}`} class="task-group">
          {t.group}
        </li>,
      );
    }
    rows.push(
      <li key={t.id} class={`task t-${t.status}`} style={{ paddingLeft: `${(t.depth ?? 0) * 14}px` }}>
        <TaskIcon status={t.status} />
        <span>{t.status === 'in_progress' ? (t.activeTitle ?? t.title) : t.title}</span>
      </li>,
    );
  }
  return <ul class="tasks">{rows}</ul>;
}

function Card({
  s,
  now,
  expanded,
  onToggle,
  showCost,
  plans,
  continueAt,
}: {
  s: AgentSession;
  now: number;
  expanded: boolean;
  onToggle: () => void;
  showCost: boolean;
  plans: Plans;
  /** Kvali continues this session at this time (after its limit resets). */
  continueAt?: number;
}) {
  const p = progressOf(s.tasks);
  const step = currentTask(s.tasks);
  const tok = sessionTokens(s);
  const todayTok = sessionTodayTokens(s, now);
  const showToday = tok !== undefined && todayTok !== undefined && todayTok < tok * 0.95;
  const ctxPct = s.context?.window ? Math.min(100, Math.round((s.context.used / s.context.window) * 100)) : undefined;
  const working = s.status === 'working';
  // Stale cards say it in the liveness line instead ("No output for 45m and nothing is running").
  const showDetail = !!s.statusDetail && !working && s.status !== 'stale';
  // Stopped by a plan's limit: Continue picks the work up again, now or once the limit resets.
  const resumes = (s.agent === 'claude-code' || s.agent === 'codex') && !working;
  const limited = resumes && !!s.limitStop;
  const canResume = resumes && s.status !== 'waiting' && !limited;
  // Kvali can take you to agents that run in a terminal or an editor panel.
  const canGoTo = s.agent !== 'progress-file' && s.agent !== 'antigravity' && s.host !== 'app';
  const transcript = isReadableSource(s.sources[0]) ? s.sources[0] : undefined;
  // A session that works or waits for you stays: it is the one you want to see.
  const canHide = !working && s.status !== 'waiting';

  return (
    <article class={`card s-${s.status} agent-${s.agent}`}>
      <div class="row top">
        <span class="agent">
          <i class="dot" />
          {s.agentLabel}
        </span>
        <StatusPill status={s.status} />
        <span class="spacer" />
        <time class="muted" title={new Date(s.updatedAt).toLocaleString()}>
          {fmtAgo(s.updatedAt, now)}
        </time>
        {canHide && (
          <button class="icon-btn hide" title="Hide this session until it is active again" aria-label="Hide this session" onClick={() => post({ type: 'dismiss', keys: [s.key] })}>
            <CloseIcon />
          </button>
        )}
      </div>

      <h3 class="title" title={s.title}>
        {s.title}
      </h3>

      {showDetail && <div class={`detail d-${s.status}${limited ? ' d-limit' : ''}`}>{s.statusDetail}</div>}
      {s.goal && <GoalLine goal={s.goal} />}
      {limited && continueAt !== undefined && (
        <div class="detail d-limit">
          Kvali continues it at {fmtWhen(continueAt, now)}{' '}
          <button class="link" onClick={() => post({ type: 'cancelContinue', key: s.key })}>
            Cancel
          </button>
        </div>
      )}

      {p.total > 0 ? (
        <ProgressBar p={p} moving={working} eta={working ? planEta(s, now) : undefined} typicalMs={s.current?.typicalMs} />
      ) : (
        working && <NoPlanBar s={s} now={now} plans={plans} />
      )}

      {(working || s.status === 'stale') && <NowPanel s={s} step={step} now={now} />}
      {s.subagents && <SubagentReport sub={s.subagents} now={now} />}

      <div class="meta">
        {tok !== undefined ? (
          <span title={`${tokenTitle(s)}${showToday ? ' · whole conversation, all days' : ''}`}>
            <strong>{fmtTokens(tok)}</strong> tokens
            {showToday && <span class="muted"> ({fmtTokens(todayTok)} today)</span>}
          </span>
        ) : (
          <span class="muted" title="This agent does not record token usage on disk">
            tokens n/a
          </span>
        )}
        {showCost && s.costUsd !== undefined && (
          <span class="muted" title="What these tokens would cost at API list prices. Subscriptions are not billed per token.">
            API value {fmtUsd(s.costUsd)}
          </span>
        )}
        {ctxPct !== undefined && (
          <span
            class="ctx"
            title={`Context window: ${fmtTokens(s.context!.used)} of ${fmtTokens(s.context!.window)} tokens used. This is everything the model holds in mind for this conversation. Near 100% the agent compacts the conversation into a summary and can lose details.`}
          >
            context <Meter value={ctxPct} label="Context window used" /> {ctxPct}%
          </span>
        )}
        {s.activeSubagents && !s.subagents ? <span>{s.activeSubagents} subagent{s.activeSubagents > 1 ? 's' : ''}</span> : null}
        {s.model && <span class="muted model">{shortModel(s.model)}</span>}
      </div>

      <div class="actions">
        {s.tasks.length > 0 && (
          <button class="link" aria-expanded={expanded} onClick={onToggle}>
            <Chevron open={expanded} />
            {s.tasks.length} task{s.tasks.length === 1 ? '' : 's'}
          </button>
        )}
        <span class="spacer" />
        {limited && continueAt === undefined && (
          <button class="link strong" title={`Continue: ${s.agent === 'claude-code' ? 'Claude' : s.agentLabel} picks up where it stopped, now or once the limit resets`} onClick={() => post({ type: 'continue', key: s.key })}>
            Continue
          </button>
        )}
        {canResume && (
          <button class="link" title="Open this session again, where it ran: Claude Code's panel or a terminal" onClick={() => post({ type: 'resume', key: s.key })}>
            Resume
          </button>
        )}
        {transcript && (
          <button class="link" title={`Open the transcript: ${transcript}`} onClick={() => post({ type: 'open', key: s.key })}>
            Transcript
          </button>
        )}
        {canGoTo && (
          <button class="link go" title="Go to the terminal or panel where this agent runs" onClick={() => post({ type: 'goto', key: s.key })}>
            Go to agent
          </button>
        )}
      </div>

      {expanded && <TaskList tasks={s.tasks} />}
    </article>
  );
}

/** A project's daily token limit and today's use of it, in the whole folder it was set for. */
function BudgetLine({ b, folder }: { b: BudgetUse; folder: string | undefined }) {
  const level = budgetLevel(b);
  const limit = fmtTokenLimit(b.limit);
  return (
    <div class={`budget ${level}`} title={budgetText(b)}>
      <Meter value={budgetPercent(b)} label="Daily token limit used" />
      <span class="small">
        {level === 'over' ? `Today's ${limit} limit is reached` : `${budgetPercent(b)}% of today's ${limit} limit`}
        {(!folder || !samePath(b.path, folder)) && <span class="muted"> · {projectName(b.path)}</span>}
      </span>
      <button class="link" title="Change this limit, or remove it" onClick={() => post({ type: 'setBudget', path: b.path })}>
        Change
      </button>
    </div>
  );
}

function Group({
  g,
  budget,
  now,
  ui,
  setUi,
  showCost,
  plans,
  scheduled,
}: {
  g: ProjectGroup;
  /** The daily token limit that covers the project. */
  budget: BudgetUse | undefined;
  now: number;
  ui: UiState;
  setUi: (u: UiState) => void;
  showCost: boolean;
  plans: Plans;
  scheduled: Record<string, number>;
}) {
  const id = g.path ?? '';
  const open = !ui.collapsed.includes(id);
  const waiting = g.sessions.filter((s) => s.status === 'waiting').length;
  const active = g.sessions.filter((s) => s.status === 'working').length;
  // Finished sessions ("Idle", "Done") a project's one click hides; another × hides any that isn't running.
  const finished = g.sessions.filter((s) => s.status === 'idle' || s.status === 'done');
  const toggle = () => setUi({ ...ui, collapsed: open ? [...ui.collapsed, id] : ui.collapsed.filter((c) => c !== id) });
  const hides = finished.length >= 2;
  // Offered where you work; for any other project, beside "Hide finished" or with the command.
  const limits = !!g.path && !budget && (g.inWorkspace || hides);
  return (
    <section class="group">
      <button class="group-head" aria-expanded={open} title={g.path} onClick={toggle}>
        <Chevron open={open} />
        <span class="group-text">
          <span class="group-line">
            <span class="name">{g.name}</span>
            {g.inWorkspace && <span class="badge">this workspace</span>}
            {waiting > 0 && <span class="badge wait">{waiting} waiting</span>}
            {active > 0 && <span class="badge busy">{active} active</span>}
          </span>
          <span class="muted small group-sub">
            {g.sessions.length} session{g.sessions.length === 1 ? '' : 's'}
            {g.today.tokens > 0 && ` · ${fmtTokens(g.today.tokens)} tokens today`}
            {showCost && g.today.costUsd > 0 ? ` · API value ${fmtUsd(g.today.costUsd)}` : ''}
          </span>
        </span>
      </button>
      {budget && <BudgetLine b={budget} folder={g.path} />}
      {open && (hides || limits) && (
        <div class="group-tools">
          {limits && (
            <button class="link quiet" title="Choose how many tokens a day this project may use: Kvali tells you at 80% and at 100%" onClick={() => post({ type: 'setBudget', path: g.path! })}>
              Set a daily limit
            </button>
          )}
          <span class="spacer" />
          {hides && (
            <button class="link" title="Hide this project's finished sessions until they are active again" onClick={() => post({ type: 'dismiss', keys: finished.map((s) => s.key) })}>
              Hide {finished.length} finished
            </button>
          )}
        </div>
      )}
      {open &&
        g.sessions.map((s) => (
          <Card
            key={s.key}
            s={s}
            now={now}
            showCost={showCost}
            plans={plans}
            continueAt={scheduled[s.key]}
            expanded={ui.expanded.includes(s.key)}
            onToggle={() =>
              setUi({ ...ui, expanded: ui.expanded.includes(s.key) ? ui.expanded.filter((k) => k !== s.key) : [...ui.expanded, s.key] })
            }
          />
        ))}
    </section>
  );
}

/** One line per usage window of a subscription, account-wide, and when the recent pace uses it up. */
function Limits({ limits, now }: { limits: AgentLimits[] | undefined; now: number }) {
  if (!limits?.length) return null;
  return (
    <section class="limits" aria-label="Plan limits">
      {limits.flatMap((l) =>
        l.windows.map((w) => {
          const out = w.runsOutAt;
          const resets = w.resetsAt !== undefined && w.resetsAt > now ? w.resetsAt : undefined;
          const why =
            out === undefined
              ? undefined
              : out <= now
                ? `This window is used up${resets ? `. It resets at ${fmtClock(resets)}` : ''}.`
                : `At the pace of the last hour this window is used up around ${fmtClock(out)}${resets ? `, ${fmtDuration(resets - out)} before it resets at ${fmtClock(resets)}` : ''}.`;
          return (
            <div class={`limit agent-${l.agent}${out !== undefined ? ' running-out' : ''}`} key={`${l.agent}-${w.label}`} title={why}>
              <span class="limit-name">
                <i class="dot" />
                {l.agentLabel} · {w.label}
              </span>
              <Meter value={w.usedPercent} label={`${l.agentLabel} ${w.label} limit used`} />
              <span class="pct">{Math.round(w.usedPercent)}%</span>
              {out !== undefined ? (
                <span class="small warn limit-note">
                  {out <= now ? 'Used up' : `Runs out in ${fmtAbout(out - now)}`}
                  {resets ? <span class="muted"> · resets in {fmtDuration(resets - now)}</span> : null}
                </span>
              ) : (
                resets && <span class="muted small limit-note">resets in {fmtDuration(resets - now)}</span>
              )}
            </div>
          );
        }),
      )}
    </section>
  );
}

function Counts({ sessions }: { sessions: AgentSession[] }) {
  const c: Partial<Record<SessionStatus, number>> = {};
  for (const s of sessions) c[s.status] = (c[s.status] ?? 0) + 1;
  const order: SessionStatus[] = ['waiting', 'working', 'error', 'done', 'idle'];
  const items = order.filter((k) => c[k]);
  if (!items.length) return null;
  return (
    <div class="counts">
      {items.map((k) => (
        <span key={k} class={`count-item s-${k}`}>
          <StatusIcon status={k} />
          {c[k]} {STATUS_LABEL[k].toLowerCase()}
        </span>
      ))}
    </div>
  );
}

function Empty({ hours, scope }: { hours: number; scope: Scope }) {
  return (
    <div class="empty">
      <p class="lead">
        No agent activity in the last {hours}h{scope === 'workspace' ? ' in this workspace' : ''}.
      </p>
      <p>
        Start <b>Claude Code</b>, <b>Codex</b>, <b>Cursor</b>, <b>Gemini CLI</b>, <b>Antigravity</b>, <b>Copilot</b>, <b>Cline</b>, <b>Roo Code</b>, <b>Kilo Code</b>,{' '}
        <b>OpenCode</b>, <b>Qwen Code</b> or <b>Aider</b>. Sessions, their plan and token usage appear here automatically.
      </p>
      <p>Using Windsurf or another agent? Ask it to report progress through AGENTS.md:</p>
      <button class="btn" onClick={() => post({ type: 'command', command: 'kvali.addProgressProtocol' })}>
        Add progress protocol
      </button>
      <p>
        An agent works but doesn't show here?{' '}
        <button class="link" onClick={() => post({ type: 'command', command: 'kvali.findAgents' })}>
          Check where Kvali looks
        </button>
      </p>
      {scope === 'workspace' && (
        <p>
          <button class="link" onClick={() => post({ type: 'setScope', scope: 'all' })}>
            Show all projects
          </button>
        </p>
      )}
    </div>
  );
}

/** Black on white whatever the theme: phone cameras need the contrast. */
function Qr({ text, size = 168 }: { text: string; size?: number }) {
  const m = qrMatrix(text);
  const q = 2;
  const n = m.length + q * 2;
  let d = '';
  m.forEach((row, r) =>
    row.forEach((on, c) => {
      if (on) d += `M${c + q} ${r + q}h1v1h-1z`;
    }),
  );
  return (
    <svg class="qr" viewBox={`0 0 ${n} ${n}`} width={size} height={size} shape-rendering="crispEdges" role="img" aria-label="QR code that subscribes the ntfy app to Kvali's notifications">
      <rect width={n} height={n} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

/** In the order the sentence reads best. */
/** What the phone can hear about, in the order the card lists it. Silent ones update the task's one live notification. */
const PHONE_CHOICES: { event: string; label: string; hint?: string }[] = [
  { event: 'needs-you', label: 'A question has waited a minute for my answer' },
  { event: 'done', label: 'A task is done' },
  { event: 'steps', label: 'Each finished step of the plan', hint: 'silent' },
  { event: 'actions', label: 'Every action, live', hint: 'silent, at most twice a minute' },
  { event: 'error', label: 'An error stopped the agent' },
  { event: 'stuck', label: 'The agent went silent, stopped responding or goes in circles' },
  { event: 'limits', label: 'A plan limit will run out before it resets' },
  { event: 'budget', label: 'A project nears or reaches its daily token limit' },
];
const DONE_AFTER: [number, string][] = [
  [0, 'any length'],
  [30, '30 s or longer'],
  [120, '2 min or longer'],
  [300, '5 min or longer'],
];

function PhoneCard({ phone }: { phone: PhoneView }) {
  const ref = useRef<HTMLElement>(null);
  // The card opens at the top of the panel: bring it into view if the list was scrolled.
  useEffect(() => {
    ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, []);
  const save = (events: string[], doneAfterSec = phone.doneAfterSec) => post({ type: 'phoneEvents', events, doneAfterSec });
  const toggle = (event: string, on: boolean) => save(on ? [...phone.events.filter((e) => e !== event), event] : phone.events.filter((e) => e !== event));
  const self = !/^https:\/\/ntfy\.sh$/.test(phone.server);
  return (
    <aside class="setup phone" aria-label="Phone notifications" ref={ref}>
      <p class="setup-title">
        <b>Notifications on your phone</b>
      </p>
      {phone.topic && phone.link ? (
        <>
          <ol>
            <li>
              Install the free <b>ntfy</b> app (iPhone or Android).
            </li>
            <li>
              <b>Android:</b> scan the code with the phone's camera.
            </li>
            <li>
              <b>iPhone</b>, or when the code opens a web search: in ntfy tap <b>+</b>, put the topic below in <b>Topic name</b>,{' '}
              {self ? (
                <>
                  tick <b>Use another server</b> and enter <code>{phone.server}</code>,
                </>
              ) : (
                <>
                  leave <b>Use another server</b> unticked,
                </>
              )}{' '}
              and tap <b>Subscribe</b>.
            </li>
          </ol>
          <div class="qr-wrap">
            <Qr text={phone.link} />
          </div>
          <p class="topic">
            <span class="muted small">Topic name</span>
            <code class="topic-name">{phone.topic}</code>
            <button class="link" onClick={() => post({ type: 'copy', text: phone.topic! })}>
              Copy
            </button>
          </p>
        </>
      ) : (
        <p class="muted small">
          The ntfy phone app is not set up.{' '}
          <button class="link" onClick={() => post({ type: 'command', command: 'kvali.phoneSetup' })}>
            Add ntfy
          </button>
        </p>
      )}
      <div class="channels" aria-label="Also notify through">
        <span class="channel">
          {phone.telegram ? (
            <>
              <b>Telegram</b> <span class="muted">· {phone.telegram.bot ? `@${phone.telegram.bot}` : 'connected'}</span>{' '}
              <button class="link" onClick={() => post({ type: 'command', command: 'kvali.telegramOff' })}>
                Disconnect
              </button>
            </>
          ) : (
            <button class="link" title="A bot of your own writes to you in Telegram" onClick={() => post({ type: 'command', command: 'kvali.telegramSetup' })}>
              + Telegram
            </button>
          )}
        </span>
        <span class="channel">
          {phone.discord ? (
            <>
              <b>Discord</b> <span class="muted">· a channel's webhook</span>{' '}
              <button class="link" onClick={() => post({ type: 'command', command: 'kvali.discordOff' })}>
                Disconnect
              </button>
            </>
          ) : (
            <button class="link" title="Posts in a Discord channel of yours, through its webhook" onClick={() => post({ type: 'command', command: 'kvali.discordSetup' })}>
              + Discord
            </button>
          )}
        </span>
      </div>
      <fieldset class="phone-events">
        <legend>Notify me when</legend>
        {PHONE_CHOICES.map((c) => (
          <label class="phone-choice">
            <input type="checkbox" checked={phone.events.includes(c.event)} onChange={(e) => toggle(c.event, (e.currentTarget as HTMLInputElement).checked)} />
            <span>
              {c.label}
              {c.hint ? <span class="muted"> ({c.hint})</span> : null}
              {c.event === 'done' ? (
                <select
                  aria-label="Shortest task worth a notification"
                  value={String(phone.doneAfterSec)}
                  disabled={!phone.events.includes('done')}
                  onChange={(e) => save(phone.events, Number((e.currentTarget as HTMLSelectElement).value))}
                >
                  {DONE_AFTER.map(([sec, label]) => (
                    <option value={String(sec)}>{label}</option>
                  ))}
                </select>
              ) : null}
            </span>
          </label>
        ))}
      </fieldset>
      <p class="muted small">
        Steps and actions share one silent notification per task, which its end replaces (on an iPhone each update is listed).
        {phone.topic ? ' The topic name is the key: keep it to yourself.' : ''}
        {phone.details ? ' Notifications name the project and the step; never code or prompts.' : ' Notifications leave out project and step names.'}
      </p>
      <div class="setup-actions">
        <button class="btn" onClick={() => post({ type: 'command', command: 'kvali.phoneTest' })}>
          Send a test
        </button>
        <button class="link" onClick={() => post({ type: 'hidePhoneCard' })}>
          Done
        </button>
        <button class="link" onClick={() => post({ type: 'command', command: 'kvali.phoneOff' })}>
          Turn off
        </button>
      </div>
    </aside>
  );
}

/** Always at the top: where phone notifications are set up, and where the QR code is found again. */
function PhoneRow({ phone }: { phone: PhoneView | undefined }) {
  return (
    <div class="phone-row">
      <PhoneIcon />
      {phone ? (
        <>
          <span class="muted">
            Phone alerts on
            {phone.telegram || phone.discord ? ` · ${[phone.topic ? 'ntfy' : '', phone.telegram ? 'Telegram' : '', phone.discord ? 'Discord' : ''].filter(Boolean).join(', ')}` : ''}
          </span>
          <button class="link" onClick={() => post({ type: 'showPhoneCard' })}>
            {phone.topic ? 'Show QR code' : 'Settings'}
          </button>
        </>
      ) : (
        <button class="link" onClick={() => post({ type: 'command', command: 'kvali.phoneSetup' })}>
          Get alerts on your phone
        </button>
      )}
    </div>
  );
}

function App() {
  const [st, setSt] = useState<ViewState>();
  const [now, setNow] = useState(Date.now());
  const [ui, setUiState] = useState<UiState>(() => ({ expanded: [], collapsed: [], ...((vscode.getState() as UiState | undefined) ?? {}) }));
  const setUi = (u: UiState) => {
    setUiState(u);
    vscode.setState(u);
  };

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === 'state') setSt(e.data as ViewState);
    };
    window.addEventListener('message', onMessage);
    post({ type: 'ready' });
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      window.removeEventListener('message', onMessage);
      clearInterval(t);
    };
  }, []);

  if (!st) return <div class="loading muted">Looking for agent sessions…</div>;

  const inWs = (s: AgentSession) => st.workspaceRoots.some((r) => pathWithin(s.projectPath, r));
  const inScope = st.scope === 'workspace' ? st.snapshot.sessions.filter(inWs) : st.snapshot.sessions;
  // Hidden with its ×: until it changes again. Its tokens still count toward today.
  const dismissed = st.dismissed ?? {};
  const isHidden = (s: AgentSession) => dismissed[s.key] !== undefined && s.updatedAt <= dismissed[s.key]! && s.status !== 'working' && s.status !== 'waiting';
  const sessions = inScope.filter((s) => !isHidden(s));
  const hidden = inScope.filter(isHidden);
  const groups = groupByProject(sessions, st.workspaceRoots, now);
  const today = todayUsage(inScope, now);
  // In "Workspace", a session elsewhere that waits for you is still worth a line.
  const waitingElsewhere = st.scope === 'workspace' ? st.snapshot.sessions.filter((s) => s.status === 'waiting' && !inWs(s)).length : 0;
  const plans = { auto: st.setup === 'on', toolsOff: st.planToolsOff };
  const needsRepair = st.setup === 'on' && st.detected.includes('Claude Code') && st.claudeMode === 'none';

  return (
    <main>
      <header class="summary">
        <div class="today">
          <span class="muted">Today</span> <strong>{fmtTokens(today.tokens)}</strong> tokens
          {st.showCost && today.priced && (
            <>
              {' '}
              · <span class="muted" title="What these tokens would cost at API list prices. Subscriptions are not billed per token.">API value {fmtUsd(today.costUsd)}</span>
            </>
          )}
        </div>
        <button class="link share-link" title="Your agents' week as an image to share: counts only, no project names" onClick={() => post({ type: 'command', command: 'kvali.shareWeek' })}>
          Share my week
        </button>
        <div class="seg-toggle" role="group" aria-label="Scope">
          <button aria-pressed={st.scope === 'all'} onClick={() => post({ type: 'setScope', scope: 'all' })}>
            All
          </button>
          <button aria-pressed={st.scope === 'workspace'} onClick={() => post({ type: 'setScope', scope: 'workspace' })}>
            Workspace
          </button>
        </div>
      </header>
      {st.setup === 'unset' && st.detected.length > 0 && (
        <aside class="setup">
          <p class="setup-title">
            <b>One click to finish:</b> alerts when an agent needs you, and a plan for every task.
          </p>
          <ul>
            {st.setupChanges.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <p class="muted small">Your own settings stay as they are. Uninstalling Kvali removes all of it.</p>
          <div class="setup-actions">
            <button class="btn" onClick={() => post({ type: 'runSetup' })}>
              Turn on
            </button>
            <button class="link" onClick={() => post({ type: 'dismissSetup' })}>
              Not now
            </button>
          </div>
        </aside>
      )}
      {st.phoneCard && st.phone ? <PhoneCard phone={st.phone} /> : <PhoneRow phone={st.phone} />}
      {waitingElsewhere > 0 && (
        <div class="elsewhere">
          <StatusIcon status="waiting" />
          {waitingElsewhere} session{waitingElsewhere === 1 ? '' : 's'} in other projects {waitingElsewhere === 1 ? 'waits' : 'wait'} for you{' '}
          <button class="link" onClick={() => post({ type: 'setScope', scope: 'all' })}>
            Show
          </button>
        </div>
      )}
      {st.snapshot.unseen?.map((u) => (
        <div class="unseen" key={u.agent}>
          <span>
            ⚠ {u.label} keeps writing to its folder, but Kvali shows none of its sessions.{' '}
            <button class="link" onClick={() => post({ type: 'command', command: 'kvali.findAgents' })}>
              Check why
            </button>
          </span>
        </div>
      ))}
      <Counts sessions={sessions} />
      <Limits limits={st.snapshot.limits} now={now} />

      {groups.length === 0 && hidden.length === 0 ? (
        <Empty hours={st.activeWindowHours} scope={st.scope} />
      ) : (
        groups.map((g) => <Group key={g.path ?? ''} g={g} budget={budgetFor(g.path, st.snapshot.budgets)} now={now} ui={ui} setUi={setUi} showCost={st.showCost} plans={plans} scheduled={st.scheduled ?? {}} />)
      )}

      {groups.length > 0 && (
        <p class="find-line muted small">
          <button class="link" onClick={() => post({ type: 'command', command: 'kvali.findAgents' })}>
            Can't see your agent?
          </button>
        </p>
      )}

      {hidden.length > 0 && (
        <p class="hidden-line muted small">
          {hidden.length} hidden session{hidden.length === 1 ? '' : 's'}: each shows again when it is active.{' '}
          <button class="link" onClick={() => post({ type: 'undismiss', keys: hidden.map((s) => s.key) })}>
            Show {hidden.length === 1 ? 'it' : 'them'}
          </button>
        </p>
      )}

      {needsRepair && (
        <aside class="tip">
          <p>
            <b>Claude Code is not connected.</b> Without it "Needs you" alerts, the live pane and automatic plans are off.
          </p>
          <button class="btn" onClick={() => post({ type: 'runSetup' })}>
            Repair
          </button>
        </aside>
      )}

      {st.snapshot.errors.map((e) => (
        <p class="error-line" key={e.agent}>
          {e.agent}: {e.message}{' '}
          <button class="link" onClick={() => post({ type: 'command', command: 'kvali.showLog' })}>
            Log
          </button>
        </p>
      ))}
    </main>
  );
}

render(<App />, document.getElementById('root')!);

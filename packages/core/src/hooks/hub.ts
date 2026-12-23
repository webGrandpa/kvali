/**
 * The hook hub: a tiny HTTP endpoint on 127.0.0.1 that agent hooks POST their
 * events to. It stores the latest event per session under `~/.kvali/live/<agent>/<session>.json`,
 * which adapters read to learn things transcripts do not record (for example
 * "Claude is waiting for your permission").
 *
 * Several editor windows may run Kvali at once. Only one can bind the port; it
 * becomes the hub and is the single writer of the live files, while every window
 * reads them. When the hub window closes, another one takes over the port.
 */
import { promises as fsp } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { writeFileSafely } from '../util/files.ts';

export const DEFAULT_HOOK_PORT = 47821;
const MAX_BODY = 1 << 20;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const AGENTS = new Set(['claude-code', 'codex', 'gemini-cli']);

export interface LiveEvent {
  sessionId: string;
  event: string;
  notificationType?: string;
  message?: string;
  toolName?: string;
  /** Codex's subagent the event comes from; `sessionId` is the session it works for. */
  agentId?: string;
  /** The plan Codex's `update_plan` set. */
  plan?: { step: string; status: string }[];
  cwd?: string;
  transcriptPath?: string;
  at: number;
}

export interface HookHubOptions {
  port?: number;
  liveDir: string;
  onEvent?: (agent: string, event: LiveEvent) => void;
  /** Optional JSON reply for synchronous hooks (e.g. planning context). Must return quickly. */
  respond?: (agent: string, event: LiveEvent) => object | undefined;
  onRoleChange?: (isHub: boolean) => void;
  log?: (message: string) => void;
  retryMs?: number;
}

function str(v: unknown, max = 500): string | undefined {
  return typeof v === 'string' && v ? v.slice(0, max) : undefined;
}

/** What a Gemini CLI permission notification is about: `exec`, `edit`, `info` or an MCP tool. */
function geminiTool(details: unknown): string | undefined {
  const d = details && typeof details === 'object' ? (details as Record<string, unknown>) : {};
  if (d.type === 'exec') return 'Bash';
  if (d.type === 'mcp') return `mcp__${str(d.serverName, 60) ?? 'mcp'}__${str(d.toolName, 60) ?? 'tool'}`;
  return str(d.type, 40);
}

/** The steps of a plan Codex reports, and nothing else of the call. */
function codexPlan(input: unknown): LiveEvent['plan'] {
  const plan = (input as { plan?: unknown } | null | undefined)?.plan;
  if (!Array.isArray(plan)) return undefined;
  return plan.slice(0, 200).map((x: { step?: unknown; status?: unknown } | null) => ({ step: str(x?.step) ?? '', status: str(x?.status, 20) ?? 'pending' }));
}

/** Maps an agent's raw hook payload onto `LiveEvent`. Never stores prompts or tool inputs, a plan's steps apart. */
export function normalizeHookPayload(agent: string, body: Record<string, unknown>, now = Date.now()): LiveEvent | undefined {
  const sessionId = str(body.session_id ?? body.sessionId, 200);
  if (!sessionId || !SAFE_ID.test(sessionId) || sessionId.includes('..')) return undefined;
  const event = str(body.hook_event_name ?? body.hookEventName ?? body.event, 64) ?? 'unknown';
  const agentId = agent === 'codex' ? str(body.agent_id, 200) : undefined;
  if (agentId && (!SAFE_ID.test(agentId) || agentId.includes('..'))) return undefined;
  const plan = agent === 'codex' && event === 'PostToolUse' && body.tool_name === 'update_plan' ? codexPlan(body.tool_input) : undefined;
  return {
    sessionId,
    event,
    ...(agentId && { agentId }),
    ...(plan && { plan }),
    notificationType: str(body.notification_type ?? body.notificationType, 64),
    // Gemini CLI's message can name the file or command: only the kind of approval is kept.
    message: agent !== 'gemini-cli' && (event === 'Notification' || event === 'StopFailure') ? str(body.message ?? body.error, 300) : undefined,
    toolName: str(body.tool_name, 120) ?? (agent === 'gemini-cli' ? geminiTool(body.details) : undefined),
    cwd: str(body.cwd, 1000),
    transcriptPath: str(body.transcript_path, 1000),
    at: now,
  };
}

export class HookHub {
  private server: http.Server | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private hub = false;
  private readonly opts: HookHubOptions;
  readonly port: number;

  constructor(opts: HookHubOptions) {
    this.opts = opts;
    this.port = opts.port ?? DEFAULT_HOOK_PORT;
  }

  get isHub(): boolean {
    return this.hub;
  }

  start(): void {
    this.disposed = false;
    this.tryListen();
  }

  dispose(): void {
    this.disposed = true;
    if (this.retry) clearTimeout(this.retry);
    this.server?.close();
    this.server = undefined;
    this.setHub(false);
  }

  private setHub(v: boolean): void {
    if (this.hub === v) return;
    this.hub = v;
    this.opts.onRoleChange?.(v);
  }

  private tryListen(): void {
    if (this.disposed) return;
    const server = http.createServer((req, res) => void this.handle(req, res));
    // Hooks send one small request and wait at most two seconds: a slow or idle connection is not a hook.
    server.headersTimeout = 5_000;
    server.requestTimeout = 10_000;
    server.keepAliveTimeout = 2_000;
    server.maxConnections = 64;
    server.on('error', (err: NodeJS.ErrnoException) => {
      server.close();
      this.setHub(false);
      if (err.code !== 'EADDRINUSE') this.opts.log?.(`hook hub: ${err.message}`);
      this.retry = setTimeout(() => this.tryListen(), this.opts.retryMs ?? 15_000);
    });
    server.listen(this.port, '127.0.0.1', () => {
      this.server = server;
      this.setHub(true);
    });
  }

  /**
   * A web page can make a browser call this port by pointing its own host name at
   * 127.0.0.1 (DNS rebinding); such requests name that host, so only local names pass.
   * Hooks call `http://127.0.0.1:<port>`.
   */
  private localHost(req: http.IncomingMessage): boolean {
    const host = req.headers.host?.toLowerCase();
    if (!host) return true;
    const port = (this.server?.address() as AddressInfo | null)?.port ?? this.port;
    return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
  }

  /**
   * Browsers name the page a request comes from (`Origin`, `Sec-Fetch-Site`), even for requests a
   * page may send to another site without asking (a form post, `fetch` with `no-cors`). Hooks run
   * curl, which sends neither (nor does Node's `fetch`).
   */
  private fromBrowser(req: http.IncomingMessage): boolean {
    return req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.localHost(req) || this.fromBrowser(req)) {
      res.writeHead(403).end();
      return;
    }
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true,"name":"kvali"}');
      return;
    }
    const m = /^\/v1\/events\/([a-z-]+)$/.exec(url);
    // The type itself, not a parameter that names it: "text/plain; x=application/json" is a type a page may send anywhere.
    const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (req.method !== 'POST' || !m || !AGENTS.has(m[1]) || type !== 'application/json') {
      res.writeHead(404).end();
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY) {
          res.writeHead(413).end();
          req.destroy();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const ev = normalizeHookPayload(m[1], body);
      // Answer right away. An empty 200 means "no decision"; a JSON body is read by synchronous hooks.
      let reply: object | undefined;
      try {
        reply = ev ? this.opts.respond?.(m[1], ev) : undefined;
      } catch {
        reply = undefined;
      }
      if (reply) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
      else res.writeHead(200).end();
      if (!ev) return;
      await this.store(m[1], ev);
      this.opts.onEvent?.(m[1], ev);
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
    }
  }

  private async store(agent: string, ev: LiveEvent): Promise<void> {
    const dir = path.join(this.opts.liveDir, agent);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    // Codex names the session in a subagent's events too: they are kept under the subagent. A plan has
    // a file of its own, so that it does not take an open prompt's place.
    const name = `${ev.agentId ?? ev.sessionId}${ev.plan ? '.plan' : ''}.json`;
    // Folders and messages of your sessions: readable by you only.
    await writeFileSafely(path.join(dir, name), JSON.stringify(ev), 0o600);
  }
}

/** Removes live files older than `maxAgeMs` so the directory never grows unbounded. */
export async function pruneLiveDir(liveDir: string, maxAgeMs = 3 * 86_400_000, now = Date.now()): Promise<void> {
  let agents: string[] = [];
  try {
    agents = await fsp.readdir(liveDir);
  } catch {
    return;
  }
  for (const a of agents) {
    const dir = path.join(liveDir, a);
    let files: string[] = [];
    try {
      files = await fsp.readdir(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      const p = path.join(dir, f);
      try {
        const st = await fsp.stat(p);
        if (now - st.mtimeMs > maxAgeMs) await fsp.unlink(p);
      } catch {
        /* ignore */
      }
    }
  }
}

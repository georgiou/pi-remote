/**
 * pi-remote server — a minimal HTTP + SSE server that mirrors a live pi session.
 *
 * Zero runtime dependencies (Node builtins only). Runs in-process as part of
 * the pi-remote extension, started on demand (default: off).
 *
 * Routes:
 *   GET  /              static web UI (open; contains no session data)
 *   GET  /api/state     Full JSON snapshot of the current session (auth)
 *   GET  /api/history   Previous page of the current view (auth + view header)
 *   GET  /api/stream    SSE event stream (auth). First frame: `hello` with snapshot.
 *   HEAD /api/stream    Check auth and stream availability without a snapshot.
 *   GET  /api/models    selectable models and thinking levels (auth + view header)
 *   POST /api/model     change this session's model and/or level (auth + view header)
 *   POST /api/session   confirmed new session or fork (auth + view header)
 *   POST /api/message   send user input: { text, mode: "send"|"steer"|"followUp" } (auth);
 *                      /<cmd> text dispatches pi commands (extension commands,
 *                      prompt templates, skills) — see handleMessage()
 *   POST /api/abort     abort the current agent run (auth)
 *   POST /api/stop      stop this server (auth)
 *
 * Auth: a random per-start token (or a fixed one from config). Accepted via
 * `?t=` query param, `Authorization: Bearer <token>`, or `x-pi-remote-token`.
 */
import { createServer, type IncomingMessage as HttpRequest, type Server } from "node:http";
import type { Http2ServerRequest } from "node:http2";
import type { HubLink } from "./hub.ts";
import { customEntry, sanitizeMessage } from "./transcript.ts";
import { watchSubagents, type Fleet } from "./subagents.ts";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import type { ContextUsage, ExtensionAPI, ExtensionContext, ScopedModel } from "@earendil-works/pi-coding-agent";
export { sanitizeMessage, stripImages } from "./transcript.ts";

// Shared subset of node:http and node:http2's compatibility API.
type IncomingMessage = HttpRequest | Http2ServerRequest;
interface ServerResponse extends NodeJS.EventEmitter {
  readonly headersSent: boolean;
  writeHead(status: number, headers: Record<string, string>): void;
  setHeader(name: string, value: string): void;
  write(text: string): boolean;
  end(): void;
  end(text: string): void;
  destroy(): void;
}

/** Live handle to the current session. Re-bound on session replacement. */
export interface Bridge {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  getSupportedThinkingLevels: typeof import("@earendil-works/pi-ai/models").getSupportedThinkingLevels;
  switchSession: (entryId?: string) => Promise<{ cancelled: boolean }>;
  /**
   * The assistant message currently streaming, if any. pi commits a message
   * to the session only at `message_end`, so it is NOT in
   * `ctx.sessionManager.getBranch()` while in flight — `snapshot()` appends
   * it so a client connecting mid-stream still receives the current message
   * (its `message_start` was already broadcast and is not replayed).
   */
  inflight?: () => unknown | null | undefined;
  /** Unsubscribe the session's event handlers on stop or replacement. */
  dispose?: () => void;
}

export interface ServerOptions {
  /** Port to listen on (default 4173). On EADDRINUSE tries port+1 .. port+10 (all bound addresses together). */
  port?: number;
  /**
   * Bind address: ip literal (v4 or v6), "0.0.0.0", "::" (dual-stack, all
   * interfaces), or "tailscale" (the Linux tailscale0 v4 + v6, both listened on).
   * Default: loopback only (127.0.0.1 + ::1) — even when Tailscale is present.
   */
  bind?: string;
  /** Fixed token (min 8 chars). A random one is generated per start if omitted. */
  token?: string;
}

export interface HubOptions extends ServerOptions {
  pairing?: "manual" | "local";
}

export interface ServerInfo {
  port: number;
  /** Every address the server listens on (e.g. tailscale v4 + v6; loopback v4 + v6 by default). */
  binds: string[];
  token: string;
  /** Primary base URL (first bound address) without token, e.g. http://100.64.0.5:4173 */
  url: string;
}

export interface TailscaleIps {
  /** Tailscale IPv4 on the `tailscale0` iface. */
  v4?: string;
  /** Global (non-link-local) Tailscale IPv6 on the `tailscale0` iface. */
  v6?: string;
}

/** Tailscale addresses on this machine, if any. Linux-only (the `tailscale0` interface). */
export function detectTailscaleIps(): TailscaleIps {
  return findTailscaleIps(networkInterfaces());
}

/**
 * Tailscale addresses: the `tailscale0` interface's IPv4 and global IPv6
 * (link-local excluded). The interface name is the whole signal — no range
 * matching needed. Pure over the map so it is unit-testable (exported).
 */
export function findTailscaleIps(
  ifaces: ReturnType<typeof networkInterfaces>,
): TailscaleIps {
  const out: TailscaleIps = {};
  for (const n of ifaces["tailscale0"] ?? []) {
    if (n.family === "IPv4") out.v4 ??= n.address;
    else if (n.family === "IPv6" && !n.address.startsWith("fe80")) out.v6 ??= n.address;
  }
  return out;
}

/** Wrap an IPv6 literal in brackets for URL hosts; other hosts pass through. */
export function urlHost(addr: string): string {
  return addr.includes(":") ? `[${addr}]` : addr;
}

/** Both standalone and hub listeners are local-only unless explicitly configured. */
export const DEFAULT_BINDS = ["127.0.0.1", "::1"] as const;
export const DEFAULT_PORT = 4173;

/** Coerce a configured/supplied port to a valid positive int port, or undefined. */
export function normalizePort(p: unknown): number | undefined {
  const n = typeof p === "string" ? Number(p) : p;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined;
}

/** pi-remote config (all keys optional; see docs for paths). */
export interface RemoteConfig {
  port?: number;
  bind?: string;
  token?: string;
  hub?: HubOptions & { autoStart?: "ask" | "always" | "never" };
}

/** Result of reading one config file. */
export interface ConfigFileRead {
  /** Parsed values ({} when missing or unparseable). */
  value: Partial<RemoteConfig>;
  /** True when the file did not exist. */
  missing: boolean;
  /** Read/parse error. Only an absent file should select hub defaults. */
  error?: string;
  /** A bad hub section must not discard valid standalone settings. */
  hubError?: string;
}

/** Read a single config file. Missing → {value:{},missing:true}; bad JSON → warn + ignore. */
export function readConfigFile(p: string): ConfigFileRead {
  let raw: string;
  try {
    raw = readFileSync(p, "utf8");
  } catch (err: any) {
    if (err.code === "ENOENT") return { value: {}, missing: true };
    return { value: {}, missing: false, error: "cannot read config file" };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    const value: RemoteConfig = {};
    const port = normalizePort(parsed.port);
    if (port !== undefined) value.port = port;
    if (typeof parsed.bind === "string" && parsed.bind) value.bind = parsed.bind;
    if (typeof parsed.token === "string" && parsed.token.length >= 8) value.token = parsed.token;
    // Reject invalid hub settings without discarding valid standalone settings.
    const hub = parsed.hub;
    if (hub !== undefined) {
      if (!hub || typeof hub !== "object" || Array.isArray(hub)) {
        return { value, missing: false, hubError: "hub must be an object" };
      }
      if (hub.pairing !== undefined && hub.pairing !== "manual" && hub.pairing !== "local") {
        return { value, missing: false, hubError: "hub.pairing must be manual or local" };
      }
      if (hub.autoStart !== undefined && !["ask", "always", "never"].includes(hub.autoStart)) {
        return { value, missing: false, hubError: "hub.autoStart must be ask, always or never" };
      }
      if (hub.bind !== undefined && typeof hub.bind !== "string") {
        return { value, missing: false, hubError: "hub.bind must be a string" };
      }
      const hubPort = normalizePort(hub.port);
      if (hub.port !== undefined && hubPort === undefined) {
        return { value, missing: false, hubError: "hub.port must be an integer from 1 to 65535" };
      }
      if (hub.token !== undefined && typeof hub.token !== "string") {
        return { value, missing: false, hubError: "hub.token must be a string" };
      }
      value.hub = {};
      if (hub.autoStart !== undefined) value.hub.autoStart = hub.autoStart;
      if (hub.pairing !== undefined) value.hub.pairing = hub.pairing;
      if (hub.bind !== undefined) value.hub.bind = hub.bind;
      if (hubPort !== undefined) value.hub.port = hubPort;
      if (hub.token !== undefined) value.hub.token = hub.token;
    }
    return { value, missing: false };
  } catch {
    // JSON.parse errors can include snippets of the secret token.
    console.error(`[pi-remote] invalid config: ${p}`);
    return { value: {}, missing: false, error: "expected a JSON object" };
  }
}

/**
 * Read and merge pi-remote config files.
 *
 * `paths.global` and `paths.project` are plain file paths; the caller decides
 * which exist and whether the project one is trusted. Pi can auto-trust a
 * directory with only this file, so only the port may come from a project.
 */
export function loadConfig(paths: { global?: string; project?: string }): RemoteConfig {
  const read = (p?: string): Partial<RemoteConfig> => (p ? readConfigFile(p).value : {});
  const global = read(paths.global);
  const port = read(paths.project).port;
  return port === undefined ? global : { ...global, port };
}

/** Run fn, returning undefined on any error instead of throwing. */
export function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * Resolve the slash command in `/<name> …` text against pi's dispatchable
 * commands (extension commands, prompt templates, skills — pi.getCommands()).
 * Pi separates the command from its arguments at the first literal space.
 */
function commandFor(pi: ExtensionAPI, text: string) {
  const name = text.slice(1).split(" ", 1)[0];
  return pi.getCommands().find((c) => c.name === name);
}

/** Use pi's in-memory catalogue only on demand, never in a transcript snapshot. */
function modelChoices(ctx: ExtensionContext): readonly ScopedModel[] {
  const scoped = ctx.scopedModels;
  return scoped.length ? scoped : ctx.modelRegistry.getAvailable().map((model) => ({ model }));
}

function currentModel(ctx: ExtensionContext) {
  const model = ctx.model;
  return model ? { provider: model.provider, id: model.id, thinkingLevel: ctx.thinkingLevel ?? null } : null;
}

const SESSION_COMMANDS = [
  { name: "name", description: "Show the session name or set it with /name <name>", source: "builtin" },
  { name: "new", description: "Start a new session…", source: "builtin" },
  { name: "fork", description: "Fork from a previous user message…", source: "builtin" },
];

const PORT_FALLBACK = 10;
const MAX_CLIENTS = 5;
const MAX_BODY = 1024 * 1024;
const HISTORY_PAGE_SIZE = 100;
const PREVIEW_CHARS = 2048;
const PREVIEW_INTERVAL_MS = 250;
const MAX_PREVIEWS = 8;

/** Partial results are snapshots, not deltas. Never retain an image, details,
 * arguments or the whole partial; only inspect a bounded tail of text blocks. */
function previewSource(partial: unknown): string {
  const content = (partial as { content?: unknown })?.content;
  if (!Array.isArray(content)) return "";
  let tail = "";
  const first = Math.max(0, content.length - 16);
  for (let i = content.length - 1; i >= first && tail.length < PREVIEW_CHARS; i--) {
    const block = content[i];
    const text = block?.type === "text" ? block.text : undefined;
    if (typeof text !== "string") continue;
    // Bash sends a growing string. Slicing each intermediate value can force
    // V8 to flatten it in full. Keep just the latest reference until flush.
    if (!tail && text.length >= PREVIEW_CHARS && text.length <= 65536) return text;
    tail = text.slice(tail.length - PREVIEW_CHARS) + tail;
  }
  return tail;
}

/** Optional display labels, not identities. Keep each on one bounded line. */
function clientName(name: string | null): string | null {
  const clean = name?.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
  return clean ? [...clean].slice(0, 32).join("") : null;
}

let htmlCache: string | undefined;
export function loadHtml(): string {
  if (htmlCache !== undefined) return htmlCache;
  try {
    htmlCache = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  } catch {
    htmlCache =
      "<!doctype html><meta charset='utf-8'><title>pi-remote</title>" +
      "<body style='font-family:monospace;background:#111;color:#ddd;padding:2rem'>" +
      "<h2>pi-remote</h2><p>web/index.html not found relative to the extension directory.</p>";
  }
  return htmlCache;
}

export class RemoteServer {
  readonly info: ServerInfo;
  /** One http server per bound address (dual-stack tailscale / loopback). */
  private httpServers: Server[] = [];
  private clients = new Map<ServerResponse, { name: string | null; slowWrites: number }>();
  private bridge?: Bridge;
  // Only cursors issued while walking the current branch are valid. getEntry()
  // alone would also allow arbitrary IDs from abandoned branches.
  private historyCursors = new Set<string>();
  private previews = new Map<string, { pending?: string; sent?: string }>();
  private previewTimer?: NodeJS.Timeout;
  private customTimer?: NodeJS.Timeout;
  private customLeaf: string | null = null;
  private fleet: Fleet = null;
  private subagents?: ReturnType<typeof watchSubagents>;
  // Target for browser actions. A branch switch does not change pi's session ID.
  private viewId = randomUUID();
  private changingModel = false;
  private pendingSwitch?: { viewId?: string };
  private liveUsers = new WeakMap<object, string>();
  private running = false;
  private activity = Date.now();
  private outcome?: "done" | "error";
  private usageCache: ContextUsage | null = null;
  private usageDirty = true;
  // A snapshot can refresh the cache without notifying existing streams.
  private usagePending = false;
  private usageTask?: NodeJS.Immediate;

  // Keep the last reading during a run, but never reuse it for a new view,
  // model or post-compaction context. Unknown counts aren't zero tokens.
  private contextUsage(ctx: ExtensionContext, cachedOnly = false) {
    if (!cachedOnly && this.usageDirty) {
      this.usageCache = safe(() => ctx.getContextUsage()) ?? this.usageCache;
      this.usageDirty = false;
    }
    const contextWindow = ctx.model?.contextWindow;
    return this.usageCache ?? (contextWindow ? { contextWindow, tokens: null, percent: null } : null);
  }

  private cancelUsage(): void {
    this.usagePending = false;
    clearImmediate(this.usageTask);
    this.usageTask = undefined;
  }

  // Pi projects the entire branch. Write paged hello first, then do one
  // shared read for all viewers, never one per tool or streaming delta.
  private deferUsage(): void {
    if ((!this.usageDirty && !this.usagePending) || this.usageTask || !this.clients.size) return;
    this.usageTask = setImmediate(() => {
      this.usageTask = undefined;
      this.usagePending = false;
      if (!this.bridge || !this.clients.size) return;
      const usage = this.contextUsage(this.bridge.ctx);
      if (usage) this.forward({ type: "usage", usage });
    }).unref();
  }

  private resetUsage(): void {
    this.cancelUsage();
    this.usageCache = null;
    this.usageDirty = true;
  }

  refreshUsage(ctx: ExtensionContext) {
    this.resetUsage();
    return this.clients.size ? this.contextUsage(ctx) : null;
  }
  private pingTimer?: ReturnType<typeof setInterval>;

  readonly hub?: HubLink;

  constructor(bridge: Bridge, opts: ServerOptions = {}, hub?: HubLink) {
    this.bridge = bridge;
    this.hub = hub;
    let binds: string[];
    if (opts.bind === "tailscale") {
      // Listen on every tailnet family present (v4 first: most tailnet
      // clients can route it). Falls back to loopback when undetected.
      const ts = detectTailscaleIps();
      binds = [ts.v4, ts.v6].filter((x): x is string => x !== undefined);
      if (binds.length === 0) binds = ["127.0.0.1"];
    } else if (opts.bind) {
      if (!isIP(opts.bind)) throw new Error("bind must be an IPv4 or IPv6 address or tailscale");
      binds = [opts.bind];
    } else {
      // Loopback by default — even when Tailscale is present. Tailnet
      // exposure is opt-in ("tailscale", an explicit IP, or 0.0.0.0/::).
      binds = [...DEFAULT_BINDS];
    }
    this.info = {
      port: normalizePort(opts.port) ?? DEFAULT_PORT,
      binds,
      token:
        opts.token && opts.token.length >= 8
          ? opts.token
          : randomBytes(16).toString("base64url"),
      url: "",
    };
  }

  get isRunning(): boolean {
    return this.running;
  }

  get hasViewers(): boolean {
    return this.clients.size > 0;
  }

  /** Keep SSE connections, but never retain a stale pi context during handoff. */
  detach(): void {
    this.stopWatching();
    this.bridge?.dispose?.();
    this.bridge = undefined;
    this.resetUsage();
    this.changingModel = false;
    this.liveUsers = new WeakMap();
    this.historyCursors.clear();
    this.clearPreviews();
    htmlCache = undefined;
  }

  rebind(bridge: Bridge): void {
    this.detach();
    this.bridge = bridge;
    this.outcome = undefined;
    this.viewId = randomUUID();
    // Only the first replacement can receive a pending fork's draft. A
    // subsequent switch or /tree before the HTTP reply invalidates it.
    if (this.pendingSwitch) this.pendingSwitch.viewId ??= this.viewId;
  }

  refresh(reason: string): void {
    this.stopWatching();
    this.resetUsage();
    if (reason === "tree" || reason === "sync") this.historyCursors.clear();
    if (reason === "tree") {
      this.outcome = undefined;
      this.viewId = randomUUID();
      this.liveUsers = new WeakMap();
      this.clearPreviews();
    }
    this.activity = Date.now();
    if (this.clients.size) this.forward({ type: "session_changed", reason, snapshot: this.snapshot(HISTORY_PAGE_SIZE) });
    this.startWatching();
  }

  /** One node:http server listening on (port, addr). Rejects on listen errors. */
  private listenOne(addr: string, port: number): Promise<Server> {
    const s = this.makeServer();
    return new Promise<void>((ok, fail) => {
      s.once("error", fail);
      s.listen(port, addr, () => {
        s.removeListener("error", fail);
        ok();
      });
    }).then(() => s);
  }

  private serve(req: IncomingMessage, res: ServerResponse): void {
    // A client dying mid-response surfaces as an async error, not a throw.
    res.on("error", () => undefined);
    this.handle(req, res).catch((err) => {
      console.error(`[pi-remote] request handler error: ${err?.message ?? err}`);
      // The peer may have closed the stream while an operation was awaiting pi.
      safe(() => {
        if (res.headersSent) res.destroy();
        else this.json(res, 500, { error: "internal error" });
      });
    });
  }

  /** One node:http server (a server can only bind one address). */
  private makeServer(): Server {
    const s = createServer((req, res) => this.serve(req, res));
    // Bound total connections per socket (FD exhaustion) if bound non-loopback.
    s.maxConnections = 100;
    return s;
  }

  async start(): Promise<ServerInfo> {
    if (this.running) return this.info;
    const servers: Server[] = [];
    if (this.hub) await this.hub.start((req, res) => this.serve(req, res));
    else await this.listen(servers);
    this.httpServers = servers;
    this.running = true;
    this.pingTimer = setInterval(() => {
      for (const res of this.clients.keys()) {
        try {
          res.write(": ping\n\n");
        } catch {
          /* ignore */
        }
      }
    }, 20_000);
    this.pingTimer.unref?.();
    return this.info;
  }

  // Release only the listening sockets for a conflicting replacement. Keep
  // the bridge, token, view and open SSE responses until it commits.
  pauseForReplacement(port: number, standalone: boolean): boolean {
    if (!this.running || this.hub || this.info.port < port || this.info.port > port + (standalone ? PORT_FALLBACK : 0)) return false;
    for (const listener of this.httpServers.splice(0)) listener.close();
    return true;
  }

  async restoreListeners(): Promise<void> {
    if (this.running && !this.hub && !this.httpServers.length) await this.listen(this.httpServers, 0);
  }

  private async listen(servers: Server[], fallback = PORT_FALLBACK): Promise<void> {
    // All addresses must bind the same port. Roll back the whole set on fallback.
    let bound: number | undefined;
    outer: for (let offset = 0; offset <= fallback; offset++) {
      const port = this.info.port + offset;
      if (port > 65535) break;
      try {
        for (const addr of this.info.binds) servers.push(await this.listenOne(addr, port));
      } catch (err: any) {
        // Roll back the partially bound set, then retry the next port.
        for (const s of servers) {
          try {
            s.close();
          } catch {
            /* ignore */
          }
        }
        servers.length = 0;
        if (err?.code !== "EADDRINUSE") throw err;
        continue outer;
      }
      bound = port;
      break;
    }
    if (bound === undefined) {
      throw new Error(
        `no free port for [${this.info.binds.join(", ")}] in ${this.info.port}..${Math.min(65535, this.info.port + fallback)}`,
      );
    }
    this.info.port = bound;
    const first = this.info.binds[0];
    const host =
      first === "0.0.0.0" || first === "::" || first === "127.0.0.1" || first === "::1"
        ? "localhost"
        : urlHost(first);
    this.info.url = `http://${host}:${bound}`;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.detach();
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const res of this.clients.keys()) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    this.hub?.stop();
    const servers = this.httpServers;
    this.httpServers = [];
    await Promise.all(
      servers.map(
        (s) =>
          new Promise<void>((ok) => {
            const t = setTimeout(ok, 500);
            t.unref?.();
            s.close(() => ok());
          }),
      ),
    );
  }

  /** Broadcast a wire event to all connected clients. No-op when none are connected. */
  forward(event: Record<string, unknown>, except?: ServerResponse): void {
    if (event.type === "message_end" || event.type === "custom") {
      this.usageDirty = true;
      this.usagePending = this.hasViewers;
    } else if (event.type === "agent" && event.phase === "start") this.usageDirty = true;
    if (event.type === "turn" && event.phase === "end") this.deferUsage();
    // The hub only polls summaries for background agents (no SSE subscribers).
    if (this.hub && this.running) {
      if (event.type === "agent" || event.type === "tool_start") this.activity = Date.now();
      if (event.type === "agent" && event.phase === "start") this.outcome = undefined;
      if (event.type === "message_end") {
        const msg = event.message as { role?: string; stopReason?: string; errorMessage?: string };
        if (msg?.role === "assistant") this.outcome = msg.stopReason === "error" || msg.errorMessage ? "error" : "done";
      }
    }
    if (!this.running || this.clients.size === 0) return;
    // A third-party tool can supply non-serializable arguments. Never let
    // a web client interrupt pi's event dispatch.
    const data = safe(() => JSON.stringify(event));
    if (!data) return;
    const frame = `event: msg\ndata: ${data}\n\n`;
    for (const [res, client] of this.clients) {
      if (res === except) continue;
      try {
        // Honor backpressure: a stalled client is dropped (it auto-reconnects
        // and re-snapshots) instead of buffering unboundedly in process memory.
        if (!res.write(frame)) {
          if (++client.slowWrites >= 3) {
            // Drop NOW, not on 'close': a keep-alive socket stays open past
            // res.end(), so the response would linger in the set and the next
            // forward() would write to an ended response — on Node 22 that
            // emits an unhandled async 'error' (ERR_STREAM_WRITE_AFTER_END)
            // that kills pi.
            this.removeClient(res);
            res.end();
          }
        } else {
          client.slowWrites = 0;
        }
      } catch {
        this.removeClient(res);
        res.destroy();
      }
    }
  }

  // Idle pi.sendMessage() appends to the branch without calling extension
  // message hooks. Use one cheap leaf check per watched view, not per tab.
  private startWatching(): void {
    this.deferUsage();
    if (this.customTimer || !this.clients.size || !this.bridge) return;
    const { ctx, pi } = this.bridge;
    this.customLeaf = safe(() => ctx.sessionManager.getLeafEntry()?.id) ?? null;
    this.customTimer = setInterval(() => safe(() => {
      this.syncCustom();
      // A tool can run for minutes between message_end and turn_end. Read
      // dirty usage after pi has committed the message, not on every delta.
      this.deferUsage();
    }), 1000).unref();
    if (pi.events) {
      this.subagents = safe(() => watchSubagents(pi.events, ctx.sessionManager.getSessionId(), fleet => {
        if (JSON.stringify(this.fleet) === JSON.stringify(fleet)) return;
        this.fleet = fleet;
        this.forward({ type: "subagents", fleet });
      }));
    }
  }

  private stopWatching(): void {
    this.cancelUsage();
    clearInterval(this.customTimer);
    this.customTimer = undefined;
    this.customLeaf = null;
    this.subagents?.dispose();
    this.subagents = undefined;
    this.fleet = null;
  }

  subagentActivity(toolName: string): void {
    if (toolName === "subagent" || toolName === "subagent_workflow") this.subagents?.refresh();
  }

  syncCustom(): void {
    if (!this.customTimer || !this.bridge) return;
    const sm = this.bridge.ctx.sessionManager;
    const leaf = sm.getLeafEntry();
    if ((leaf?.id ?? null) === this.customLeaf) return;
    const entries = [];
    let entry = leaf;
    let remaining = HISTORY_PAGE_SIZE;
    while (true) {
      // A new root is a different branch. A bulk append instead needs just
      // a fresh page; don't replay a partial tail or move the draft.
      if (!entry) return this.refresh("tree");
      if (remaining-- === 0) return this.refresh("sync");
      const custom = customEntry(entry);
      if (custom) entries.push(custom);
      if (entry.parentId === this.customLeaf) break;
      entry = entry.parentId ? sm.getEntry(entry.parentId) : undefined;
    }
    this.customLeaf = leaf?.id ?? null;
    if (entries.length) this.forward({ type: "custom", entries: entries.reverse() });
  }

  /** One trailing-edge timer for all tools, and no work when nobody is watching. */
  preview(id: string, partial: unknown): void {
    if (!this.clients.size || !this.bridge || !id) return;
    let slot = this.previews.get(id);
    if (!slot && this.previews.size >= MAX_PREVIEWS) return;
    const source = safe(() => previewSource(partial));
    if (!source) return;
    if (!slot) {
      slot = {};
      this.previews.set(id, slot);
    }
    slot.pending = source;
    if (this.previewTimer) return;
    this.previewTimer = setTimeout(() => {
      this.previewTimer = undefined;
      const updates = [];
      for (const [toolCallId, slot] of this.previews) {
        if (!slot.pending) continue;
        // Copy the small slice so a quiet tool cannot pin its entire output.
        const tail = slot.pending.slice(-PREVIEW_CHARS);
        const text = stripVTControlCharacters(Buffer.from(tail).toString());
        slot.pending = undefined;
        if (!text || text === slot.sent) continue;
        slot.sent = text;
        updates.push({ toolCallId, text });
      }
      if (updates.length) this.forward({ type: "tool_preview", updates });
    }, PREVIEW_INTERVAL_MS);
    this.previewTimer.unref();
  }

  clearPreviews(id?: string): void {
    if (id === undefined) this.previews.clear();
    else this.previews.delete(id);
    if (!this.previews.size && this.previewTimer) {
      clearTimeout(this.previewTimer);
      this.previewTimer = undefined;
    }
  }

  // Pi appends the same user message object after message_end. A weak key
  // lets a live row target its eventual entry without polling or guessing
  // based on text/timestamps (which can repeat), or retaining the message.
  liveUserId(message: object): string | undefined {
    if (!this.clients.size) return;
    const id = `live:${randomUUID()}`;
    this.liveUsers.set(message, id);
    return id;
  }

  private forkTarget(sm: ExtensionContext["sessionManager"], id: string): string | undefined {
    // getEntry(id) alone would also accept messages on abandoned branches.
    let entry = sm.getLeafEntry();
    while (entry) {
      if (entry.type === "message" && entry.message.role === "user" &&
          (entry.id === id || this.liveUsers.get(entry.message) === id)) return entry.id;
      entry = entry.parentId ? sm.getEntry(entry.parentId) : undefined;
    }
  }

  /** Walk parent pointers instead of materializing the entire branch. The
   * cursor points to the next older displayable entry, unaffected by appends. */
  private history(sm: ExtensionContext["sessionManager"], limit: number, cursor?: string) {
    const entries: unknown[] = [];
    let older: string | null = null;
    let needsCall = false;
    let entry = cursor ? sm.getEntry(cursor) : sm.getLeafEntry();
    while (entry) {
      const { id, timestamp, parentId } = entry;
      const custom = customEntry(entry);
      if (custom || (entry.type === "message" && entry.message.role !== "custom") || entry.type === "compaction") {
        // Include the assistant that requested a batch of parallel tools. Keep
        // a hard ceiling even for damaged history containing only results.
        if (entries.length >= limit && (!needsCall || entries.length >= 2 * limit)) {
          this.historyCursors.add(id);
          older = id;
          break;
        }
        if (custom) entries.push(custom);
        else if (entry.type === "message") {
          const message = sanitizeMessage(entry.message);
          if (message?.role === "toolResult") needsCall = true;
          else if (message?.role === "assistant" || message?.role === "user") needsCall = false;
          if (message) entries.push({ kind: "message", id, timestamp, message });
        } else if (entry.type === "compaction") {
          entries.push({ kind: "compaction", id, timestamp, summary: entry.summary, tokensBefore: entry.tokensBefore });
        }
      }
      entry = parentId ? sm.getEntry(parentId) : undefined;
    }
    return { entries: entries.reverse(), older };
  }

  /** SSE uses a bounded first page. Direct /api/state clients retain full history. */
  snapshot(limit = Infinity): Record<string, unknown> {
    if (!this.bridge) throw new Error("session unavailable");
    const { pi, ctx, inflight: getInflight } = this.bridge;
    const { entries, older } = safe(() => this.history(ctx.sessionManager, limit)) ?? { entries: [], older: null };
    // Append the in-flight assistant message: it is not in getBranch() yet
    // (pi commits at message_end) and its message_start already went out —
    // without this, a client connecting mid-stream would miss the message
    // entirely (deltas alone are orphaned without the start).
    const inflight = getInflight?.();
    if (inflight && (inflight as Record<string, unknown>).role === "assistant") {
      entries.push({ kind: "message", streaming: true, message: sanitizeMessage(inflight) });
    }
    const model = ctx.model;
    return {
      viewId: this.viewId,
      ...this.clientInfo(),
      sessionId: safe(() => ctx.sessionManager.getSessionId()) ?? null,
      sessionFile: safe(() => ctx.sessionManager.getSessionFile()) ?? null,
      sessionName: safe(() => pi.getSessionName()) ?? null,
      cwd: ctx.cwd,
      model: model ? `${model.provider}/${model.id}` : null,
      thinkingLevel: ctx.thinkingLevel ?? null,
      busy: safe(() => !ctx.isIdle()) ?? false,
      // Pi's context estimator itself walks and projects the full branch.
      usage: this.contextUsage(ctx, !!older),
      older,
      fleet: this.fleet,
      toolPreviews: Array.from(this.previews, ([toolCallId, slot]) => ({ toolCallId, text: slot.sent })).filter((p) => p.text),
      // Dispatchable slash commands for the web composer's dropdown.
      commands: [...SESSION_COMMANDS, ...pi.getCommands()
        .filter((c) => !SESSION_COMMANDS.some((s) => s.name === c.name))
        .map((c) => ({ name: c.name, description: c.description ?? null, source: c.source }))],
      entries,
    };
  }

  // ------------------------------------------------------------------- HTTP

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // The URL carries the token (?t= for SSE) — never send it as a Referer.
        "referrer-policy": "no-referrer",
      });
      res.end(req.method === "HEAD" ? "" : loadHtml());
      return;
    }

    if (!this.checkAuth(req, url)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    // Stop is also available during session handoff.
    if (url.pathname === "/api/stop") {
      if (req.method !== "POST") return this.notAllowed(res);
      this.json(res, 200, { ok: true, stopping: true });
      setTimeout(() => void this.stop(), 50);
      return;
    }
    const bridge = this.bridge;
    if (!bridge) return this.json(res, 503, { error: "session changing" });
    // Message/abort API clients may omit this header. Browser actions target
    // the rendered view; models and session switches always require it.
    const view = req.headers["x-pi-remote-view"];
    if (req.method === "POST" && view !== undefined && view !== this.viewId) {
      return this.json(res, 412, { error: "session or branch changed" });
    }

    if (this.hub && url.pathname === "/api/summary" && req.method === "GET") {
      // Listing agents must not serialize history, previews or credentials.
      return this.json(res, 200, {
        link: this.hub.linkId, activity: this.activity, outcome: this.outcome,
        name: safe(() => bridge.pi.getSessionName()?.slice(0, 200)),
        cwd: bridge.ctx.cwd.slice(-512),
        busy: !bridge.ctx.isIdle(),
      });
    }
    switch (url.pathname) {
      case "/api/state": {
        if (req.method !== "GET") return this.notAllowed(res);
        this.json(res, 200, this.snapshot());
        return;
      }
      case "/api/history": {
        if (req.method !== "GET") return this.notAllowed(res);
        if (view !== this.viewId) return this.json(res, 412, { error: "session or branch changed" });
        const cursor = url.searchParams.get("cursor");
        if (!cursor || !this.historyCursors.has(cursor)) return this.json(res, 400, { error: "invalid history cursor" });
        res.setHeader("cache-control", "no-store");
        this.json(res, 200, { viewId: this.viewId, ...this.history(bridge.ctx.sessionManager, HISTORY_PAGE_SIZE, cursor) });
        return;
      }
      case "/api/stream": {
        if (req.method !== "GET" && req.method !== "HEAD") return this.notAllowed(res);
        if (this.clients.size >= MAX_CLIENTS) return this.json(res, 429, { error: "too many clients" });
        if (req.method === "HEAD") {
          res.writeHead(200, { "cache-control": "no-store" });
          res.end();
          return;
        }
        this.addClient(res, clientName(url.searchParams.get("name")));
        return;
      }
      case "/api/models": {
        if (req.method !== "GET") return this.notAllowed(res);
        if (view !== this.viewId) return this.json(res, 412, { error: "session or branch changed" });
        // Never serialize model objects: they can contain credentials and headers.
        const models = modelChoices(bridge.ctx).map(({ model, thinkingLevel }) => ({
          provider: model.provider, id: model.id, levels: bridge.getSupportedThinkingLevels(model), preferred: thinkingLevel,
        }));
        res.setHeader("cache-control", "no-store");
        return this.json(res, 200, { current: currentModel(bridge.ctx), models });
      }
      case "/api/session":
      case "/api/model":
      case "/api/message": {
        if (req.method !== "POST") return this.notAllowed(res);
        const target = this.viewId;
        if (url.pathname !== "/api/message" && view !== target) return this.json(res, 412, { error: "session or branch changed" });
        let body: any;
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          return this.json(res, 400, { error: "invalid JSON body" });
        }
        if (bridge !== this.bridge) return this.json(res, 503, { error: "session changed" });
        if (target !== this.viewId) return this.json(res, 412, { error: "session or branch changed" });
        if (this.pendingSwitch) return this.json(res, 409, { error: "session switch in progress" });
        if (url.pathname === "/api/session") return this.handleSession(res, bridge, body);
        if (url.pathname === "/api/model") return this.handleModel(res, bridge, target, body);
        return this.handleMessage(res, bridge, body);
      }
      case "/api/abort": {
        if (req.method !== "POST") return this.notAllowed(res);
        const idle = safe(() => bridge.ctx.isIdle());
        if (idle === undefined) return this.json(res, 500, { error: "session context unavailable" });
        if (idle) return this.json(res, 409, { error: "agent is idle" });
        try {
          bridge.ctx.abort();
          this.json(res, 200, { ok: true });
        } catch (err: any) {
          this.json(res, 500, { error: String(err?.message ?? err) });
        }
        return;
      }
      default:
        this.json(res, 404, { error: "not found" });
    }
  }

  private async handleSession(res: ServerResponse, bridge: Bridge, body: any): Promise<void> {
    const fork = body?.action === "fork";
    if ((!fork && body?.action !== "new") || body.confirmed !== true) {
      return this.json(res, 400, { error: "confirm a new session or fork" });
    }
    if (this.changingModel || !bridge.ctx.isIdle()) {
      return this.json(res, 409, { error: "wait for pi to finish before switching sessions" });
    }
    let entryId: string | undefined;
    if (fork) {
      if (typeof body.entryId === "string" && body.entryId) entryId = this.forkTarget(bridge.ctx.sessionManager, body.entryId);
      if (!entryId) return this.json(res, 400, { error: "choose a user message on the current branch" });
    }
    this.pendingSwitch = {};
    try {
      const { cancelled } = await bridge.switchSession(entryId);
      // The old bridge is stale now. Only the replacement can confirm success.
      if (cancelled) return this.json(res, 409, { error: "session switch cancelled in pi" });
      if (!this.bridge || this.viewId !== this.pendingSwitch.viewId) {
        return this.json(res, 503, { error: "could not confirm the replacement session" });
      }
      this.json(res, 200, { ok: true, viewId: this.viewId });
    } catch {
      this.json(res, 503, { error: "could not switch sessions; check the pi terminal" });
    } finally {
      this.pendingSwitch = undefined;
    }
  }

  private async handleModel(res: ServerResponse, bridge: Bridge, viewId: string, body: any): Promise<void> {
    const { pi, ctx } = bridge;
    if (typeof body?.provider !== "string" || typeof body.id !== "string") {
      return this.json(res, 400, { error: "provider and model id are required" });
    }
    if (this.changingModel) return this.json(res, 409, { error: "model change in progress" });
    if (!ctx.isIdle()) return this.json(res, 409, { error: "wait for pi to finish before changing models" });
    // An old thinking-level edit must not switch back to a model another tab left.
    const current = currentModel(ctx);
    const expected = body.current;
    const matches = current === null ? expected === null :
      expected?.provider === current.provider && expected.id === current.id && expected.thinkingLevel === current.thinkingLevel;
    if (!matches) {
      return this.json(res, 412, { error: "model or thinking level changed; reopen the picker" });
    }
    const { provider, id, thinkingLevel } = body;
    const choice = modelChoices(ctx).find(({ model }) => model.provider === provider && model.id === id);
    if (!choice) return this.json(res, 400, { error: "model unavailable in this session" });
    if (thinkingLevel !== undefined && !bridge.getSupportedThinkingLevels(choice.model).includes(thinkingLevel)) {
      return this.json(res, 400, { error: "unsupported thinking level" });
    }
    const switching = !current || current.provider !== provider || current.id !== id;
    if (!switching && (thinkingLevel === undefined || current.thinkingLevel === thinkingLevel)) {
      return this.json(res, 200, { current });
    }
    this.changingModel = true;
    try {
      if (switching) {
        if (!await pi.setModel(choice.model)) {
          return this.json(res, 503, { error: "model authentication unavailable; check /login in pi" });
        }
        // Provider auth and extension hooks can yield. Never follow a switch
        // with a thinking change on a replacement session, branch or model.
        if (bridge !== this.bridge || viewId !== this.viewId) return this.json(res, 412, { error: "session or branch changed" });
        if (!ctx.model || ctx.model.provider !== provider || ctx.model.id !== id || !ctx.isIdle()) {
          return this.json(res, 409, { error: "session changed while switching; check the current model and level" });
        }
      }
      const level = thinkingLevel ?? (switching ? choice.thinkingLevel : undefined);
      if (level !== undefined && ctx.thinkingLevel !== level) pi.setThinkingLevel(level);
      safe(() => ctx.ui.notify("[pi-remote] model settings updated from web", "info"));
      this.json(res, 200, { current: currentModel(ctx) });
    } catch {
      // Provider errors can include private URLs, auth commands or headers.
      this.json(res, 503, { error: "could not apply model settings; check the model and login in pi" });
    } finally {
      if (bridge === this.bridge) this.changingModel = false;
    }
  }

  private handleMessage(res: ServerResponse, bridge: Bridge, body: any): void {
    const text = typeof body?.text === "string" ? body.text : "";
    const mode = body?.mode === "steer" ? "steer" : body?.mode === "followUp" ? "followUp" : "send";
    if (!text.trim()) {
      this.json(res, 400, { error: "text is required" });
      return;
    }
    const { pi, ctx } = bridge;
    // Neither a standalone browser nor a paired agent may administer a hub
    // or change sharing modes. Pi splits extension commands on a literal space.
    if (/^\/web(?: |$)/i.test(text) && !/^\/web(?: +(?:start|status|url|config|stop))?\s*$/.test(text)) {
      return this.json(res, 400, { error: "change sharing mode from the agent terminal" });
    }
    // TUI built-ins aren't in pi.getCommands(). Never send these to a model.
    if (/^\/name(?:\s|$)/.test(text)) {
      const name = text.slice(5).trim().replace(/[\r\n]+/g, " ");
      if (name.length > 200 || /[\p{Cc}\p{Bidi_Control}]/u.test(name)) {
        return this.json(res, 400, { error: "use up to 200 characters without control characters" });
      }
      try {
        if (name && name !== pi.getSessionName()) pi.setSessionName(name);
        const sessionName = pi.getSessionName() ?? null;
        const result = !sessionName ? "Usage: /name <name>" : `${name ? "Session name set" : "Session name"}: ${sessionName}`;
        this.forward({ type: "command", text: "/name", source: "web", result });
        return this.json(res, 202, { ok: true, mode, command: true, sessionName });
      } catch {
        return this.json(res, 503, { error: "session name unavailable" });
      }
    }
    if (/^\/(?:new|fork)(?:\s|$)/.test(text)) {
      return this.json(res, 400, { error: "use New session or Fork and confirm the switch" });
    }
    // Slash-command dispatch (TUI parity): with expandPromptTemplates set, pi
    // runs a registered extension command immediately — even while streaming;
    // /skill: and /template names expand to a user message; unknown /text
    // stays a literal message.
    const cmd = text.startsWith("/") ? commandFor(pi, text) : undefined;
    const runsCommand = cmd?.source === "extension";
    if (!runsCommand && this.changingModel) return this.json(res, 409, { error: "model change in progress" });
    if (mode === "send" && !runsCommand) {
      const idle = safe(() => ctx.isIdle());
      if (idle === false) {
        this.json(res, 409, { error: "busy", hint: "use mode 'steer' or 'followUp'" });
        return;
      }
    }
    try {
      // While serving, /web [start] means status. Keep that meaning even
      // if a concurrent /web stop is ahead of it in the command queue.
      const dispatch = runsCommand && /^\/web(?: +start)?\s*$/.test(text) ? "/web status" : text;
      pi.sendUserMessage(
        dispatch,
        mode === "send" ? { expandPromptTemplates: true } : { deliverAs: mode, expandPromptTemplates: true },
      );
    } catch (err: any) {
      this.json(res, 503, { error: `send failed: ${err?.message ?? err}` });
      return;
    }
    // Regular messages get a TUI note; commands produce their own TUI output
    // (and a second notify would clobber it in the TUI's single notification
    // slot). Web clients get the `command` echo event below.
    if (!runsCommand) {
      try {
        ctx.ui?.notify?.("[pi-remote] message sent from web", "info");
      } catch {
        /* non-TUI context */
      }
    }
    // An executed command commits no transcript entry, so echo it on the
    // wire — without this, clients would see nothing for a /cmd from the web.
    if (runsCommand) this.forward({ type: "command", text, source: "web" });
    this.json(res, 202, { ok: true, mode, command: runsCommand || undefined });
  }

  private checkAuth(req: IncomingMessage, url: URL): boolean {
    const header = req.headers["authorization"];
    const provided =
      url.searchParams.get("t") ??
      (typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : undefined) ??
      (typeof req.headers["x-pi-remote-token"] === "string" ? req.headers["x-pi-remote-token"] : undefined);
    const expected = this.hub ? this.hub.token : this.info.token;
    if (!provided || !expected) return false;
    const a = Buffer.from(String(provided));
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private clientInfo() {
    return { clients: Array.from(this.clients.values(), (client) => client.name), clientLimit: MAX_CLIENTS };
  }

  private removeClient(res: ServerResponse): void {
    if (!this.clients.delete(res)) return;
    if (!this.clients.size) {
      this.stopWatching();
      return this.clearPreviews();
    }
    // A slow client can drop mid-broadcast. Finish that frame before sending
    // the updated list so a stale list can never arrive after the new one.
    queueMicrotask(() => this.forward({ type: "clients", ...this.clientInfo() }));
  }

  private addClient(res: ServerResponse, name: string | null): void {
    // Flush committed custom entries to existing viewers before this stream
    // receives those same entries in hello. No per-client deduplication.
    this.syncCustom();
    // Include this stream in its own hello. Only announce it to the other
    // clients once the snapshot has serialized and the write succeeded.
    this.clients.set(res, { name, slowWrites: 0 });
    const drop = () => this.removeClient(res);
    res.on("error", drop);
    res.on("close", drop);
    try {
      const hello = JSON.stringify(this.snapshot(HISTORY_PAGE_SIZE));
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        ...(this.hub ? {} : { connection: "keep-alive" }),
      });
      res.write(`retry: 2000\n\nevent: hello\ndata: ${hello}\n\n`);
    } catch (err) {
      this.clients.delete(res);
      throw err;
    }
    this.forward({ type: "clients", ...this.clientInfo() }, res);
    this.startWatching();
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private notAllowed(res: ServerResponse): void {
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "method not allowed" }));
  }
}

export async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

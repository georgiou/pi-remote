/** Optional pi-remote hub. Only agents initiate connections. The hub never
 * dials a host, port or socket supplied by an agent or a browser. */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, watch, type FSWatcher, type WatchListener } from "node:fs";
import * as http from "node:http";
import * as h2 from "node:http2";
import { basename, dirname, join } from "node:path";
import * as net from "node:net";
import * as tls from "node:tls";
import { DEFAULT_BINDS, DEFAULT_PAIRING, DEFAULT_PORT, readConfigFile, resolveBind, resolveHubToken, type HubOptions } from "./config.ts";
import { loadHtml, readBody, setSecurityHeaders, SSE_HEADERS, urlHost } from "./server.ts";

// Bind only a private filesystem socket, never an abstract socket or a TCP
// fallback. Node can silently truncate long Unix socket paths on some systems.
export function hubPresent(path: string): boolean {
  const dir = lstatSync(dirname(path), { throwIfNoEntry: false });
  if (!dir) return false;
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700) {
    throw new Error(`expected a private (0700) hub directory: ${dirname(path)}`);
  }
  if (Buffer.byteLength(path) > 103) throw new Error("hub socket path too long");
  const socket = lstatSync(path, { throwIfNoEntry: false });
  if (!socket) return false;
  if (!socket.isSocket() || socket.uid !== dir.uid || (socket.mode & 0o777) !== 0o600) {
    throw new Error(`expected a private (0600) hub socket: ${path}`);
  }
  return true;
}

// Unix permissions alone cannot authenticate another sandbox running as the
// same uid. Use Node's PSK-only TLS over the socket with a distinct random
// secret per pairing. No certificate suites, no plaintext registration key.
const cipher = "ECDHE-PSK-CHACHA20-POLY1305";
export const transport = {
  ciphers: cipher, minVersion: "TLSv1.2", maxVersion: "TLSv1.2", ALPNProtocols: ["h2"],
} as const;
export const newKey = () => randomBytes(32).toString("base64url");
export const CONTROL_PROTOCOL = "pi-remote-control/1";
export const INFO_PROTOCOL = "pi-remote-info/1";
export type HubAction = "status" | "pair" | "pairs" | `revoke:${string}` | "stop" | "restart";
const managementId = /^admin:(?:status|pair|pairs|revoke:[a-f0-9]{16}|stop|restart)$/;
export const pairId = (key: string) => identity(key).slice(0, 16);

// Only passed over the inherited worker IPC pipe, never the management socket.
export interface HubHandoff {
  pairs: string[];
  automatic: string[];
  idleLocal: string[];
  routes: { identity: string; id: string; link: string }[];
}
// Give the existing per-request token check a fresh credential bound to
// this TLS session. Neither the browser key nor a pairing key is forwarded.
const channelToken = (socket: tls.TLSSocket) =>
  socket.exportKeyingMaterial(32, "EXPORTER-pi-remote", Buffer.from("v1")).toString("base64url");
// A separate, short-lived read capability tied to this exact agent connection.
const infoKey = (socket: tls.TLSSocket) => socket.exportKeyingMaterial(32, "EXPORTER-pi-remote-info", Buffer.from("v1"));
function identity(key: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("invalid agent pairing key");
  return createHash("sha256").update(key).digest("hex");
}

const capacityError = "pairing limit reached (64); disconnect a local agent or stop/start to clear manual pairings";
const joinPath = (path: string) => join(dirname(path), "join.sock");
export const offersLocalPairing = (path: string) => hubPresent(joinPath(path));

/** Same-user bootstrap only. This socket has no command protocol:
 * it returns one new, agent-only credential and closes. The subsequent link
 * still has to authenticate both peers on hub.sock like any manual pairing. */
export async function localPair(path: string): Promise<string> {
  const endpoint = joinPath(path);
  if (!hubPresent(path) || !hubPresent(endpoint)) {
    throw new Error("local pairing unavailable; enable hub.pairing=local on the hub and stop/start it, or use manual pairing");
  }
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: endpoint });
    const deadline = setTimeout(() => socket.destroy(), 3000);
    let key = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      key += chunk;
      if (key.length > 43) socket.destroy();
    });
    socket.on("error", () => socket.destroy());
    socket.once("end", () => {
      if (/^[A-Za-z0-9_-]{43}$/.test(key)) resolve(key);
    });
    socket.once("close", () => {
      clearTimeout(deadline);
      reject(new Error("local pairing failed; check hub status, socket and pairing capacity"));
    });
  });
}

/** One outbound connection. HTTP/2 multiplexes the fixed pi operations and
 * SSE streams backwards over it. The agent's HTTP server never calls listen. */
export class HubLink {
  // Bump only for changes that need a new server/link on /reload. Ordinary
  // reloads retain the live connection, browser route and in-flight requests.
  static readonly revision = 3; // Replace listeners without reports, Markdown and prompt status.
  readonly revision = HubLink.revision;

  static resume(previous: HubLink): HubLink {
    // v0.6 links have a key but no localConfig: keep them manual. Transfer
    // only the connection credentials, never the old pi context or timers.
    identity(previous.key);
    const link = new HubLink(previous.path, previous.key, previous.localConfig);
    link.active = true;
    return link;
  }

  // Static so a compatible link retained across /reload can use the new query.
  static infoAuth(link: HubLink) {
    if (!link.connected || !link.socket || link.socket.destroyed) return;
    return { identity: `info:${identity(link.key)}`, psk: infoKey(link.socket) };
  }

  // A fresh pairing using the same key must not inherit an open browser tab.
  readonly linkId = randomUUID();
  private socket?: tls.TLSSocket;
  private cancelRetry?: () => void;
  private retryDelay = 1000;
  private active = false;
  token?: string;
  get connected(): boolean { return !!this.token; }

  readonly path: string;
  private key: string;
  private readonly localConfig?: string;

  constructor(path: string, key: string, localConfig?: string) {
    this.path = path;
    this.key = key;
    this.localConfig = localConfig;
  }

  matches(previous: HubLink): boolean {
    return this.path === previous.path && this.key === previous.key && this.localConfig === previous.localConfig;
  }

  // Only links originally paired automatically can acquire another key.
  // Recheck global policy without retaining the launching pi instance.
  get canPairLocally(): boolean {
    if (!this.localConfig || process.env.PI_REMOTE_HUB_PAIR !== undefined) return false;
    const config = readConfigFile(this.localConfig);
    return !config.error && !config.hubError && (config.value.hub?.pairing ?? DEFAULT_PAIRING) === "local";
  }

  async start(serve: (req: h2.Http2ServerRequest, res: h2.Http2ServerResponse) => void): Promise<void> {
    const server = h2.createServer({ settings: { maxConcurrentStreams: 20 } }, serve);
    server.on("sessionError", () => {});
    server.on("session", session => session.on("stream", stream => stream.on("error", () => {})));
    const rejected = new Error("hub connection or authentication failed; check /web pair in the hub");
    const reconnect = async () => {
      // Planned restarts preserve the key and browser route. Only bootstrap
      // again after a failed handshake, never on a missing or unsafe socket.
      try { await connect(this.key); }
      catch (err) {
        if (err !== rejected || !this.active || !this.canPairLocally) throw err;
        const key = await localPair(this.path);
        if (!this.active) return;
        if (!this.canPairLocally) throw err;
        await connect(key);
      }
    };
    const connect = (key: string) => new Promise<void>((resolve, reject) => {
      const id = identity(key);
      if (!hubPresent(this.path)) throw new Error("hub socket missing");
      let established = false, reachedHub = false;
      const socket = this.socket = tls.connect({
        ...transport, path: this.path,
        // Certificate verification is inapplicable to a PSK-only cipher.
        // Both peers have to prove knowledge of the pairing key to finish TLS.
        rejectUnauthorized: false,
        pskCallback: () => ({ identity: id, psk: Buffer.from(key) }),
      });
      socket.once("connect", () => { reachedHub = true; });
      const deadline = setTimeout(() => socket.destroy(), 5000);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
        clearTimeout(deadline);
        this.token = undefined;
        reject(reachedHub ? rejected : new Error("hub connection failed; check the hub socket"));
        // A failed retry is handled by schedule(); don't enqueue a second
        // retry while a fresh local credential is being obtained.
        if (established) this.schedule(reconnect);
      });
      socket.once("secureConnect", () => {
        if (socket.destroyed || socket.getCipher().name !== cipher || socket.alpnProtocol !== "h2") return socket.destroy();
        clearTimeout(deadline);
        this.key = key;
        established = true;
        this.retryDelay = 1000;
        this.token = channelToken(socket);
        this.active = true;
        server.emit("connection", socket);
        resolve();
      });
    });
    try { await connect(this.key); }
    catch (err) {
      // Only a previously established link may survive a failed first dial
      // (e.g. the hub has not processed the old socket's close yet).
      if (!this.active) throw err;
      this.schedule(reconnect);
    }
  }

  protected watchDirectory(dir: string, fallback: () => void, changed: WatchListener<string>): FSWatcher {
    const watcher = watch(dir, { persistent: false }, changed);
    watcher.on("error", fallback);
    watcher.on("close", fallback);
    return watcher;
  }

  // One wait at a time. Watch the directory, not the socket inode which is
  // replaced on restart. A watch is only a hint: connect revalidates the path.
  private schedule(connect: () => Promise<void>): void {
    if (!this.active || this.cancelRetry) return;
    let watcher: FSWatcher | undefined, parent: FSWatcher | undefined;
    let timer: NodeJS.Timeout;
    const unwatch = () => {
      const old = watcher;
      watcher = undefined;
      old?.close();
      parent?.close();
      parent = undefined;
    };
    const cancel = this.cancelRetry = () => {
      clearTimeout(timer);
      unwatch();
      this.cancelRetry = undefined;
    };
    const attempt = () => {
      cancel(); // No overlapping attempts, including during local re-pairing.
      if (this.active) connect().catch(() => this.schedule(connect));
    };
    const wait = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(attempt, ms).unref();
    };
    const backoff = (cap: number) => {
      const delay = Math.min(cap, this.retryDelay);
      wait(Math.round(delay * (0.75 + Math.random() * 0.25)));
      this.retryDelay = Math.min(300_000, delay * 2);
    };
    const fallback = () => {
      if (!watcher) return;
      unwatch();
      backoff(60_000);
    };
    const wake = () => {
      if (!watcher) return;
      unwatch(); // Coalesce unlink/create/chmod and stagger returning agents.
      this.retryDelay = 1000;
      wait(150 + Math.floor(Math.random() * 350));
    };
    try {
      const present = hubPresent(this.path); // Reject unsafe directories before registering.
      const dir = dirname(this.path);
      // A watch follows an inode, not a pathname. Catch replacement of the
      // directory itself even on platforms where the child watch stays open.
      parent = this.watchDirectory(dirname(dir), fallback, (event, file) => {
        if (event === "rename" && (!file || file === basename(dir))) wake();
      });
      watcher = this.watchDirectory(dir, fallback, (event, file) => {
        if (!watcher) return;
        if (event === "rename" && file === basename(dir)) return wake();
        if (!file || file === basename(this.path) || file === "join.sock") wake();
      });
      // Wake if the socket appeared while subscribing. A watch can miss a
      // fast replacement, so use the same backoff even if it's still absent.
      if (hubPresent(this.path) && !present) return wake();
      backoff(300_000);
    } catch {
      unwatch();
      backoff(60_000);
    }
  }

  stop(): void {
    this.active = false;
    this.cancelRetry?.();
    this.socket?.destroy();
  }
}

const routes = new Set([
  "GET state", "GET history", "GET stream", "HEAD stream", "GET models", "GET stats", "GET changes",
  "POST model", "POST session", "POST message", "POST abort", "POST stop",
]);

type Peer = { id: string; channel: h2.ClientHttp2Session; token: string; infoKey: Buffer };

/** Bounded summary, not /api/state. Never trust an agent to supply its own
 * routing ID, a URL, markup, or additional fields for the dashboard. */
function summary({ id, channel, token }: Peer, continuity = false) {
  return new Promise<Record<string, unknown> | null>(resolve => {
    const req = channel.request({ ":path": "/api/summary", authorization: `Bearer ${token}` });
    const timer = setTimeout(() => req.close(), 1500);
    let text = "";
    req.setEncoding("utf8");
    req.on("data", chunk => {
      if (text.length + chunk.length > 8192) req.destroy();
      else text += chunk;
    });
    req.on("error", () => resolve(null));
    req.on("close", () => { clearTimeout(timer); resolve(null); });
    req.on("end", () => {
      try {
        const data = JSON.parse(text);
        if (continuity) {
          resolve(typeof data.link === "string" && /^[a-f0-9-]{36}$/.test(data.link) ? { link: data.link } : null);
          return;
        }
        const label = (v: unknown) => typeof v === "string" ? v.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").slice(0, 512) : "";
        resolve({
          id, name: label(data.name), cwd: label(data.cwd), busy: data.busy === true,
          activity: Number.isSafeInteger(data.activity) && data.activity > 0 && data.activity <= Date.now() ? data.activity : 0,
          waiting: data.waiting === true,
          outcome: data.outcome === "error" || data.outcome === "done" || data.outcome === "aborted" ? data.outcome : undefined,
        });
      } catch { resolve(null); }
    });
    req.end();
  }).catch(() => null);
}

function fail(res: http.ServerResponse, status: number): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) res.destroy();
  else res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: http.STATUS_CODES[status] }));
}

export class HubServer {
  readonly dashboard = true;
  readonly key: string; // Browser only. Never inherit a standalone token.
  readonly urls: string[];
  private readonly pairs = new Map<string, Buffer>();
  private readonly peers = new Map<string, Peer>();
  private readonly sockets = new Set<net.Socket>();
  private readonly listeners: net.Server[] = [];
  private readonly localPairing: boolean;
  private readonly automatic = new Map<string, NodeJS.Timeout | undefined>();
  private readonly idleLocal = new Set<string>();
  private readonly binds: string[];
  private readonly port: number;
  private listing?: Promise<unknown>;
  private restarting = false;
  private readonly resuming = new Map<string, HubHandoff["routes"][number]>();
  private resumeTimer?: NodeJS.Timeout;
  onRestart?: () => Promise<void>;
  isRunning = false;

  readonly path: string;
  private readonly admin?: string;

  constructor(path: string, opts: HubOptions = {}, pairs: string[] = [], admin?: string) {
    this.path = path;
    this.localPairing = (opts.pairing ?? DEFAULT_PAIRING) === "local";
    this.key = resolveHubToken(opts.token) ?? newKey();
    if (admin !== undefined) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(admin) || admin === this.key) {
        throw new Error("PI_REMOTE_HUB_ADMIN must be a distinct 32-byte base64url secret");
      }
      this.admin = admin;
    }
    this.port = opts.port ?? DEFAULT_PORT;
    const bind = resolveBind(opts.bind, "hub");
    this.binds = bind ? [bind] : [...DEFAULT_BINDS];
    this.urls = this.binds.map(b => `http://${urlHost(b)}:${this.port}/`);
    for (const key of pairs) this.pair(key);
  }

  /** Only these fields may be disclosed to a connected agent. */
  get info() { return { urls: this.urls, agents: this.peers.size, background: !!this.admin }; }

  pair(key = newKey()): string {
    if (key === this.key) throw new Error("hub.token must differ from agent pairing keys");
    if (key === this.admin) throw new Error("management and pairing keys must differ");
    const id = identity(key);
    if (!this.pairs.has(id) && this.pairs.size >= 64) {
      // Only reclaim disconnected local agents, oldest first. Never evict
      // active links, manual reservations or keys waiting for their first dial.
      const idle = this.idleLocal.values().next().value;
      if (!idle) throw new Error(capacityError);
      this.forgetLocal(idle);
    }
    this.pairs.set(id, Buffer.from(key));
    return key;
  }

  manualPairs(): { id: string; agent?: string }[] {
    return [...this.pairs.keys()].filter(id => !this.automatic.has(id))
      .map(id => ({ id: id.slice(0, 16), agent: this.peers.get(id)?.id }));
  }

  revoke(ref: string): boolean {
    const matches = [...this.pairs.keys()].filter(id => id.slice(0, 16) === ref && !this.automatic.has(id));
    if (matches.length !== 1) return false;
    const id = matches[0];
    this.pairs.delete(id);
    this.resuming.delete(id);
    const peer = this.peers.get(id);
    this.peers.delete(id);
    peer?.channel.destroy();
    return true;
  }

  // Both the worker's first agent and join.sock get the same lifecycle.
  issueAgentPair(): string {
    const key = this.pair();
    if (this.localPairing) this.trackLocal(identity(key));
    return key;
  }

  private forgetLocal(id: string): void {
    clearTimeout(this.automatic.get(id));
    this.idleLocal.delete(id);
    this.automatic.delete(id);
    this.pairs.delete(id);
  }

  trackLocal(id: string, idle = false): void {
    if (!this.localPairing || !this.pairs.has(id)) return;
    if (idle) this.idleLocal.add(id);
    clearTimeout(this.automatic.get(id));
    this.automatic.set(id, setTimeout(() => this.forgetLocal(id), 60_000).unref());
  }

  restoreRoutes(routes: HubHandoff["routes"]): void {
    clearTimeout(this.resumeTimer);
    this.resuming.clear();
    for (const route of routes) this.resuming.set(route.identity, route);
    this.resumeTimer = setTimeout(() => this.resuming.clear(), 60_000).unref();
  }

  async handoff(): Promise<HubHandoff> {
    const routes = [...this.resuming.values()];
    await Promise.all([...this.peers].map(async ([identity, peer]) => {
      const data = await summary(peer, true);
      if (typeof data?.link === "string" && this.peers.get(identity) === peer) {
        routes.push({ identity, id: peer.id, link: data.link });
      }
    }));
    return {
      pairs: [...this.pairs.values()].map(key => key.toString()), routes,
      automatic: [...this.automatic.keys()], idleLocal: [...this.idleLocal],
    };
  }

  private async listen(server: net.Server, address?: string, path = this.path): Promise<void> {
    server.maxConnections = 100;
    server.on("connection", socket => {
      socket.on("error", () => socket.destroy());
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const ready = () => {
        server.off("error", reject);
        this.listeners.push(server);
        resolve();
      };
      if (address) server.listen(this.port, address, ready);
      else server.listen(path, ready);
    });
  }

  private async listenHttp(): Promise<void> {
    for (const address of this.binds) {
      const listener = http.createServer((req, res) => {
        res.on("error", () => res.destroy());
        if (!this.isRunning) return res.destroy();
        this.serve(req, res).catch(() => fail(res, 502));
      });
      await this.listen(listener, address);
    }
  }

  private pauseHttp(): void {
    for (const listener of this.listeners.filter(s => s instanceof http.Server)) {
      this.listeners.splice(this.listeners.indexOf(listener), 1);
      listener.close();
    }
  }

  async start(previous?: HubServer): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    if (hubPresent(this.path) && !previous) throw new Error(`hub socket already exists: ${this.path} (check for a running hub)`);
    const endpoint = joinPath(this.path);
    if (this.localPairing && hubPresent(endpoint) && !previous?.localPairing) throw new Error(`local pairing socket already exists: ${endpoint}`);
    const ids = new WeakMap<tls.TLSSocket, string | { agent: string; peer: Peer }>();
    const local = tls.createServer({
      ...transport, handshakeTimeout: 5000,
      ALPNProtocols: this.admin ? ["h2", INFO_PROTOCOL, CONTROL_PROTOCOL] : ["h2", INFO_PROTOCOL],
      pskCallback: (socket, id) => {
        if (id.startsWith("info:")) {
          const agent = id.slice(5), peer = this.peers.get(agent);
          if (!peer) return null;
          ids.set(socket, { agent, peer });
          return peer.infoKey;
        }
        if (this.peers.has(id)) return null;
        ids.set(socket, id);
        // Agent identities are hex digests. The management identities
        // require a separate PSK and are never accepted as agent links.
        if (this.admin && managementId.test(id)) {
          return Buffer.from(this.admin);
        }
        return this.pairs.get(id) ?? null;
      },
    }, socket => {
      const id = ids.get(socket);
      if (!this.isRunning || !id || socket.getCipher().name !== cipher) return socket.destroy();
      socket.disableRenegotiation();
      if (typeof id !== "string") {
        // Reject a disconnect, revocation or replacement during the handshake.
        if (socket.alpnProtocol !== INFO_PROTOCOL || this.peers.get(id.agent) !== id.peer) return socket.destroy();
        socket.on("error", () => socket.destroy());
        socket.end(JSON.stringify(this.info), () => socket.destroy());
        return;
      }
      if (id.startsWith("admin:")) {
        if (!this.admin || socket.alpnProtocol !== CONTROL_PROTOCOL) return socket.destroy();
        // Only act after the authenticated handshake. No management API on TCP.
        socket.on("error", () => socket.destroy());
        socket.setTimeout(20_000, () => socket.destroy());
        if (this.restarting) return socket.end(JSON.stringify({ error: "hub restart in progress" }));
        if (id === "admin:restart") {
          if (!this.onRestart) return socket.end(JSON.stringify({ error: "hub not ready to restart" }));
          this.restarting = true;
          this.onRestart().then(
            () => socket.end(JSON.stringify({ restarted: true })),
            (err: Error) => {
              this.restarting = false;
              socket.end(JSON.stringify({ error: err.message }));
            },
          );
        } else if (id === "admin:stop") {
          socket.end(JSON.stringify({ stopped: true }), () => void this.stop());
        } else if (id === "admin:pairs") {
          socket.end(JSON.stringify({ pairs: this.manualPairs() }));
        } else if (id.startsWith("admin:revoke:")) {
          const ref = id.slice("admin:revoke:".length);
          socket.end(JSON.stringify(this.revoke(ref) ? { revoked: ref } : { error: "unknown manual pairing ID" }));
        } else if (id === "admin:pair") {
          try { socket.end(JSON.stringify({ pair: this.pair() })); }
          catch { socket.end(JSON.stringify({ error: capacityError })); }
        } else {
          socket.end(JSON.stringify({ urls: this.urls, agents: this.peers.size, key: this.key }));
        }
        return;
      }
      if (socket.alpnProtocol !== "h2" || this.peers.has(id) || !this.pairs.has(id)) return socket.destroy();
      if (this.automatic.has(id)) {
        clearTimeout(this.automatic.get(id));
        this.automatic.set(id, undefined);
        this.idleLocal.delete(id);
      }
      // No DNS or dial: use only this established, authenticated connection.
      const channel = h2.connect("https://localhost", {
        createConnection: () => socket, settings: { enablePush: false },
      });
      const peer: Peer = { id: randomUUID(), channel, token: channelToken(socket), infoKey: infoKey(socket) };
      this.peers.set(id, peer);
      channel.on("error", () => channel.destroy());
      channel.once("close", () => {
        if (this.peers.get(id) !== peer) return;
        this.peers.delete(id);
        if (this.automatic.has(id)) this.trackLocal(id, true);
      });
      const route = this.resuming.get(id);
      if (route) {
        // Only restore an old URL for the same authenticated, still-running link.
        void summary(peer, true).then(data => {
          if (this.peers.get(id) !== peer || this.resuming.get(id) !== route) return;
          if (data?.link === route.link) peer.id = route.id;
          this.resuming.delete(id);
        });
      }
    });
    // A dedicated restart retains the old Unix links and active HTTP streams
    // until all replacement TCP binds have succeeded.
    const overlap = previous?.port === this.port;
    if (overlap) previous.pauseHttp();
    try {
      await this.listenHttp();
      await previous?.stop();
      if (this.localPairing) {
        const registration = net.createServer(socket => {
          if (!this.isRunning || this.restarting) return socket.destroy();
          socket.setTimeout(3000, () => socket.destroy());
          try {
            socket.end(this.issueAgentPair(), () => socket.destroy());
          } catch { socket.destroy(); }
        });
        await this.listen(registration, undefined, endpoint);
        chmodSync(endpoint, 0o600);
      }
      await this.listen(local);
      chmodSync(this.path, 0o600);
      this.isRunning = true;
    } catch (err) {
      await this.stop();
      if (previous && !previous.isRunning) await previous.start();
      else if (previous && overlap) await previous.listenHttp();
      throw err;
    }
  }

  async stop(handoff = false): Promise<void> {
    this.isRunning = false;
    for (const peer of this.peers.values()) peer.channel.destroy();
    for (const socket of this.sockets) {
      // During replacement, keep the Unix control connection alive to reply.
      // Agent channels are destroyed above and pending handshakes time out.
      if (!handoff || socket.localPort !== undefined) socket.destroy();
    }
    await Promise.all(this.listeners.splice(0).map(s => new Promise<void>(resolve => {
      // close() releases the Unix listener immediately. The restart request
      // itself must remain connected until the replacement confirms startup.
      if (handoff && s instanceof tls.Server) { s.close(); resolve(); }
      else s.close(() => resolve());
    })));
  }

  private authorized(header?: string): boolean {
    if (!header) return false;
    const actual = Buffer.from(header);
    const expected = Buffer.from(header.startsWith("Basic ")
      ? `Basic ${Buffer.from(`pi:${this.key}`).toString("base64")}` : `Bearer ${this.key}`);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    setSecurityHeaders(res);
    // Check BEFORE dispatch, including HTML, HEAD, unknown paths and loopback.
    if (!this.authorized(req.headers.authorization)) {
      res.setHeader("www-authenticate", 'Basic realm="pi-remote hub"');
      return fail(res, 401);
    }
    // Basic credentials are ambient in browsers. Require non-simple writes
    // and never grant CORS, even to other services on the same machine.
    const site = req.headers["sec-fetch-site"];
    if ((site && site !== "none" && site !== "same-origin") ||
        (req.method === "POST" && req.headers["content-type"] !== "application/json")) return fail(res, 403);
    const [path, query] = (req.url ?? "").split("?", 2);
    if (path === "/api/sessions" && req.method === "GET") {
      this.listing ??= Promise.all([...this.peers].filter(([id]) => !this.resuming.has(id)).map(([, p]) => summary(p))).then(rows => rows.filter(Boolean))
        .finally(() => { this.listing = undefined; });
      const sessions = await this.listing;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ sessions }));
      return;
    }
    const match = /^\/s\/([a-f0-9-]{36})\/(?:api\/([a-z]+))?$/.exec(path);
    if (match && [...this.resuming.values()].some(route => route.id === match[1])) return fail(res, 503);
    const peer = match && [...this.peers.values()].find(p => p.id === match[1]);
    const op = match?.[2];
    if ((path === "/" || (peer && !op)) && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : loadHtml().replace("<body>", "<body data-hub>"));
      return;
    }
    if (!op || !peer || !routes.has(`${req.method} ${op}`)) return fail(res, 404);

    // Construct an operation from scratch. No raw URLs, Authorization, Host,
    // cookies, redirects, response headers or arbitrary methods cross the link.
    const param = op === "history" ? "cursor" : op === "stream" ? "name" : null;
    const value = param && new URLSearchParams(query).get(param);
    const target = `/api/${op}` + (value ? `?${param}=${encodeURIComponent(value)}` : "");
    const view = req.headers["x-pi-remote-view"];
    let body: string | undefined;
    if (req.method === "POST") {
      try { body = await readBody(req); } catch { return fail(res, 400); }
    }
    if (res.destroyed) return;
    const stream = peer.channel.request({
      ":method": req.method, ":path": target, authorization: `Bearer ${peer.token}`,
      ...(typeof view === "string" ? { "x-pi-remote-view": view } : {}),
    });
    res.once("close", () => stream.close());
    stream.on("error", () => fail(res, 502));
    stream.once("close", () => { if (!res.writableEnded) fail(res, 502); });
    stream.once("response", headers => {
      const status = headers[":status"] ?? 502;
      if (status < 200 || (status >= 300 && status < 400)) return stream.destroy();
      const sse = status === 200 && op === "stream" && req.method === "GET";
      res.writeHead(status, sse ? SSE_HEADERS : { "content-type": "application/json" });
      stream.pipe(res);
    });
    stream.end(body);
  }
}

/**
 * pi-remote — live web view and control for the current pi session.
 * /web starts the server; /web status prints the URLs with their token.
 * Global config: <agent-dir>/extensions/pi-remote.json (port, bind, token, hub.{bind,port,token}).
 * Trusted project config: <cwd>/.pi/pi-remote.json (port only).
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { HubLink, HubServer, hubPresent, resolveHubBind, resolveHubToken } from "./hub.ts";
// Pi supplies this helper to extensions, including copy-installs without node_modules.
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_BINDS, DEFAULT_PORT, RemoteServer, detectTailscaleIps, loadConfig, normalizePort, readConfigFile,
  sanitizeMessage, urlHost, type Bridge, type ServerInfo, type ServerOptions,
} from "./server.ts";

const globalConfigPath = () => join(getAgentDir(), "extensions", "pi-remote.json");

function configPaths(ctx: ExtensionContext) {
  return {
    global: globalConfigPath(),
    project: ctx.isProjectTrusted() ? join(ctx.cwd, CONFIG_DIR_NAME, "pi-remote.json") : undefined,
  };
}

function hubPath(): string {
  const home = join(homedir(), CONFIG_DIR_NAME);
  // An isolated --agent-dir must not accidentally find the user's live hub.
  const root = getAgentDir() === join(home, "agent") ? home : getAgentDir();
  return join(root, "remote", "hub.sock");
}

type Service = RemoteServer | HubServer;

// /reload clears pi's module cache. Share only a detached listener between
// shutdown and the matching replacement, never a pi API or session context.
const handoffKey = Symbol.for(`pi-remote:handoff:${__filename}`);
interface Handoff {
  server: Service;
  reason: string;
  timer: NodeJS.Timeout;
}
const host = globalThis as typeof globalThis & { [handoffKey]?: Handoff };

function handOff(server: Service, reason: string): void {
  if (!("dashboard" in server)) server.detach();
  // The extension may have been removed, or the replacement may fail to load.
  const timer = setTimeout(() => {
    if (host[handoffKey]?.server === server) delete host[handoffKey];
    void server.stop();
  }, 30_000);
  timer.unref();
  host[handoffKey] = { server, reason, timer };
}

function takeServer(reason: string): Service | undefined {
  const pending = host[handoffKey];
  if (!pending || pending.reason !== reason) return;
  delete host[handoffKey];
  clearTimeout(pending.timer);
  return pending.server.isRunning ? pending.server : undefined;
}

function note(ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info"): void {
  try {
    ctx.ui.notify(msg, level);
  } catch {
    /* non-TUI context */
  }
}

function announce(ctx: ExtensionContext, server: Service): void {
  if ("dashboard" in server) return note(ctx, `pi-remote hub — ${server.urls.join(" ")} (login: /web status · add an agent: /web pair)`);
  if (server.hub) return note(ctx, `pi-remote: ${server.hub.connected ? "connected" : "reconnecting"} to hub — ${server.hub.path}`);
  note(ctx, `pi-remote started — :${server.info.port} (URL: /web status)`);
}

function displayUrls(info: ServerInfo) {
  const urls: { base: string; label?: string }[] = info.binds.map((b, i) => ({
    base: i === 0 ? info.url : `http://${urlHost(b)}:${info.port}`,
  }));
  if (info.binds.every((b) => b === "0.0.0.0" || b === "::")) {
    const ts = detectTailscaleIps();
    if (ts.v4) urls.unshift({ base: `http://${urlHost(ts.v4)}:${info.port}`, label: "tailscale" });
    if (ts.v6) urls.unshift({ base: `http://${urlHost(ts.v6)}:${info.port}`, label: "tailscale v6" });
  }
  return urls;
}

export default function (pi: ExtensionAPI) {
  let server: Service | undefined;
  pi.registerFlag("web-hub-server", {
    description: "pi-remote: run an authenticated dashboard on loopback by default (agents use Unix sockets)",
    type: "boolean", default: false,
  });
  pi.registerFlag("web", {
    description: "pi-remote: start the web view on session start",
    type: "boolean",
    default: false,
  });
  // Leave these unset so bare --web respects config before server defaults.
  pi.registerFlag("web-port", { description: "pi-remote: port (default 4173)", type: "string" });
  pi.registerFlag("web-bind", {
    description: "pi-remote: bind address (IPv4, IPv6 or tailscale; default: loopback)",
    type: "string",
  });

  function overrides(): ServerOptions {
    if (pi.getFlag("web") !== true && pi.getFlag("web-hub-server") !== true) return {};
    const port = normalizePort(pi.getFlag("web-port"));
    const bind = pi.getFlag("web-bind");
    return { port, bind: typeof bind === "string" && bind ? bind : undefined };
  }

  // The hub never reads a project file or inherits standalone exposure or credentials.
  function hubSettings() {
    const path = globalConfigPath();
    const file = readConfigFile(path);
    const error = file.error ?? file.hubError;
    if (error) throw new Error(`${path}: ${error}`);
    const cfg = file.value.hub;
    const flags = overrides();
    // A hub-only launcher can supply the key without putting it in a shared home.
    const envToken = process.env.PI_REMOTE_HUB_TOKEN;
    const token = resolveHubToken(envToken ?? cfg?.token);
    if (token !== undefined && token === file.value.token) {
      throw new Error("hub.token must differ from the standalone token");
    }
    return {
      token,
      tokenSource: envToken !== undefined ? "environment" : token ? "global" : "default",
      bind: resolveHubBind(flags.bind ?? cfg?.bind),
      port: flags.port ?? cfg?.port ?? DEFAULT_PORT,
      bindSource: flags.bind ? "flag" : cfg?.bind ? "global" : "default",
      portSource: flags.port ? "flag" : cfg?.port ? "global" : "default",
      global: `${path} — ${file.missing ? "missing" : "read"}`,
    };
  }

  // Only a command gets ctx.newSession/fork. Request a fresh command context
  // even after --web or a handoff. No action or entry ID is parsed from text.
  let sessionCommand: ((ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  function switchSession(entryId?: string) {
    if (!pi.getCommands().some((c) => c.source === "extension" && c.name === "web")) {
      throw new Error("/web command unavailable");
    }
    return new Promise<{ cancelled: boolean }>((resolve, reject) => {
      sessionCommand = async (ctx) => {
        sessionCommand = undefined;
        try {
          resolve(await (entryId ? ctx.fork(entryId) : ctx.newSession()));
        } catch (err) {
          reject(err);
        }
      };
      try {
        // Pi 1.10 dispatches registered commands before the first await. Fail
        // closed if deferred: never act later against a different branch.
        pi.sendUserMessage("/web --session", { expandPromptTemplates: true });
      } finally {
        if (sessionCommand) {
          sessionCommand = undefined;
          reject(new Error("session command not dispatched"));
        }
      }
    });
  }
  const bridge = (ctx: ExtensionContext): Bridge => ({ pi, ctx, getSupportedThinkingLevels, switchSession });

  async function start(ctx: ExtensionContext, standalone = false, bind?: string): Promise<void> {
    const path = hubPath();
    if (pi.getFlag("web-hub-server") === true || (server && "dashboard" in server)) {
      if (standalone || pi.getFlag("web") === true) throw new Error("run the hub in a dedicated pi instance without --web");
      const pairs = process.env.PI_REMOTE_HUB_PAIRS?.split(/[,\s]+/).filter(Boolean);
      const { bind, port, token } = hubSettings();
      const next = new HubServer(path, { bind, port, token }, pairs);
      await server?.stop();
      await next.start();
      server = next;
      return announce(ctx, next);
    }
    let next: RemoteServer;
    if (!standalone && (hubPresent(path) || process.env.PI_REMOTE_HUB_PAIR)) {
      let key = process.env.PI_REMOTE_HUB_PAIR;
      if (!key && ctx.hasUI) {
        try {
          key = (await ctx.ui.input("Share this session with the hub? Enter an agent key from /web pair in the hub (not the browser key)"))?.trim();
        } catch { /* no interactive UI */ }
      }
      if (!key) throw new Error("hub detected; pair in the terminal or use /web standalone");
      next = new RemoteServer(bridge(ctx), {}, new HubLink(path, key));
    } else {
      const cfg = loadConfig(configPaths(ctx));
      const flags = overrides();
      next = new RemoteServer(bridge(ctx), {
        port: flags.port ?? cfg.port,
        bind: bind ?? flags.bind ?? cfg.bind,
        token: cfg.token,
      });
    }
    await server?.stop();
    await next.start();
    server = next;
    attach(bridge(ctx), next);
    announce(ctx, next);
  }

  function showStatus(ctx: ExtensionContext): void {
    if (!server?.isRunning) return note(ctx, "pi-remote: not running", "warning");
    if ("dashboard" in server) return note(ctx, `pi-remote hub: ${server.urls.join(" ")}\nUsername: pi\nNetwork key: ${server.key}`);
    if (server.hub) {
      server.forward({ type: "web_status", text: "Connected via pi-remote hub", urls: [] });
      return announce(ctx, server);
    }
    const info = server.info;
    const text = `pi-remote: running — ${info.binds.join(" + ")} :${info.port}`;
    const urls = displayUrls(info);
    // Only the terminal gets the secret. Tabs already have their own token.
    server.forward({ type: "web_status", text, urls });
    const suffix = `/?t=${encodeURIComponent(info.token)}`;
    const links = urls.map(({ base, label }) => base + suffix + (label ? ` (${label})` : ""));
    note(ctx, [text, ...links].join("\n"));
  }

  function showConfig(ctx: ExtensionContext): void {
    if ((server && "dashboard" in server) || pi.getFlag("web-hub-server") === true) {
      const cfg = hubSettings();
      const active = server?.isRunning && "dashboard" in server ? server.urls.join(" ") : "not running";
      return note(ctx, [
        `pi-remote hub: ${active}`,
        `  hub.bind: ${cfg.bind ?? DEFAULT_BINDS.join(" + ")}  [${cfg.bindSource}]`,
        `  hub.port: ${cfg.port}  [${cfg.portSource}]`,
        `  global:   ${cfg.global}`,
        `  socket:   ${hubPath()}`,
        `  hub.token: ${cfg.token ? "fixed" : "random per start"}  [${cfg.tokenSource}] (required; value not shown)`,
      ].join("\n"));
    }
    const lines = ["pi-remote config:"];
    if (server?.isRunning) {
      if (server.hub) return announce(ctx, server);
      lines.push(`  server:  running — ${server.info.binds.join(" + ")} :${server.info.port}`);
    }
    const paths = configPaths(ctx);
    const g = readConfigFile(paths.global);
    const p = paths.project ? readConfigFile(paths.project) : undefined;
    const flags = overrides();
    const port = flags.port ?? p?.value.port ?? g.value.port ?? DEFAULT_PORT;
    const portSource = flags.port ? "flag" : p?.value.port ? "project" : g.value.port ? "global" : "default";
    const bind = flags.bind ?? g.value.bind ?? DEFAULT_BINDS.join(" + ");
    const bindSource = flags.bind ? "flag" : g.value.bind ? "global" : "default";
    const status = (file: typeof g) => file.missing ? "missing" : file.error ? `parse error: ${file.error}` : "read";
    lines.push(
      `  port:    ${port}  [${portSource}]`,
      `  bind:    ${bind}  [${bindSource}]`,
      `  token:   ${g.value.token ? "fixed [global]" : "random per start [default]"} (value not shown)`,
      "  files:",
      `    global:   ${paths.global} — ${status(g)}`,
      p ? `    project:  ${paths.project} — ${status(p)} (standalone port only; bind, token and hub ignored)`
        : "    project:  <cwd>/.pi/pi-remote.json — skipped (project not trusted)",
    );
    note(ctx, lines.join("\n"));
  }

  const usage = "/web [start|standalone|stop|restart|status|url|config|bind <addr>|pair]";
  async function command(args: string, ctx: ExtensionContext): Promise<void> {
    const [cmd, ...rest] = args.trim().split(/\s+/);
    switch (cmd.toLowerCase()) {
      case "":
      case "start":
        if (server?.isRunning) return showStatus(ctx);
        return start(ctx);
      case "standalone":
        return start(ctx, true);
      case "pair":
        if (!server?.isRunning || !("dashboard" in server)) return note(ctx, "Run /web pair in the hub terminal.", "warning");
        return note(ctx, `Agent pairing key (one agent only): ${server.pair()}`);
      case "stop":
        if (!server?.isRunning) return note(ctx, "pi-remote: not running", "warning");
        await server.stop();
        server = undefined;
        return note(ctx, "pi-remote: stopped");
      case "restart":
        return start(ctx);
      case "status":
      case "url":
        return showStatus(ctx);
      case "config":
        return showConfig(ctx);
      case "bind":
        if (rest.length !== 1) return note(ctx, "usage: /web bind <IPv4 | IPv6 | tailscale>", "warning");
        return start(ctx, true, rest[0]);
      default:
        note(ctx, `usage: ${usage}`, "warning");
    }
  }

  // Serialize starts, restarts and stops, including commands from other tabs.
  // Returning the promise also keeps failed binds inside the error handler.
  let pending = Promise.resolve();
  function run(args: string, ctx: ExtensionContext): Promise<void> {
    pending = pending.then(() => command(args, ctx)).catch((err: unknown) => {
      note(ctx, `pi-remote: ${err instanceof Error ? err.message : String(err)}`, "error");
    });
    return pending;
  }
  pi.registerCommand("web", {
    description: `pi-remote: ${usage}`,
    handler(args, ctx) {
      // A switch itself awaits session_shutdown, which waits for `pending`.
      // Never enqueue it behind the start/stop commands or it deadlocks.
      if (args === "--session" && sessionCommand) return sessionCommand(ctx);
      return run(args, ctx);
    },
  });

  pi.on("session_start", (event, ctx) => {
    server = takeServer(event.reason);
    if (server) {
      if (!("dashboard" in server)) {
        attach(bridge(ctx), server);
        server.refresh(event.reason);
      }
      announce(ctx, server);
    } else if (event.reason === "startup" && (pi.getFlag("web") === true || pi.getFlag("web-hub-server") === true)) {
      // --web is a launch option. A stopped server stays off across switches.
      return run("start", ctx);
    }
  });

  pi.on("session_shutdown", async (event) => {
    await pending;
    if (!server?.isRunning) return;
    if (event.reason === "quit") await server.stop();
    else handOff(server, event.reason);
    server = undefined;
  });
}

/** Only subscribe while serving. Pi 1.10 returns a disposer from each pi.on(). */
function attach(bridge: Bridge, server: RemoteServer): void {
  const { pi } = bridge;
  let source: string | undefined;
  // The session only commits at message_end. Include the current partial in
  // snapshots, but forward just deltas so streaming stays linear on the wire.
  let inflight: unknown = null;
  const send = (event: Record<string, unknown>) => server.forward(event);
  // A listener handed across /reload may predate preview support until restarted.
  const unsubscribe = [
    pi.on("session_tree", () => {
      source = undefined;
      inflight = null;
      server.refresh("tree");
    }),
    pi.on("input", (e) => {
      source = e.source;
      send({ type: "input", source, streamingBehavior: e.streamingBehavior ?? null, preview: e.text.slice(0, 120) });
    }),
    pi.on("agent_start", () => {
      inflight = null;
      send({ type: "agent", phase: "start" });
    }),
    pi.on("agent_end", () => {
      inflight = null;
      server.clearPreviews?.();
      send({ type: "agent", phase: "end" });
    }),
    pi.on("agent_settled", (_e, current) => send({ type: "agent", phase: "settled", busy: !current.isIdle() })),
    pi.on("turn_start", (e) => send({ type: "turn", phase: "start", index: e.turnIndex })),
    pi.on("turn_end", (e) => send({ type: "turn", phase: "end", index: e.turnIndex })),
    pi.on("message_start", ({ message }) => {
      if (message.role === "assistant") inflight = message;
      const origin = message.role === "user" ? source : undefined;
      if (message.role === "user") source = undefined;
      const forkId = message.role === "user" ? server.liveUserId?.(message) : undefined;
      send({ type: "message_start", message: sanitizeMessage(message), source: origin, forkId });
    }),
    pi.on("message_update", ({ message, assistantMessageEvent: ev }) => {
      if (message.role !== "assistant") return;
      const missedStart = !inflight;
      inflight = message;
      if (missedStart) {
        // /web was started mid-response. The partial includes this delta.
        send({ type: "message_start", message: sanitizeMessage(message) });
      } else if (ev.type === "text_delta" || ev.type === "thinking_delta") {
        send({ type: "message_delta", event: { type: ev.type, delta: ev.delta } });
      }
    }),
    pi.on("message_end", ({ message }) => {
      if (message.role === "assistant") inflight = null;
      if (message.role === "toolResult") server.clearPreviews?.(message.toolCallId);
      send({ type: "message_end", message: sanitizeMessage(message) });
    }),
    pi.on("tool_execution_start", (e) => send({
      type: "tool_start", toolCallId: e.toolCallId, toolName: e.toolName, args: e.args,
    })),
    pi.on("tool_execution_update", (e) => {
      // Nested tools report privately to their caller, not to the transcript.
      if (!e.parentToolCallId) server.preview?.(e.toolCallId, e.partialResult);
    }),
    pi.on("tool_execution_end", (e) => {
      server.clearPreviews?.(e.toolCallId);
      send({ type: "tool_end", toolCallId: e.toolCallId, isError: e.isError });
    }),
    pi.on("model_select", (e, current) => send({
      type: "model", model: `${e.model.provider}/${e.model.id}`, thinkingLevel: current.thinkingLevel ?? null,
    })),
    pi.on("thinking_level_select", (e) => send({ type: "thinking", level: e.level })),
    pi.on("session_info_changed", (e) => send({ type: "session_name", name: e.name ?? null })),
    pi.on("session_compact", (e) => send({ type: "compact", reason: e.reason })),
  ];
  server.rebind({ ...bridge, inflight: () => inflight, dispose: () => unsubscribe.forEach((off) => off()) });
}

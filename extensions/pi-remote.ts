/**
 * pi-remote — live web view and control for the current pi session.
 * /web starts the server; /web status prints the URLs with their token.
 * Global config: <agent-dir>/extensions/pi-remote.json (port, bind, token).
 * Trusted project config: <cwd>/.pi/pi-remote.json (port only).
 */
import { join } from "node:path";
// Pi supplies this helper to extensions, including copy-installs without node_modules.
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_PORT, RemoteServer, detectTailscaleIps, loadConfig, normalizePort, readConfigFile,
  sanitizeMessage, urlHost, type Bridge, type ServerInfo, type ServerOptions,
} from "./server.ts";

function configPaths(ctx: ExtensionContext) {
  return {
    global: join(getAgentDir(), "extensions", "pi-remote.json"),
    project: ctx.isProjectTrusted() ? join(ctx.cwd, CONFIG_DIR_NAME, "pi-remote.json") : undefined,
  };
}

// /reload clears pi's module cache. Share only a detached listener between
// shutdown and the matching replacement, never a pi API or session context.
const handoffKey = Symbol.for(`pi-remote:handoff:${__filename}`);
interface Handoff {
  server: RemoteServer;
  reason: string;
  timer: NodeJS.Timeout;
}
const host = globalThis as typeof globalThis & { [handoffKey]?: Handoff };

function handOff(server: RemoteServer, reason: string): void {
  server.detach();
  // The extension may have been removed, or the replacement may fail to load.
  const timer = setTimeout(() => {
    if (host[handoffKey]?.server === server) delete host[handoffKey];
    void server.stop();
  }, 30_000);
  timer.unref();
  host[handoffKey] = { server, reason, timer };
}

function takeServer(reason: string): RemoteServer | undefined {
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

function announce(ctx: ExtensionContext, info: ServerInfo): void {
  note(ctx, `pi-remote started — :${info.port} (URL: /web status)`);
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
  let server: RemoteServer | undefined;
  pi.registerFlag("web", {
    description: "pi-remote: start the web view on session start",
    type: "boolean",
    default: false,
  });
  // Leave these unset so bare --web respects config before server defaults.
  pi.registerFlag("web-port", { description: "pi-remote: port (default 4173)", type: "string" });
  pi.registerFlag("web-bind", {
    description: "pi-remote: bind address (IPv4, IPv6 or tailscale; default: loopback v4+v6)",
    type: "string",
  });

  function overrides(): ServerOptions {
    if (pi.getFlag("web") !== true) return {};
    const port = normalizePort(pi.getFlag("web-port"));
    const bind = pi.getFlag("web-bind");
    return { port, bind: typeof bind === "string" && bind ? bind : undefined };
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

  async function start(ctx: ExtensionContext, bind?: string): Promise<void> {
    const cfg = loadConfig(configPaths(ctx));
    const flags = overrides();
    // Validate options before stopping a working listener.
    const next = new RemoteServer(bridge(ctx), {
      port: flags.port ?? cfg.port,
      bind: bind ?? flags.bind ?? cfg.bind,
      token: cfg.token,
    });
    await server?.stop();
    const info = await next.start();
    server = next;
    attach(bridge(ctx), next);
    announce(ctx, info);
  }

  function showStatus(ctx: ExtensionContext): void {
    if (!server?.isRunning) return note(ctx, "pi-remote: not running", "warning");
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
    const paths = configPaths(ctx);
    const g = readConfigFile(paths.global);
    const p = paths.project ? readConfigFile(paths.project) : undefined;
    const flags = overrides();
    const port = flags.port ?? p?.value.port ?? g.value.port ?? DEFAULT_PORT;
    const portSource = flags.port ? "flag" : p?.value.port ? "project" : g.value.port ? "global" : "default";
    const bind = flags.bind ?? g.value.bind ?? "127.0.0.1 + ::1";
    const bindSource = flags.bind ? "flag" : g.value.bind ? "global" : "default";
    const status = (file: typeof g) => file.missing ? "missing" : file.error ? `parse error: ${file.error}` : "read";
    const lines = ["pi-remote config:"];
    if (server?.isRunning) lines.push(`  server:  running — ${server.info.binds.join(" + ")} :${server.info.port}`);
    lines.push(
      `  port:    ${port}  [${portSource}]`,
      `  bind:    ${bind}  [${bindSource}]`,
      `  token:   ${g.value.token ? "fixed [global]" : "random per start [default]"} (value not shown)`,
      "  files:",
      `    global:   ${paths.global} — ${status(g)}`,
      p ? `    project:  ${paths.project} — ${status(p)} (port only; bind and token ignored)`
        : "    project:  <cwd>/.pi/pi-remote.json — skipped (project not trusted)",
    );
    note(ctx, lines.join("\n"));
  }

  const usage = "/web [start|stop|restart|status|url|config|bind <addr>]";
  async function command(args: string, ctx: ExtensionContext): Promise<void> {
    const [cmd, ...rest] = args.trim().split(/\s+/);
    switch (cmd.toLowerCase()) {
      case "":
      case "start":
        if (server?.isRunning) return showStatus(ctx);
        return start(ctx);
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
        return start(ctx, rest[0]);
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
      attach(bridge(ctx), server);
      server.refresh(event.reason);
      announce(ctx, server.info);
    } else if (event.reason === "startup" && pi.getFlag("web") === true) {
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

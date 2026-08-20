/**
 * pi-remote — live web view + full control for your current pi session.
 *
 * Runs as an in-process extension. The web server is OFF by default and only
 * exists while you have started it, so overhead is zero when unused.
 *
 * Terminal usage (in any pi TUI session):
 *   /web                   start the web view (or show status if running)
 *   /web stop              stop the web view
 *   /web restart           restart (fresh token unless a fixed config token is set)
 *   /web url               print the URL with token again
 *   /web bind <addr>       (re)start bound to <addr> (ip v4/v6 | 0.0.0.0 | :: | tailscale = v4+v6)
 *
 * CLI flags:
 *   pi --web                          auto-start on session start
 *   pi --web --web-port 4174          custom port
 *   pi --web --web-bind tailscale     bind to the Tailscale IP(s) (v4+v6 auto-detected)
 *
 * Config files (pi convention; project overrides global per key):
 *   global:   ~/.pi/agent/extensions/pi-remote.json
 *   project:  <cwd>/.pi/pi-remote.json   (only read when the project is trusted)
 *   e.g. { "port": 4173, "bind": "tailscale", "token": "fixed-token-min-8-chars" }
 * Prefer global for tokens — a project config may be committed to a repo.
 */
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RemoteServer, detectTailscaleIps, loadConfig, readConfigFile, sanitizeMessage, urlHost, type RemoteConfig, type ServerInfo, type ServerOptions } from "./server.ts";

/**
 * Config file paths, pi-convention (same pattern as the bundled sandbox
 * extension). The project file is only read for trusted projects.
 */
function configPaths(ctx: ExtensionContext): { global: string; project?: string } {
  const paths: { global: string; project?: string } = {
    global: join(getAgentDir(), "extensions", "pi-remote.json"),
  };
  let trusted = false;
  try {
    trusted = ctx.isProjectTrusted();
  } catch {
    /* unavailable — treat as untrusted */
  }
  if (trusted) paths.project = join(ctx.cwd, CONFIG_DIR_NAME, "pi-remote.json");
  return paths;
}

// Module-level state: survives extension rebinds during session replacement
// (/new, /resume, /fork, /reload) so the server keeps running across switches.
let server: RemoteServer | null = null;
let generation = 0;

export default function (pi: ExtensionAPI) {
  const myGeneration = ++generation;
  const isCurrent = () => myGeneration === generation;

  pi.registerFlag("web", {
    description: "pi-remote: start the web view on session start",
    type: "boolean",
    default: false,
  });
  pi.registerFlag("web-port", {
    description: "pi-remote: port for --web (default 4173)",
    type: "string",
    default: "4173",
  });
  pi.registerFlag("web-bind", {
    description: "pi-remote: bind address for --web (ip v4/v6 | 0.0.0.0 | :: | tailscale)",
    type: "string",
    default: "127.0.0.1",
  });

  const resolveOpts = (ctx: ExtensionContext, bindArg?: string, portArg?: string): ServerOptions => {
    const cfg: RemoteConfig = loadConfig(configPaths(ctx));
    const port = portArg !== undefined && portArg !== "" ? Number(portArg) : cfg.port;
    return {
      port: port && Number.isFinite(port) && port > 0 ? Math.floor(port) : undefined,
      bind: bindArg || cfg.bind || undefined,
      token: cfg.token,
    };
  };

  const displayUrls = (info: ServerInfo): string[] => {
    // One URL per bound address (dual-stack tailscale / loopback).
    const urls = info.binds.map(
      (b, i) => `${i === 0 ? info.url : `http://${urlHost(b)}:${info.port}`}/?t=${info.token}`,
    );
    if (info.binds.every((b) => b === "0.0.0.0" || b === "::")) {
      const ts = detectTailscaleIps();
      if (ts.v4) urls.unshift(`http://${urlHost(ts.v4)}:${info.port}/?t=${info.token} (tailscale)`);
      if (ts.v6) urls.unshift(`http://${urlHost(ts.v6)}:${info.port}/?t=${info.token} (tailscale v6)`);
    }
    return urls;
  };

  /** notify that is safe in non-TUI modes (print/json) where ctx.ui may be absent. */
  const note = (ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info"): void => {
    try {
      ctx.ui.notify(msg, level);
    } catch {
      /* non-TUI context */
    }
  };

  const announce = (ctx: ExtensionContext, info: ServerInfo): void => {
    const urls = displayUrls(info);
    try {
      ctx.ui.setStatus("pi-remote", urls[urls.length - 1]);
    } catch {
      /* non-TUI context */
    }
    note(ctx, `pi-remote started — ${urls.length > 1 ? urls.join("  /  ") : urls[0]}`);
  };

  /** In-flight start (per instance) — a concurrent /web reuses it instead of binding a second server. */
  let starting: Promise<ServerInfo> | null = null;
  const startServer = async (ctx: ExtensionContext, opts: ServerOptions): Promise<ServerInfo> => {
    if (starting) return starting;
    const p = (async () => {
      const s = new RemoteServer({ pi, ctx }, opts);
      const info = await s.start();
      server = s;
      return info;
    })();
    starting = p;
    try {
      return await p;
    } finally {
      starting = null;
    }
  };

  const stopServer = async (ctx?: ExtensionContext): Promise<void> => {
    if (!server) return;
    const s = server;
    server = null;
    await s.stop();
    try {
      ctx?.ui.setStatus("pi-remote", "");
    } catch {
      /* ignore */
    }
  };

  // ----------------------------------------------------------------- command

  /**
   * Read-only config display (the pi-extension convention, cf. /sandbox):
   * effective values + per-key provenance. Config files are edited by hand —
   * deliberately no command writes to them.
   */
  const showConfig = (ctx: ExtensionContext): void => {
    const paths = configPaths(ctx);
    const g = readConfigFile(paths.global);
    const p = paths.project ? readConfigFile(paths.project) : undefined;
    const opts = resolveOpts(ctx);
    const src = (key: keyof RemoteConfig): string => {
      if (p && p.value[key] !== undefined) return "project";
      if (g.value[key] !== undefined) return "global";
      return "default";
    };
    const port = server?.isRunning ? server.info.port : (opts.port ?? 4173);
    const bind = server?.isRunning ? server.info.binds.join(" + ") : (opts.bind ?? "127.0.0.1");
    const lines: string[] = ["pi-remote config:"];
    if (server?.isRunning) lines.push(`  server:  running — ${server.info.url}`);
    lines.push(
      `  port:    ${port}  [${src("port")}]`,
      `  bind:    ${bind}  [${src("bind")}]`,
      `  token:   ${src("token") === "default" ? "random per start" : "fixed"}  [${src("token")}]  (value not shown)`,
      "  files:",
      `    global:   ${paths.global}${g.missing ? " — missing" : g.error ? ` — parse error: ${g.error}` : " — read"}`,
    );
    if (p) {
      lines.push(`    project:  ${paths.project} — ${p.missing ? "missing" : p.error ? `parse error: ${p.error}` : "read"}`);
    } else {
      lines.push("    project:  <cwd>/.pi/pi-remote.json — skipped (project not trusted)");
    }
    if (pi.getFlag("web") === true) {
      const pf = pi.getFlag("web-port");
      const bf = pi.getFlag("web-bind");
      lines.push(`  flags:     --web auto-start (port: ${typeof pf === "string" ? pf : "4173"}, bind: ${typeof bf === "string" ? bf : "127.0.0.1"})`);
    }
    note(ctx, lines.join("\n"));
  };

  pi.registerCommand("web", {
    description: "pi-remote: /web [start|stop|restart|url|config|bind <addr>]",
    handler: async (args, ctx) => {
      const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const [cmd = ""] = parts;
      const arg = parts.slice(1).join(" ");
      try {
        switch (cmd.toLowerCase()) {
          case "":
          case "start": {
            if (server?.isRunning) {
              note(ctx, "pi-remote: already running — URL in the status bar");
              return;
            }
            announce(ctx, await startServer(ctx, resolveOpts(ctx)));
            return;
          }
          case "stop": {
            if (!server?.isRunning) {
              note(ctx, "pi-remote: not running", "warning");
              return;
            }
            await stopServer(ctx);
            note(ctx, "pi-remote: stopped");
            return;
          }
          case "restart": {
            if (server?.isRunning) await stopServer(ctx);
            announce(ctx, await startServer(ctx, resolveOpts(ctx)));
            return;
          }
          case "url": {
            if (server?.isRunning) note(ctx, displayUrls(server.info).join("  /  "));
            else note(ctx, "pi-remote: not running", "warning");
            return;
          }
          case "config": {
            showConfig(ctx);
            return;
          }
          case "bind": {
            if (!arg) {
              note(ctx, "usage: /web bind <ip v4/v6 | 0.0.0.0 | :: | tailscale>", "warning");
              return;
            }
            if (server?.isRunning) await stopServer(ctx);
            announce(ctx, await startServer(ctx, resolveOpts(ctx, arg)));
            return;
          }
          default:
            note(ctx, "usage: /web [start|stop|restart|url|config|bind <addr>]", "warning");
        }
      } catch (err: any) {
        note(ctx, `pi-remote: ${err?.message ?? err}`, "error");
      }
    },
  });

  // ------------------------------------------------------------- lifecycle

  pi.on("session_start", async (event, ctx) => {
    if (!isCurrent()) return;
    if (server?.isRunning) {
      // Session replacement: keep serving, rebind to the new session.
      server.rebind({ pi, ctx });
      server.forward({ type: "session_changed", reason: event.reason, snapshot: server.snapshot() });
      announce(ctx, server.info);
      return;
    }
    if (pi.getFlag("web") === true) {
      const portFlag = pi.getFlag("web-port");
      const bindFlag = pi.getFlag("web-bind");
      try {
        const info = await startServer(
          ctx,
          resolveOpts(
            ctx,
            typeof bindFlag === "string" && bindFlag ? bindFlag : undefined,
            typeof portFlag === "string" && portFlag ? portFlag : undefined,
          ),
        );
        announce(ctx, info);
      } catch (err: any) {
        note(ctx, `pi-remote: failed to start: ${err?.message ?? err}`, "error");
      }
    }
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (!isCurrent()) return;
    // Stop on quit; on session replacement the new session_start rebinds instead.
    if (event.reason === "quit" && server?.isRunning) {
      await stopServer(ctx);
    }
  });

  // ------------------------------------------------------------ event bridge

  let pendingInputSource: string | undefined;

  const normalizers: Record<string, (e: any, ctx: ExtensionContext) => Record<string, unknown> | null> = {
    agent_start: () => ({ type: "agent", phase: "start" }),
    agent_end: () => ({ type: "agent", phase: "end" }),
    agent_settled: (_e, ctx) => {
      let busy = false;
      try {
        busy = !ctx.isIdle();
      } catch {
        /* ignore */
      }
      return { type: "agent", phase: "settled", busy };
    },
    turn_start: (e) => ({ type: "turn", phase: "start", index: e.turnIndex }),
    turn_end: (e) => ({ type: "turn", phase: "end", index: e.turnIndex }),
    // Strip the growing `partial` snapshot — clients only need the delta.
    // (On reconnect the client re-snapshots, so no data is lost.)
    message_update: (e) => {
      const ev = e.assistantMessageEvent;
      if (!ev || typeof ev.delta !== "string") return null;
      return { type: "message_delta", event: { type: ev.type, delta: ev.delta } };
    },
    message_end: (e) => ({ type: "message_end", message: sanitizeMessage(e.message) }),
    tool_execution_start: (e) => ({
      type: "tool_start",
      toolCallId: e.toolCallId,
      toolName: e.toolName,
      args: e.args,
    }),
    tool_execution_update: (e) => ({
      type: "tool_update",
      toolCallId: e.toolCallId,
      partialResult: e.partialResult,
    }),
    tool_execution_end: (e) => ({
      type: "tool_end",
      toolCallId: e.toolCallId,
      isError: e.isError,
    }),
    model_select: (e, ctx) => ({
      type: "model",
      model: e.model ? `${e.model.provider}/${e.model.id}` : null,
      thinkingLevel: ctx.thinkingLevel ?? null,
    }),
    thinking_level_select: (e) => ({ type: "thinking", level: e.level }),
    session_info_changed: (e) => ({ type: "session_name", name: e.name ?? null }),
    session_compact: (e) => ({ type: "compact", reason: e.reason }),
  };

  const onForward = (eventName: string, event: any, ctx: ExtensionContext): void => {
    if (!isCurrent() || !server?.isRunning) return;
    try {
      let wire: Record<string, unknown> | null = null;
      if (eventName === "input") {
        pendingInputSource = event.source;
        wire = {
          type: "input",
          source: event.source,
          streamingBehavior: event.streamingBehavior ?? null,
          preview: String(event.text ?? "").slice(0, 120),
        };
      } else if (eventName === "message_start") {
        wire = { type: "message_start", message: sanitizeMessage(event.message) };
        if (event.message?.role === "user") {
          wire.source = pendingInputSource ?? undefined;
          pendingInputSource = undefined;
        }
      } else {
        const n = normalizers[eventName];
        wire = n ? n(event, ctx) : null;
      }
      if (wire) server?.forward(wire);
    } catch {
      /* never break pi because of a web forward */
    }
  };

  for (const name of [...Object.keys(normalizers), "message_start", "input"]) {
    (pi.on as (event: string, handler: (e: any, ctx: ExtensionContext) => void) => void)(
      name,
      (e: any, ctx: ExtensionContext) => onForward(name, e, ctx),
    );
  }
}

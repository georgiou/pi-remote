/**
 * pi-remote — live web view and control for the current pi session.
 * /web starts the server; /web status prints the URLs with their token.
 * Global config: <agent-dir>/extensions/pi-remote.json (port, bind, token, hub.{bind,port,token,autoStart,pairing}).
 * Trusted project config: <cwd>/.pi/pi-remote.json (port only).
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { HubLink, HubServer, hubPresent, localPair, offersLocalPairing, pairId, type HubAction } from "./hub.ts";
import { launchHub, manageHub, ManagementAuthError, readHubInfo } from "./background.ts";
import { sanitizeMessage, toolArguments } from "./transcript.ts";
import { markdown, palette } from "./presentation.ts";
// Pi supplies this helper to extensions, including copy-installs without node_modules.
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_AUTO_START, DEFAULT_BINDS, DEFAULT_PAIRING, DEFAULT_PORT, hubSettings, normalizePort,
  readConfigFile, readHubConfig, standaloneSettings, type AutoStart, type ConfigFileRead, type HubOptions,
} from "./config.ts";
import { RemoteServer, safe, urlHost, type Bridge } from "./server.ts";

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

// /reload clears pi's module cache. Hand off only the detached listener and
// optional management capability, never a pi API or session context.
const handoffKey = Symbol.for(`pi-remote:handoff:${__filename}`);
interface Handoff {
  server?: Service;
  admin?: string;
  reason: string;
  timer: NodeJS.Timeout;
}
const host = globalThis as typeof globalThis & { [handoffKey]?: Handoff };

function handOff(server: Service | undefined, admin: string | undefined, reason: string): void {
  if (server && !("dashboard" in server)) server.detach();
  // The extension may have been removed, or the replacement may fail to load.
  const timer = setTimeout(() => {
    if (host[handoffKey]?.timer === timer) delete host[handoffKey];
    void server?.stop();
  }, 30_000);
  timer.unref();
  host[handoffKey] = { server, admin, reason, timer };
}

function takeHandoff(reason: string): Handoff | undefined {
  const pending = host[handoffKey];
  if (!pending || pending.reason !== reason) return;
  delete host[handoffKey];
  clearTimeout(pending.timer);
  return pending;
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

export default function (pi: ExtensionAPI) {
  let server: Service | undefined;
  // Never persist management credentials in the shared agent directory.
  let admin: string | undefined;
  pi.registerFlag("web-hub-server", {
    description: "pi-remote: run an authenticated loopback dashboard (agents use Unix sockets)",
    type: "boolean", default: false,
  });
  pi.registerFlag("web", {
    description: "pi-remote: connect to a hub or choose hub/standalone on session start",
    type: "boolean",
    default: false,
  });
  // Leave these unset so bare --web respects config before server defaults.
  pi.registerFlag("web-port", { description: `pi-remote: port (default ${DEFAULT_PORT})`, type: "string" });
  pi.registerFlag("web-bind", {
    description: "pi-remote: IPv4 or IPv6 bind address (default: both loopbacks; hub: 127.0.0.1 or ::1 only)",
    type: "string",
  });

  function overrides() {
    if (pi.getFlag("web") !== true && pi.getFlag("web-hub-server") !== true) return {};
    const port = normalizePort(pi.getFlag("web-port"));
    const bind = pi.getFlag("web-bind");
    return { port, bind: typeof bind === "string" && bind ? bind : undefined };
  }

  const hubConfig = () => readHubConfig(globalConfigPath());
  const resolveHub = (file = hubConfig()) => hubSettings(file.value, overrides(), process.env.PI_REMOTE_HUB_TOKEN);

  function standaloneConfig(ctx: ExtensionContext, bind?: string) {
    const paths = configPaths(ctx);
    const global = readConfigFile(paths.global);
    const project = paths.project ? readConfigFile(paths.project) : undefined;
    return { paths, global, project, ...standaloneSettings(global.value, project?.value, overrides(), bind) };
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
  const bridge = (ctx: ExtensionContext): Bridge => ({
    pi, ctx, getSupportedThinkingLevels, switchSession, markdown, theme: () => palette(ctx),
  });

  type Mode = "standalone" | "hub";
  async function chooseMode(ctx: ExtensionContext, policy: AutoStart = DEFAULT_AUTO_START): Promise<Mode | undefined> {
    if (policy === "always") return "hub";
    if (policy === "never") return "standalone";
    if (!ctx.hasUI) throw new Error("no UI to choose sharing mode; set hub.autoStart or use /web standalone");
    const choices = ["Start a background hub and connect", "Start standalone", "Cancel"];
    try {
      const answer = await ctx.ui.select("No pi-remote hub is running.", choices);
      if (answer === choices[0]) return "hub";
      if (answer === choices[1]) return "standalone";
    } catch { /* a dismissed or unavailable dialog never starts a listener */ }
    return undefined;
  }

  // Resolve before stopping anything. Only a genuinely absent hub may lead
  // to a new listener; a failed pairing must never enter the startup policy.
  type Target = { mode: "standalone" } | { mode: "agent"; link: HubLink } | { mode: "hub"; options: HubOptions };
  async function target(ctx: ExtensionContext, path: string, forced?: Mode): Promise<Target | undefined> {
    if (forced === "standalone") return { mode: forced };
    let key = process.env.PI_REMOTE_HUB_PAIR;
    if (hubPresent(path)) {
      if (forced === "hub") throw new Error("hub socket already exists; use /web to pair");
      // Older and manual hubs don't advertise local pairing. With no policy
      // configured, ask for a key there. Never fall back after a failed dial.
      const pairing = key === undefined ? hubConfig().value.hub?.pairing : undefined;
      if (key === undefined && (pairing === "local" || (pairing === undefined && offersLocalPairing(path)))) {
        // A live local agent already owns a slot. Reuse it for /web restart
        // rather than requesting a 65th key before closing the old link.
        const current = server && !("dashboard" in server) ? server.hub : undefined;
        if (current?.connected && current.path === path && current.canPairLocally) {
          return { mode: "agent", link: HubLink.resume(current) };
        }
        return { mode: "agent", link: new HubLink(path, await localPair(path), globalConfigPath()) };
      }
      if (!key && ctx.hasUI) {
        try {
          key = (await ctx.ui.input("Enter an agent key from /web hub pair (or /web pair in the hub terminal), not the browser key"))?.trim();
        } catch { /* no interactive UI */ }
      }
      if (!key) throw new Error("hub detected; pair in the terminal or use /web standalone");
      return { mode: "agent", link: new HubLink(path, key) };
    }
    if (key !== undefined) throw new Error("hub socket missing for configured agent pairing");
    const file = hubConfig();
    const mode = forced ?? await chooseMode(ctx, file.value.hub?.autoStart);
    if (!mode) return;
    if (mode === "standalone") return { mode };
    if ((!ctx.hasUI || ctx.mode === "rpc") && !process.env.PI_REMOTE_HUB_ADMIN) {
      throw new Error("set PI_REMOTE_HUB_ADMIN to manage a background hub without a terminal");
    }
    if (file.value.token && process.env.PI_REMOTE_HUB_ADMIN === file.value.token) {
      throw new Error("management and standalone keys must differ");
    }
    return { mode, options: resolveHub(file).options };
  }

  async function start(ctx: ExtensionContext, forced?: Mode, bind?: string): Promise<void> {
    const path = hubPath();
    const pairs = process.env.PI_REMOTE_HUB_PAIRS?.split(/[,\s]+/).filter(Boolean) ?? [];
    if (pi.getFlag("web-hub-server") === true || (server && "dashboard" in server)) {
      if (forced || pi.getFlag("web") === true) throw new Error("run the hub in a dedicated pi instance without --web");
      const next = new HubServer(path, resolveHub().options, pairs);
      const previous = server?.isRunning && "dashboard" in server ? server : undefined;
      await next.start(previous);
      server = next;
      return announce(ctx, next);
    }

    const selected = await target(ctx, path, forced);
    if (!selected) return note(ctx, "pi-remote: cancelled");
    const previous = server?.isRunning && !("dashboard" in server) ? server : undefined;
    let next: RemoteServer, paused = false;
    try {
      if (selected.mode === "hub") {
        const config = selected.options.pairing === "local" ? globalConfigPath() : undefined;
        paused = previous?.pauseForReplacement?.(selected.options.port ?? DEFAULT_PORT, false) ?? false;
        const launched = await launchHub(path, selected.options, pairs,
          key => new RemoteServer(bridge(ctx), {}, new HubLink(path, key, config)));
        admin = launched.admin;
        next = launched.agent;
      } else if (selected.mode === "agent") {
        // A pairing permits only one connection. Reuse a working identical
        // link; validate any different pairing before retiring the old one.
        if (previous?.hub?.connected && selected.link.matches(previous.hub)) return announce(ctx, previous);
        next = new RemoteServer(bridge(ctx), {}, selected.link);
        await next.start();
      } else {
        next = new RemoteServer(bridge(ctx), standaloneConfig(ctx, bind).options);
        paused = previous?.pauseForReplacement?.(next.info.port, true) ?? false;
        await next.start();
      }
    } catch (err) {
      if (paused && previous) {
        try { await previous.restoreListeners(); }
        catch { await previous.stop(); throw new Error("replacement failed and the original port could not be restored"); }
      }
      throw err;
    }
    await previous?.stop();
    server = next;
    attach(bridge(ctx), next);
    if (selected.mode === "hub") {
      return note(ctx, "pi-remote: connected to background hub. /web hub status for login and management key (save before quitting); /web hub pair to add agents.");
    }
    announce(ctx, next);
  }

  const hubActions = ["start", "restart", "status", "login", "pair", "pairs", "revoke", "stop"] as const;
  const hubSyntax = `hub [${hubActions.map(a => a === "revoke" ? "revoke <id>" : a).join("|")}]`;
  const hubUsage = `usage: /web ${hubSyntax}`;
  const webUsage = `/web [start|standalone|stop|restart|status|url|config|bind <addr>|pair|${hubSyntax}]`;
  const pairText = (key: string) => `Pairing ID ${pairId(key)}\nAgent pairing key (one agent only): ${key}`;
  const listPairs = (pairs: ReturnType<HubServer["manualPairs"]>) => pairs.length
    ? ["Manual pairing ID · dashboard agent", ...pairs.map(p => `${p.id} · ${p.agent ?? "offline"}`)].join("\n")
    : "No manual pairings.";

  const hubSummary = ({ urls, agents, background }: HubServer["info"]) =>
    `pi-remote ${background ? "background" : "dedicated"} hub: ${urls.join(" ")} (${agents} connected)`;

  async function agentStatus(ctx: ExtensionContext, path: string, link: HubLink | undefined, rejected: boolean) {
    // Never open a pairing or guess the running hub's addresses from a config file.
    const info = link?.connected ? await readHubInfo(link).catch(() => undefined) : undefined;
    const connection = link ? (link.connected ? "connected as an agent" : "reconnecting") : "not connected (/web to join)";
    const hint = info && !info.background ? "Manage this hub in its dedicated terminal."
      : `${rejected ? "Management access not verified. " : ""}/web hub login for background hub management.`;
    note(ctx, [info ? hubSummary(info) : `pi-remote: hub socket found — ${path}`, `This session: ${connection}. ${hint}`].join("\n"));
  }

  async function hubCommand(ctx: ExtensionContext, requested = "status", ref?: string): Promise<void> {
    const action = hubActions.find(name => name === requested);
    if (!action) throw new Error(hubUsage);
    if (action === "revoke" ? !/^[a-f0-9]{16}$/.test(ref ?? "") : ref !== undefined) throw new Error(hubUsage);
    if (server?.isRunning && "dashboard" in server) {
      // A dedicated listener retained across /reload may predate the info query.
      if (action === "status" && server.info) return note(ctx, `${hubSummary(server.info)}\nUse /web status for the browser login.`);
      if (action === "pairs") return note(ctx, listPairs(server.manualPairs()));
      if (action === "revoke") return note(ctx, server.revoke(ref!) ? `Revoked pairing ${ref}` : "Unknown manual pairing ID");
      return note(ctx, "Dedicated hub: use /web status, /web pair or /web stop.");
    }
    if (action === "start") return start(ctx, "hub");
    const operation: HubAction = action === "login" ? "status" : action === "revoke" ? `revoke:${ref}` : action;
    const terminal = ctx.hasUI && ctx.mode !== "rpc";
    if (!terminal && action !== "status") throw new Error("manage the hub in a pi terminal");
    const path = hubPath();
    if (!hubPresent(path)) return note(ctx, "pi-remote: no hub running");
    let key = terminal ? admin ?? process.env.PI_REMOTE_HUB_ADMIN : undefined;
    let reply: Awaited<ReturnType<typeof manageHub>> | undefined;
    if (key) {
      try { reply = await manageHub(path, key, operation); }
      catch (err) {
        if (!(err instanceof ManagementAuthError)) throw err;
        // Keep the old capability until a replacement has been authenticated.
      }
    }
    if (!reply && action === "status") {
      const link = server?.isRunning && !("dashboard" in server) ? server.hub : undefined;
      return agentStatus(ctx, path, link?.path === path ? link : undefined, !!key);
    }
    if (!reply) {
      const retry = !!key;
      key = undefined;
      try { key = (await ctx.ui.input((retry ? "Stored key rejected. " : "") + "Background hub management key (not the browser or pairing key)"))?.trim(); }
      catch { /* cancelled */ }
      if (!key) return note(ctx, "pi-remote: cancelled");
      reply = await manageHub(path, key, operation);
      if (retry && action !== "login") admin = key;
    }
    if (action === "login" || action === "status") {
      if (!reply.urls || !reply.key || !key || reply.agents === undefined) throw new Error("invalid management response");
      if (action === "login") {
        admin = key;
        return note(ctx, "pi-remote: management access enabled for this pi process. Use /web hub status for credentials.");
      }
      const summary = hubSummary({ urls: reply.urls, agents: reply.agents, background: true });
      return note(ctx, `${summary}\nUsername: pi\nNetwork key: ${reply.key}\nManagement key (save privately): ${key}`);
    }
    if (reply.pairs) return note(ctx, listPairs(reply.pairs));
    if (reply.revoked) return note(ctx, `Revoked pairing ${reply.revoked}`);
    if (reply.restarted) return note(ctx, "pi-remote: background hub restarted; agents will reconnect automatically");
    if (reply.stopped) {
      admin = undefined;
      if (server && !("dashboard" in server) && server.hub && !server.hub.canPairLocally) {
        await server.stop();
        server = undefined;
      }
      return note(ctx, "pi-remote: background hub stopped");
    }
    if (reply.pair) return note(ctx, pairText(reply.pair));
    throw new Error("invalid management response");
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
    const urls = info.binds.map((b, i) => ({ base: i === 0 ? info.url : `http://${urlHost(b)}:${info.port}` }));
    // Only the terminal gets the secret. Tabs already have their own token.
    server.forward({ type: "web_status", text, urls });
    const suffix = `/?t=${encodeURIComponent(info.token)}`;
    const links = urls.map(({ base }) => base + suffix);
    note(ctx, [text, ...links].join("\n"));
  }

  function policyLines(file: ConfigFileRead) {
    const error = file.error ?? file.hubError;
    if (error) return [error];
    const { autoStart, pairing } = file.value.hub ?? {};
    return [
      `  hub.autoStart: ${autoStart ?? DEFAULT_AUTO_START}  [${autoStart ? "global" : "default"}]`,
      `  hub.pairing: ${pairing ?? DEFAULT_PAIRING}  [${pairing ? "global" : "default"}]`,
    ];
  }

  function showConfig(ctx: ExtensionContext): void {
    const status = (file: ConfigFileRead) => file.missing ? "missing" : file.error ? `parse error: ${file.error}` : "read";
    if ((server && "dashboard" in server) || pi.getFlag("web-hub-server") === true) {
      const file = hubConfig();
      const { options, bindSource, portSource, tokenSource } = resolveHub(file);
      const active = server?.isRunning && "dashboard" in server ? server.urls.join(" ") : "not running";
      return note(ctx, [
        `pi-remote hub: ${active}`,
        `  hub.bind: ${options.bind ?? DEFAULT_BINDS.join(" + ")}  [${bindSource}]`,
        `  hub.port: ${options.port}  [${portSource}]`,
        ...policyLines(file),
        `  global:   ${globalConfigPath()} — ${status(file)}`,
        `  socket:   ${hubPath()}`,
        `  hub.token: ${options.token ? "fixed" : "random per start"}  [${tokenSource}] (required; value not shown)`,
      ].join("\n"));
    }
    if (server?.isRunning && server.hub) {
      return note(ctx, ["pi-remote config:", ...policyLines(readConfigFile(globalConfigPath())),
        `  agent: ${server.hub.connected ? "connected" : "reconnecting"} to ${server.hub.path}`].join("\n"));
    }
    const { paths, global, project, options, portSource, bindSource } = standaloneConfig(ctx);
    const lines = ["pi-remote config:", ...policyLines(global)];
    if (server?.isRunning) lines.push(`  server:  running — ${server.info.binds.join(" + ")} :${server.info.port}`);
    lines.push(
      `  port:    ${options.port}  [${portSource}]`,
      `  bind:    ${options.bind ?? DEFAULT_BINDS.join(" + ")}  [${bindSource}]`,
      `  token:   ${options.token ? "fixed [global]" : "random per start [default]"} (value not shown)`,
      "  files:",
      `    global:   ${paths.global} — ${status(global)}`,
      project ? `    project:  ${paths.project} — ${status(project)} (standalone port only; bind, token and hub ignored)`
        : "    project:  <cwd>/.pi/pi-remote.json — skipped (project not trusted)",
    );
    note(ctx, lines.join("\n"));
  }

  async function command(args: string, ctx: ExtensionContext): Promise<void> {
    const [cmd, ...rest] = args.trim().split(/\s+/);
    switch (cmd.toLowerCase()) {
      case "":
      case "start":
        if (server?.isRunning) return showStatus(ctx);
        return start(ctx);
      case "standalone":
        return start(ctx, "standalone");
      case "hub":
        if (rest.length > 2) throw new Error(hubUsage);
        return hubCommand(ctx, rest[0], rest[1]);
      case "pair":
        if (!server?.isRunning || !("dashboard" in server)) return hubCommand(ctx, "pair");
        return note(ctx, pairText(server.pair()));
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
        if (rest.length !== 1) return note(ctx, "usage: /web bind <IPv4 | IPv6>", "warning");
        return start(ctx, "standalone", rest[0]);
      default:
        note(ctx, `usage: ${webUsage}`, "warning");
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
    description: `pi-remote: ${webUsage}`,
    handler(args, ctx) {
      // A switch itself awaits session_shutdown, which waits for `pending`.
      // Never enqueue it behind the start/stop commands or it deadlocks.
      if (args === "--session" && sessionCommand) return sessionCommand(ctx);
      return run(args, ctx);
    },
  });

  pi.on("session_start", async (event, ctx) => {
    const handoff = takeHandoff(event.reason);
    server = handoff?.server?.isRunning ? handoff.server : undefined;
    admin = handoff?.admin;
    if (server) {
      if (!("dashboard" in server)) {
        if (event.reason === "reload" && server.hub && server.hub.revision !== HubLink.revision) {
          const next = new RemoteServer(bridge(ctx), {}, HubLink.resume(server.hub));
          await server.stop();
          await next.start();
          server = next;
          note(ctx, "pi-remote: upgraded agent link. Select the session again on the dashboard.");
        }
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
    if (event.reason === "quit") await server?.stop();
    else if (server?.isRunning || admin) handOff(server, admin, event.reason);
    server = undefined;
    admin = undefined;
  });
}

/** Only subscribe while serving. Pi 1.10 returns a disposer from each pi.on(). */
function attach(bridge: Bridge, server: RemoteServer): void {
  const { pi } = bridge;
  let source: string | undefined;
  // A turn may end in a retry, a tool call or a queued continuation. Only
  // publish the last assistant's outcome when the whole run settles.
  let outcome: "done" | "error" | "aborted" = "done";
  // The session only commits at message_end. Include the current partial in
  // snapshots, but forward just deltas so streaming stays linear on the wire.
  let inflight: unknown = null;
  const send = (event: Record<string, unknown>) => server.forward(event);
  const usage = (ctx: ExtensionContext) => server.refreshUsage ? server.refreshUsage(ctx) : safe(() => ctx.getContextUsage()) ?? null;
  // A listener handed across /reload may predate preview support until restarted.
  const unsubscribe = [
    pi.on("session_tree", () => {
      source = undefined;
      inflight = null;
      outcome = "done";
      server.refresh("tree");
    }),
    pi.on("input", (e) => {
      source = e.source;
      send({ type: "input", source, streamingBehavior: e.streamingBehavior ?? null, preview: e.text.slice(0, 120) });
    }),
    // Pi coalesces nested prompts. Never forward titles, answers or kinds.
    pi.on("ui_prompt_start", () => send({ type: "waiting", waiting: true })),
    pi.on("ui_prompt_end", () => send({ type: "waiting", waiting: false })),
    pi.on("agent_start", () => {
      inflight = null;
      outcome = "done";
      send({ type: "agent", phase: "start" });
    }),
    pi.on("agent_end", () => {
      inflight = null;
      server.clearPreviews?.();
      send({ type: "agent", phase: "end" });
    }),
    pi.on("agent_settled", (e, current) => send({
      type: "agent", phase: "settled", busy: !current.isIdle(), outcome: e.aborted ? "aborted" : outcome, usage: usage(current),
    })),
    pi.on("turn_start", (e) => send({ type: "turn", phase: "start", index: e.turnIndex })),
    pi.on("turn_end", (e) => send({ type: "turn", phase: "end", index: e.turnIndex })),
    pi.on("message_start", ({ message }) => {
      // Custom messages, including idle sends without hooks, have one source:
      // committed display entries. Flush these before the next transcript row.
      server.syncCustom?.();
      if (message.role === "assistant") inflight = message;
      const origin = message.role === "user" ? source : undefined;
      if (message.role === "user") source = undefined;
      if (server.hasViewers === false) return;
      const visible = sanitizeMessage(message);
      if (!visible) return;
      const forkId = message.role === "user" ? server.liveUserId?.(message) : undefined;
      send({ type: "message_start", message: visible, source: origin, forkId });
    }),
    pi.on("message_update", ({ message, assistantMessageEvent: ev }) => {
      if (message.role !== "assistant") return;
      const missedStart = !inflight;
      inflight = message;
      if (server.hasViewers === false) return;
      if (missedStart) {
        // /web was started mid-response. The partial includes this delta.
        send({ type: "message_start", message: sanitizeMessage(message) });
      } else if (ev.type === "text_delta" || ev.type === "thinking_delta") {
        send({ type: "message_delta", event: { type: ev.type, delta: ev.delta } });
      }
    }),
    pi.on("message_end", ({ message }) => {
      if (message.role === "assistant") {
        inflight = null;
        outcome = message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" || message.errorMessage ? "error" : "done";
      }
      if (message.role === "toolResult") server.clearPreviews?.(message.toolCallId);
      // Invalidate usage even when unwatched, without projecting the payload.
      const visible = server.hasViewers !== false ? sanitizeMessage(message, bridge.markdown) : { role: message.role };
      if (visible) send({ type: "message_end", message: visible });
    }),
    pi.on("tool_execution_start", (e) => {
      if (e.parentToolCallId) return;
      server.subagentActivity?.(e.toolName);
      send({ type: "tool_start", toolCallId: e.toolCallId, toolName: e.toolName,
        args: server.hasViewers === false ? undefined : toolArguments(e.args) });
    }),
    pi.on("tool_execution_update", (e) => {
      // Nested tools report privately to their caller, not to the transcript.
      if (e.parentToolCallId) return;
      server.subagentActivity?.(e.toolName);
      server.preview?.(e.toolCallId, e.partialResult);
    }),
    pi.on("tool_execution_end", (e) => {
      if (e.parentToolCallId) return;
      server.subagentActivity?.(e.toolName);
      server.clearPreviews?.(e.toolCallId);
      send({ type: "tool_end", toolCallId: e.toolCallId, isError: e.isError });
    }),
    pi.on("model_select", (e, current) => send({
      type: "model", model: `${e.model.provider}/${e.model.id}`, thinkingLevel: current.thinkingLevel ?? null, usage: usage(current),
    })),
    pi.on("thinking_level_select", (e) => send({ type: "thinking", level: e.level })),
    pi.on("session_info_changed", (e) => send({ type: "session_name", name: e.name ?? null })),
    pi.on("session_compact", (e, current) => send({ type: "compact", reason: e.reason, usage: usage(current) })),
  ];
  server.rebind({ ...bridge, inflight: () => inflight, dispose: () => unsubscribe.forEach((off) => off()) });
}

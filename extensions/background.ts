/** Launch and administer an independent Node hub. No pi runtime in the child. */
import { fork } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { connect } from "node:tls";
import { CONTROL_PROTOCOL, INFO_PROTOCOL, HubLink, hubPresent, newKey, transport, type HubAction, type HubServer } from "./hub.ts";
import type { HubOptions } from "./config.ts";
import type { RemoteServer } from "./server.ts";

// Recheck on every launch: a package manager can replace node while pi is
// running. Resolve in the parent so the worker still gets a clean environment.
export function hubNode(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_REMOTE_NODE !== undefined) {
    if (!isAbsolute(env.PI_REMOTE_NODE)) throw new Error("PI_REMOTE_NODE must be an absolute path to Node 22.19+");
    return env.PI_REMOTE_NODE;
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue; // Never resolve relative to the open project.
    const candidate = join(dir, "node");
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* Missing or inaccessible PATH entry. */ }
  }
  return process.execPath;
}

export interface Launch {
  path: string;
  options: HubOptions;
  pairs: string[];
  admin: string;
  // Original trusted launcher lookup only. Never accept runtime paths from
  // a management request, or expose them in the worker environment.
  runtime?: { PATH?: string; PI_REMOTE_NODE?: string };
}

/** Keep IPC until the initiating agent has actually joined. If the parent
 * disappears or pairing fails before commit the worker shuts itself down. */
export async function launchHub(
  path: string, options: HubOptions, pairs: string[], makeAgent: (pair: string) => RemoteServer,
): Promise<{ admin: string; agent: RemoteServer }> {
  const admin = process.env.PI_REMOTE_HUB_ADMIN ?? newKey();
  let agent: RemoteServer | undefined;
  const execPath = hubNode();
  // npm packs omit the TS entry. Always prefer source in a Git checkout,
  // even if a previous local npm pack left a stale dist/ next to it.
  const source = new URL("./hub-worker.ts", import.meta.url);
  const worker = existsSync(source) ? source : new URL("../dist/hub-worker.js", import.meta.url);
  if (!existsSync(worker)) throw new Error("background hub worker missing; reinstall pi-remote");
  const child = fork(worker, {
    execPath,
    cwd: new URL(".", worker), detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    // Never inherit pi's arguments, loader hooks, credentials or project env.
    execArgv: [], env: {},
  });
  try {
    const pair = await new Promise<string>((resolve, reject) => {
      const failed = (reason: string) => {
        clearTimeout(timeout);
        reject(new Error(`background hub failed: ${execPath}: ${reason}; try PI_REMOTE_NODE="$(command -v node)" pi with Node 22.19+`));
      };
      const timeout = setTimeout(() => { child.kill(); failed("startup timed out"); }, 10_000);
      child.on("error", (err: NodeJS.ErrnoException) => failed(err.code ?? "spawn error"));
      child.once("exit", (code, signal) => failed(signal ?? `exit ${code}`));
      // Wait for the Node worker before passing credentials over IPC.
      child.once("message", (hello: { ready?: boolean }) => {
        if (hello?.ready !== true) return failed("unexpected worker response");
        const runtime = { PATH: process.env.PATH, PI_REMOTE_NODE: process.env.PI_REMOTE_NODE };
        child.send({ path, options, pairs, admin, runtime } satisfies Launch);
        child.once("message", (reply: { pair?: string; error?: string }) => {
          clearTimeout(timeout);
          if (reply.pair) resolve(reply.pair);
          else reject(new Error(reply.error ?? "background hub failed to start"));
        });
      });
    });
    agent = makeAgent(pair);
    await agent.start();
    await new Promise<void>((resolve, reject) => {
      child.send("commit", err => err ? reject(err) : resolve());
    });
    return { admin, agent };
  } catch (error) {
    if (child.connected) child.disconnect();
    await agent?.stop();
    throw error;
  } finally {
    child.unref();
  }
}

export class ManagementAuthError extends Error {}

interface ControlReply {
  urls?: string[];
  agents?: number;
  key?: string;
  pair?: string;
  pairs?: { id: string; agent?: string }[];
  revoked?: string;
  stopped?: boolean;
  restarted?: boolean;
  error?: string;
}

export async function manageHub(path: string, admin: string, action: HubAction): Promise<ControlReply> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(admin)) throw new ManagementAuthError("invalid hub management key");
  return requestHub(path, CONTROL_PROTOCOL, { identity: `admin:${action}`, psk: Buffer.from(admin) }, action === "restart" ? 20_000 : 5000);
}

/** No management credential, new pairing or HTTP listener. Older hubs lack this query. */
export async function readHubInfo(link: HubLink): Promise<HubServer["info"] | undefined> {
  const auth = HubLink.infoAuth(link);
  if (!auth) return;
  const info = await requestHub<HubServer["info"]>(link.path, INFO_PROTOCOL, auth, 1500);
  // Never render arbitrary peer-supplied text or links in the terminal.
  if (typeof info.background !== "boolean" || !Number.isSafeInteger(info.agents) || info.agents < 1 || info.agents > 64) return;
  if (!Array.isArray(info.urls) || !info.urls.length || info.urls.length > 2 ||
      !info.urls.every(url => typeof url === "string" && /^http:\/\/(127\.0\.0\.1|\[::1\]):\d{1,5}\/$/.test(url))) return;
  return info;
}

/** One bounded, mutually authenticated response on the private Unix socket.
 * The PSK identity is the operation, never the secret itself. */
function requestHub<T>(path: string, protocol: string, auth: { identity: string; psk: Buffer }, timeout: number): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!hubPresent(path)) throw new Error("no hub running");
    const socket = connect({
      ...transport, path, ALPNProtocols: [protocol], rejectUnauthorized: false, pskCallback: () => auth,
    });
    const timer = setTimeout(() => socket.destroy(), timeout);
    let text = "", authenticated = false;
    socket.on("error", () => socket.destroy());
    socket.once("secureConnect", () => {
      if (socket.alpnProtocol !== protocol || socket.getCipher().name !== transport.ciphers) return socket.destroy();
      authenticated = true;
    });
    socket.on("data", chunk => {
      if (text.length + chunk.length > 8192) socket.destroy();
      else text += chunk.toString("utf8");
    });
    socket.once("end", () => {
      if (!authenticated) return;
      try {
        const reply = JSON.parse(text);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply);
      } catch { /* close handles missing or invalid responses */ }
    });
    socket.once("close", () => {
      clearTimeout(timer);
      if (protocol === INFO_PROTOCOL) return reject(new Error("hub details unavailable"));
      // Never replay a command after authentication: it may already have run.
      reject(authenticated ? new Error("hub response lost; check /web hub status before retrying")
        : new ManagementAuthError("background hub authentication failed; check the management key or use the dedicated hub terminal"));
    });
  });
}

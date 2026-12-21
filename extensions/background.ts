/** Launch and administer an independent Node hub. No pi runtime in the child. */
import { fork } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { connect } from "node:tls";
import { CONTROL_PROTOCOL, hubPresent, newKey, transport, type HubAction } from "./hub.ts";
import type { RemoteServer, ServerOptions } from "./server.ts";

export interface Launch {
  path: string;
  options: ServerOptions;
  pairs: string[];
  admin: string;
}

/** Keep IPC until the initiating agent has actually joined. If the parent
 * disappears or pairing fails before commit the worker shuts itself down. */
export async function launchHub(
  path: string, options: ServerOptions, pairs: string[], makeAgent: (pair: string) => RemoteServer,
): Promise<{ admin: string; agent: RemoteServer }> {
  const admin = process.env.PI_REMOTE_HUB_ADMIN ?? newKey();
  let agent: RemoteServer | undefined;
  // Packaged pi executables aren't necessarily general-purpose Node binaries.
  const execPath = process.env.PI_REMOTE_NODE ?? process.execPath;
  if (!isAbsolute(execPath)) throw new Error("PI_REMOTE_NODE must be an absolute path to Node 22.19+");
  const child = fork(join(__dirname, "hub-worker.ts"), {
    execPath,
    cwd: __dirname, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    // Never inherit pi's arguments, loader hooks, credentials or project env.
    execArgv: [], env: {},
  });
  try {
    const pair = await new Promise<string>((resolve, reject) => {
      const failed = (reason: string) => {
        clearTimeout(timeout);
        const runtime = execPath === process.execPath ? `${execPath} (${process.version})` : execPath;
        reject(new Error(`background hub failed: ${runtime}: ${reason}; try PI_REMOTE_NODE="$(command -v node)" pi with Node 22.19+ and a Git or copy install`));
      };
      const timeout = setTimeout(() => { child.kill(); failed("startup timed out"); }, 10_000);
      child.on("error", (err: NodeJS.ErrnoException) => failed(err.code ?? "spawn error"));
      child.once("exit", (code, signal) => failed(signal ?? `exit ${code}`));
      // Wait for the Node worker before passing credentials over IPC.
      child.once("message", (hello: { ready?: boolean }) => {
        if (hello?.ready !== true) return failed("unexpected worker response");
        child.send({ path, options, pairs, admin } satisfies Launch);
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

interface ControlReply {
  urls?: string[];
  agents?: number;
  key?: string;
  pair?: string;
  stopped?: boolean;
  error?: string;
}

/** One bounded, mutually authenticated response on the private Unix socket.
 * The PSK identity is the operation, never the secret itself. */
export function manageHub(path: string, admin: string, action: HubAction): Promise<ControlReply> {
  return new Promise((resolve, reject) => {
    if (!hubPresent(path)) throw new Error("no hub running");
    if (!/^[A-Za-z0-9_-]{43}$/.test(admin)) throw new Error("invalid hub management key");
    const socket = connect({
      ...transport, path, ALPNProtocols: [CONTROL_PROTOCOL], rejectUnauthorized: false,
      pskCallback: () => ({ identity: `admin:${action}`, psk: Buffer.from(admin) }),
    });
    const timer = setTimeout(() => socket.destroy(), 5000);
    let text = "";
    socket.on("error", () => socket.destroy());
    socket.once("secureConnect", () => {
      if (socket.alpnProtocol !== CONTROL_PROTOCOL || socket.getCipher().name !== transport.ciphers) socket.destroy();
    });
    socket.on("data", chunk => {
      if (text.length + chunk.length > 4096) socket.destroy();
      else text += chunk.toString("utf8");
    });
    socket.once("end", () => {
      try {
        const reply: ControlReply = JSON.parse(text);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply);
      } catch { /* close handles missing or invalid responses */ }
    });
    socket.once("close", () => {
      clearTimeout(timer);
      reject(new Error("background hub authentication failed; check the management key or use the dedicated hub terminal"));
    });
  });
}

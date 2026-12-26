/** Settings shared by the pi extension and the standalone Node hub worker.
 * The caller decides which files are trusted. Never load pi from this module. */
import { readFileSync } from "node:fs";
import { isIP } from "node:net";

export const DEFAULT_BINDS = ["127.0.0.1", "::1"] as const;
export const DEFAULT_PORT = 4173;
export const DEFAULT_PAIRING = "local";
export const DEFAULT_AUTO_START = "ask";

export interface ServerOptions {
  port?: number;
  bind?: string;
  token?: string;
}

export interface HubOptions extends ServerOptions {
  pairing?: "manual" | "local";
}

export type AutoStart = "ask" | "always" | "never";

export interface RemoteConfig extends ServerOptions {
  hub?: HubOptions & { autoStart?: AutoStart };
}

export interface ConfigFileRead {
  value: RemoteConfig;
  missing: boolean;
  error?: string;
  /** A bad hub section must not discard valid standalone settings. */
  hubError?: string;
}

/** Validate the effective setting after CLI overrides, before replacing a listener. */
export function resolveBind(bind: string | undefined, mode: "standalone" | "hub"): string | undefined {
  if (bind === undefined || bind === "127.0.0.1" || bind === "::1") return bind;
  if (bind === "tailscale") {
    throw new Error('The "tailscale" bind was removed. Use 127.0.0.1 with Tailscale Serve on the host.');
  }
  if (mode === "hub") throw new Error("hub bind must be loopback (127.0.0.1 or ::1)");
  if (!isIP(bind)) throw new Error("bind must be an IPv4 or IPv6 address");
  return bind;
}

// Fixed keys must work as both Basic passwords and Bearer credentials.
export function resolveHubToken(token?: string): string | undefined {
  if (token !== undefined && (typeof token !== "string" || !/^[!-~]{8,256}$/.test(token))) {
    throw new Error("hub.token must contain 8–256 printable ASCII characters without spaces");
  }
  return token;
}

export function normalizePort(p: unknown): number | undefined {
  const n = typeof p === "string" ? Number(p) : p;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined;
}

export function readConfigFile(path: string): ConfigFileRead {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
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
    console.error(`[pi-remote] invalid config: ${path}`);
    return { value: {}, missing: false, error: "expected a JSON object" };
  }
}

/** Only a genuinely missing file may select hub defaults. */
export function readHubConfig(path: string) {
  const file = readConfigFile(path);
  const error = file.error ?? file.hubError;
  if (error) throw new Error(`${path}: ${error}`);
  return file;
}

type Overrides = Pick<ServerOptions, "port" | "bind">;

/** Resolve settings and their sources together for startup and /web config.
 * Even a trusted project may override only the standalone port. */
export function standaloneSettings(global: RemoteConfig, project: Pick<RemoteConfig, "port"> | undefined, flags: Overrides, bind?: string) {
  return {
    options: {
      port: flags.port ?? project?.port ?? global.port ?? DEFAULT_PORT,
      bind: resolveBind(bind ?? flags.bind ?? global.bind, "standalone"),
      token: global.token,
    },
    portSource: flags.port ? "flag" : project?.port ? "project" : global.port ? "global" : "default",
    bindSource: bind ? "command" : flags.bind ? "flag" : global.bind ? "global" : "default",
  };
}

/** A hub never reads project settings or inherits standalone exposure or credentials. */
export function hubSettings(global: RemoteConfig, flags: Overrides, envToken?: string) {
  const hub = global.hub;
  const token = resolveHubToken(envToken ?? hub?.token);
  if (token !== undefined && token === global.token) {
    throw new Error("hub.token must differ from the standalone token");
  }
  return {
    options: {
      port: flags.port ?? hub?.port ?? DEFAULT_PORT,
      bind: resolveBind(flags.bind ?? hub?.bind, "hub"),
      token,
      pairing: hub?.pairing ?? DEFAULT_PAIRING,
    },
    portSource: flags.port ? "flag" : hub?.port ? "global" : "default",
    bindSource: flags.bind ? "flag" : hub?.bind ? "global" : "default",
    tokenSource: envToken !== undefined ? "environment" : token ? "global" : "default",
  };
}

/** Detached entry point. Node runs the TS source in Git or the JS in npm packs.
 * The parent sends only validated hub options over the inherited IPC channel. */
import { fork } from "node:child_process";
import { realpathSync } from "node:fs";
import { HubServer, type HubHandoff } from "./hub.ts";
import { hubNode, type Launch } from "./background.ts";

type Startup = Launch & Partial<Pick<HubHandoff, "routes" | "automatic" | "idleLocal">>;

// The old worker chooses its own installed entry point. Management callers
// cannot supply code, arguments, environment, credentials or a destination.
async function replace(hub: HubServer, config: Startup): Promise<void> {
  const child = fork(import.meta.filename, {
    execPath: hubNode(config.runtime ?? {}),
    cwd: import.meta.dirname, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: [], env: {},
  });
  let released = false;
  try {
    let fail!: (error: Error) => void;
    const failed = new Promise<never>((_, reject) => { fail = reject; });
    child.on("error", fail);
    child.once("exit", () => fail(new Error("replacement exited")));
    const reply = () => Promise.race([failed, new Promise<{ handoff?: boolean; started?: boolean }>(resolve => {
      child.once("message", resolve);
    })]);
    const timer = setTimeout(() => fail(new Error("restart timeout")), 10_000);
    try {
      // Load updated modules before releasing either listener. Never bootstrap
      // a new pairing, even if all 64 slots are already in use.
      if (!(await reply()).handoff) throw new Error("incompatible worker");
      const state = await hub.handoff();
      await hub.stop(true);
      released = true;
      hub.restoreRoutes(state.routes);
      const started = reply();
      child.send({ ...config, ...state, options: { ...config.options, token: hub.key } } satisfies Startup);
      if (!(await started).started) throw new Error("replacement failed to bind");
      await new Promise<void>((resolve, reject) => child.send("commit", err => err ? reject(err) : resolve()));
    } finally { clearTimeout(timer); }
  } catch {
    if (child.connected) child.disconnect();
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
      child.kill();
      await exited;
    }
    if (released) {
      try { await hub.start(); }
      catch { throw new Error("hub restart and rollback failed; check the listeners before starting again"); }
    }
    throw new Error("hub restart failed; previous worker retained. Check the installed package and Node executable");
  } finally { child.unref(); }
}

async function run(config: Startup): Promise<void> {
  const { path, options, pairs, admin, routes } = config;
  // v0.6 workers only supported manual pairing and omitted the policy from
  // their handoffs. Do not silently open join.sock on an in-place upgrade.
  if (routes && options.pairing === undefined) options.pairing = "manual";
  const hub = new HubServer(path, options, pairs, admin);
  if (routes) hub.restoreRoutes(routes);
  for (const id of config.automatic ?? []) hub.trackLocal(id, config.idleLocal?.includes(id));
  const pair = routes ? undefined : hub.issueAgentPair();
  const starting = hub.start();
  const shutdown = async () => {
    process.off("disconnect", shutdown);
    if (process.connected) process.disconnect?.();
    await starting.catch(() => {});
    await hub.stop();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  process.once("disconnect", shutdown);
  await starting;
  if (!process.connected) return shutdown();
  process.once("message", message => {
    if (message === "commit") {
      process.off("disconnect", shutdown);
      hub.onRestart = () => replace(hub, config);
    }
    process.disconnect?.();
  });
  process.send!(routes ? { started: true } : { pair });
}

// argv retains symlinks (e.g. macOS /var → /private/var); ESM resolves them.
if (process.send && process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  process.send({ ready: true, handoff: true });
  process.once("message", (config: Startup) => {
    run(config).catch(err => {
      if (process.connected) process.send!({ error: err.message }, () => {
        if (process.connected) process.disconnect?.();
      });
    });
  });
}

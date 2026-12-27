/** Real HTTP, Unix sockets, pairing and extension lifecycle; no real pi settings or model. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connect } from "node:tls";
import { CONTROL_PROTOCOL, INFO_PROTOCOL, HubLink, HubServer, hubPresent, localPair, pairId, transport } from "../extensions/hub.ts";
import piRemote from "../extensions/pi-remote.ts";
import { hubNode, launchHub, manageHub, readHubInfo } from "../extensions/background.ts";
import { checkHeaders } from "./http.ts";

const dir = mkdtempSync(join(tmpdir(), "pir-hub-"));
const agentDir = process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
delete process.env.PI_REMOTE_HUB_PAIRS;
delete process.env.PI_REMOTE_HUB_PAIR;
delete process.env.PI_REMOTE_HUB_TOKEN;
delete process.env.PI_REMOTE_HUB_ADMIN;
const socket = join(agentDir, "remote/hub.sock");
const joinSocket = join(agentDir, "remote/join.sock");
const settings = join(agentDir, "extensions/pi-remote.json");
const project = join(dir, ".pi");
const standaloneToken = "test-standalone-key";
const port = 45871;
const base = `http://127.0.0.1:${port}`;
const canaryURL = `http://127.0.0.1:${port + 1}`;
let hits = 0;
const canary = createServer((_req, res) => { hits++; res.end("unrelated service"); });

function agent(name: string, hub = false) {
  const flags: Record<string, unknown> = hub ? { "web-hub-server": true } : { web: true };
  const events = new Map<string, Function>();
  const notes: string[] = [], sent: string[] = [], inputs: string[] = [];
  let pair = "";
  const prompts: string[][] = [];
  let choice: number | undefined;
  let command: Function;
  const ctx = {
    cwd: dir, hasUI: true, mode: "interactive", isIdle: () => true, isProjectTrusted: () => true,
    ui: {
      notify: (text: string) => notes.push(text), input: async (title: string) => { inputs.push(title); return pair; },
      select: async (_title: string, options: string[]) => {
        prompts.push(options);
        return choice === undefined ? undefined : options[choice];
      },
    },
    sessionManager: {
      getSessionId: () => name, getBranch: () => [], getLeafEntry: () => ({
        id: "one", type: "message", message: { role: "user", content: [{ type: "image", data: "private image bytes" }] },
      }),
    },
  };
  piRemote({
    getFlag: (n: string) => flags[n], registerFlag() {},
    getSessionName: () => name, getCommands: () => [],
    sendUserMessage: (text: string) => sent.push(text),
    registerCommand: (_n: string, def: any) => { command = def.handler; },
    on: (n: string, f: Function) => { events.set(n, f); return () => events.delete(n); },
  } as any);
  return {
    notes, sent, events, flags, ctx, prompts, inputs,
    choose: (index?: number) => { choice = index; },
    input: (key: string) => { pair = key; },
    async run(args: string) { await command(args, ctx); return notes.at(-1) ?? ""; },
    async start(key = "") { pair = key; await events.get("session_start")!({ reason: "startup" }, ctx); },
    async quit() { await events.get("session_shutdown")!({ reason: "quit" }); },
  };
}

async function until(check: () => Promise<boolean>, max = 1500) {
  const deadline = Date.now() + max;
  while (!await check()) {
    if (Date.now() > deadline) assert.fail("condition timed out");
    await sleep(20);
  }
}

// A working watcher can silently miss the unlink/recreate pair during handoff.
// Keep real watches but omit their change callbacks, not their error handlers.
async function missedSocketWake() {
  class QuietLink extends HubLink {
    watches = 0;
    protected override watchDirectory(dir: string, fallback: () => void) {
      const watcher = super.watchDirectory(dir, fallback, () => {});
      if (dir === join(agentDir, "remote")) this.watches++;
      return watcher;
    }
  }
  const hub = new HubServer(socket, { bind: "127.0.0.1", port, pairing: "manual" });
  const link = new QuietLink(socket, hub.pair());
  try {
    await hub.start();
    await link.start((_req, res) => res.end(JSON.stringify({ link: link.linkId })));
    await until(async () => hub.info.agents === 1);
    const { routes } = await hub.handoff();
    assert.equal(routes.length, 1);
    await hub.stop();
    // Keep the socket absent through the first timed retry, then restore it silently.
    await until(async () => link.watches >= 2, 3000);
    assert(!link.connected && !hubPresent(socket));
    hub.restoreRoutes(routes);
    await hub.start();
    await until(async () => hub.manualPairs()[0]?.agent === routes[0].id, 5000);
    assert(link.connected, "the same link reclaimed its original route without a watch event");
  } finally {
    link.stop();
    await hub.stop();
  }
  console.log("ok — missed socket notifications do not strand an agent during restart");
}

// Read the raw reply to check what the hub actually sends, not just what the terminal prints.
async function statusIsolation() {
  const hub = new HubServer(socket, { bind: "127.0.0.1", port }, [], randomBytes(32).toString("base64url"));
  const pair = hub.pair(), first = new HubLink(socket, pair), next = new HubLink(socket, pair);
  const request = (auth: { identity: string; psk: Buffer }, protocol = INFO_PROTOCOL) => new Promise<string>(resolve => {
    const client = connect({ ...transport, path: socket, ALPNProtocols: [protocol], rejectUnauthorized: false, pskCallback: () => auth });
    let text = "";
    client.setTimeout(2000, () => client.destroy());
    client.on("data", chunk => { text += chunk; });
    client.on("error", () => client.destroy());
    client.once("close", () => resolve(text));
  });
  await hub.start();
  try {
    await first.start((_req, res) => res.end());
    const auth = HubLink.infoAuth(first)!;
    const expected = { urls: [`${base}/`], agents: 1, background: true };
    assert.deepEqual(JSON.parse(await request(auth)), expected);
    assert.equal(await request(auth, CONTROL_PROTOCOL), "", "status cannot negotiate management");
    assert.equal(await request({ ...auth, identity: "admin:status" }, CONTROL_PROTOCOL), "");
    assert.equal(await request({ ...auth, psk: Buffer.from(pair) }), "", "pairing alone is not a live link");
    first.stop();
    await until(async () => !hub.info.agents);
    assert.equal(await request(auth), "", "read access expires on disconnect");
    await next.start((_req, res) => res.end());
    assert.deepEqual(await readHubInfo(next), expected);
    assert.equal(await request(auth), "", "reusing the pairing cannot restore the old read capability");
    const fresh = HubLink.infoAuth(next)!;
    assert(hub.revoke(pairId(pair)));
    assert.equal(await request(fresh), "", "revoking an agent also revokes status");
  } finally { first.stop(); next.stop(); await hub.stop(); }
  console.log("ok — hub status is read-only and bound to the active agent connection");
}

// Exercise the real 64-slot boundary: 62 manual reservations, one issued
// but unused local key, and one active agent. Only the last can be recycled.
async function capacityAndReload() {
  const keys = Array.from({ length: 62 }, () => randomBytes(32).toString("base64url"));
  const admin = randomBytes(32).toString("base64url");
  const hub = new HubServer(socket, { bind: "127.0.0.1", port }, keys, admin);
  const current = agent("current"), next = agent("current"), replacement = agent("replacement");
  const revision = HubLink.revision;
  const count = async () => (await manageHub(socket, admin, "status")).agents;
  const reload = async (from: typeof current, to: typeof current) => {
    await from.events.get("session_shutdown")!({ reason: "reload" });
    await to.events.get("session_start")!({ reason: "reload" }, to.ctx);
  };
  writeFileSync(settings, "{}");
  await hub.start();
  try {
    const unused = await localPair(socket);
    await current.start();
    await until(async () => await count() === 1);
    assert.throws(() => hub.pair(), /limit reached/);
    const limited = await current.run("hub");
    assert(limited.includes(`${base}/ (1 connected)`) && limited.includes("/web hub login"));
    assert(!limited.includes(admin) && !limited.includes(hub.key));
    assert.equal(current.inputs.length, 0, "a status check needs neither a prompt nor a free pairing slot");
    current.input(admin);
    const login = await current.run("hub login");
    assert.match(login, /management access enabled/);
    assert(!login.includes(admin) && !login.includes(hub.key));
    assert.equal(current.inputs.length, 1);
    current.input("");
    await current.run("restart");
    await until(async () => (await current.run("status")).includes(": connected to hub"), 4000);
    const before = await hub.handoff();
    assert.equal(before.pairs.length, 64);
    const original = before.routes[0].id;
    await reload(current, next);
    assert((await next.run("hub status")).includes(hub.key), "login survives reload");
    assert.match(await next.run("hub pairs"), /Manual pairing ID/);
    assert.equal(next.inputs.length, 0);
    assert.equal((await hub.handoff()).routes[0].id, original, "compatible reload keeps its route");
    Object.defineProperty(HubLink, "revision", { value: revision + 1 });
    await reload(next, current);
    await until(async () => (await current.run("status")).includes(": connected to hub"), 4000);
    const after = await hub.handoff();
    assert.notEqual(after.routes[0].id, original, "incompatible reload upgrades the live link");
    assert.deepEqual(after.pairs, before.pairs, "migration does not allocate a key");
    await current.run("stop");
    await until(async () => await count() === 0);
    await replacement.start();
    await until(async () => await count() === 1);
    const recycled = await hub.handoff();
    assert.equal(recycled.pairs.length, 64);
    assert(keys.every(key => recycled.pairs.includes(key)) && recycled.pairs.includes(unused));
    assert.equal(recycled.idleLocal.length, 0);
    assert.throws(() => hub.pair(), /limit reached/);
  } finally {
    Object.defineProperty(HubLink, "revision", { value: revision });
    await Promise.all([current.quit(), next.quit(), replacement.quit()]);
    await hub.stop();
  }
  console.log("ok — full hub restart, versioned reload and selective pairing reclamation");
}

async function background() {
  delete process.env.PI_REMOTE_HUB_TOKEN;
  delete process.env.PI_REMOTE_HUB_PAIRS;
  // Reproduce macOS-style path aliases without needing a Mac.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const env = { PATH: `.:${dir}:${bin}` };
  writeFileSync(join(dir, "node"), "not executable", { mode: 0o600 });
  assert.equal(hubNode(env), process.execPath);
  symlinkSync(process.execPath, join(bin, "node"));
  assert.equal(hubNode(env), join(bin, "node"));
  assert.equal(hubNode({ ...env, PI_REMOTE_NODE: "/custom/node" }), "/custom/node");
  assert.throws(() => hubNode({ ...env, PI_REMOTE_NODE: "node" }), /absolute path/);
  unlinkSync(join(dir, "node"));
  symlinkSync(process.execPath, join(dir, "node"));
  assert.equal(hubNode(env), join(dir, "node"), "recheck PATH in order on each launch");
  const alias = join(dir, "alias");
  symlinkSync(join(__dirname, "../extensions"), alias);
  const worker = fork(join(alias, "hub-worker.ts"), [], { env: {}, execArgv: [], silent: true });
  try {
    const [hello] = await once(worker, "message", { signal: AbortSignal.timeout(5000) });
    assert.deepEqual(hello, { ready: true, handoff: true });
    // Legacy v0.6 handoffs carry routes but no pairing policy. A replacement
    // must not expose a registration socket just because the default changed.
    const ready = once(worker, "message", { signal: AbortSignal.timeout(5000) });
    worker.send({ path: socket, options: { port, bind: "127.0.0.1" }, pairs: [], routes: [], admin: randomBytes(32).toString("base64url") });
    assert.deepEqual((await ready)[0], { started: true });
    assert(hubPresent(socket) && !existsSync(joinSocket));
  } finally {
    if (worker.connected) worker.disconnect();
    await until(async () => !existsSync(socket));
  }
  const owner = agent("owner"), other = agent("other");
  const admin = process.env.PI_REMOTE_HUB_ADMIN = randomBytes(32).toString("base64url");
  const configure = (autoStart?: unknown, hubPort = port, pairing?: unknown) => writeFileSync(settings, JSON.stringify({
    bind: "127.0.0.1", token: standaloneToken, hub: { autoStart, pairing, port: hubPort, bind: "127.0.0.1" },
  }));
  writeFileSync(join(project, "pi-remote.json"), JSON.stringify({ port: port + 2, hub: { autoStart: "always", pairing: "local" } }));
  const get = (url: string, key = "", method = "GET") => fetch(url, { method,
    headers: { connection: "close", authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(3000),
  });
  try {
    configure();
    const hubHelp = await owner.run("hub unknown");
    const syntax = hubHelp.match(/usage: \/web (hub \[.+\])$/)?.[1];
    assert(syntax && syntax.includes("revoke <id>") && syntax.includes("login"));
    assert((await owner.run("unknown")).includes(syntax), "top-level help includes the full hub syntax");
    for (const invalid of ["hub revoke", "hub revoke bad-id", "hub status extra", "hub login extra", "hub pair a b"]) {
      assert.equal(await owner.run(invalid), hubHelp);
    }
    for (const cmd of ["hub", "hub status", "hub login"]) assert.match(await owner.run(cmd), /no hub running/);
    assert.equal(owner.inputs.length, 0);
    const standalone = await owner.run("config");
    assert.match(standalone, /hub\.autoStart: ask\s+\[default\]/);
    assert.match(standalone, /hub\.pairing: local\s+\[default\]/);
    assert(standalone.includes(`${port + 2}  [project]`) && !standalone.includes(standaloneToken));
    owner.ctx.isProjectTrusted = () => false;
    const untrusted = await owner.run("config");
    assert.match(untrusted, /port:\s+4173\s+\[default\]/);
    assert.match(untrusted, /skipped \(project not trusted\)/);
    owner.ctx.isProjectTrusted = () => true;
    await owner.start(); // --web, Esc
    assert.match(owner.notes.at(-1)!, /cancelled/);
    assert.deepEqual(owner.prompts[0], ["Start a background hub and connect", "Start standalone", "Cancel"]);
    owner.choose(2);
    assert.match(await owner.run(""), /cancelled/);
    owner.ctx.hasUI = false;
    assert.match(await owner.run("start"), /no UI/);
    owner.ctx.hasUI = true;
    assert(!existsSync(socket) && !owner.events.has("input"));
    owner.choose(1);
    assert.match(await owner.run("start"), /pi-remote started/);
    const local = `http://127.0.0.1:${port + 2}/api/state`;
    assert.equal((await get(local, standaloneToken)).status, 200);
    owner.choose(2);
    assert.match(await owner.run("restart"), /cancelled/);
    assert.equal((await get(local, standaloneToken)).status, 200, "cancel keeps a working listener");
    // Removed bind settings must fail before any mode change or worker launch.
    assert.match(await owner.run("bind tailscale"), /Tailscale Serve/);
    owner.flags["web-bind"] = "tailscale";
    assert.match(await owner.run("standalone"), /Tailscale Serve/);
    assert.match(await owner.run("hub start"), /Tailscale Serve/);
    delete owner.flags["web-bind"];
    assert(!existsSync(socket) && !existsSync(joinSocket));
    assert.equal((await get(local, standaloneToken)).status, 200);
    assert.match(await owner.run("bind 192.0.2.123"), /EADDRNOTAVAIL/);
    assert.equal((await get(local, standaloneToken)).status, 200, "failed rebind restores the listener");
    configure("always", port + 2);
    process.env.PI_REMOTE_HUB_TOKEN = admin;
    assert.match(await owner.run("hub start"), /distinct/);
    delete process.env.PI_REMOTE_HUB_TOKEN;
    assert.equal((await get(local, standaloneToken)).status, 200, "failed bootstrap restores the listener");
    assert.match(await owner.run("hub start"), /connected to background hub/);
    assert.equal((await get(local, standaloneToken)).status, 401);
    await owner.run("hub stop");
    await until(async () => !existsSync(socket));
    await owner.run("stop");
    const prompts = owner.prompts.length;
    for (const invalid of [true, null, "", "auto"]) {
      configure(invalid);
      assert.match(await owner.run("start"), /hub\.autoStart must/);
    }
    configure("never");
    assert.match(await owner.run("config"), /hub\.autoStart: never\s+\[global\]/);
    assert.match(await owner.run("start"), /pi-remote started/);
    assert(!existsSync(socket));
    await owner.run("stop");
    configure("always", port + 1); // canary owns this port
    assert.match(await owner.run("start"), /EADDRINUSE/);
    assert(!existsSync(socket) && !owner.events.has("input"));
    configure("always");
    process.env.PI_REMOTE_HUB_TOKEN = admin;
    assert.match(await owner.run("start"), /PI_REMOTE_HUB_ADMIN must be a distinct/);
    delete process.env.PI_REMOTE_HUB_TOKEN;
    process.env.PI_REMOTE_HUB_PAIRS = admin;
    assert.match(await owner.run("start"), /management and pairing keys must differ/);
    delete process.env.PI_REMOTE_HUB_PAIRS;
    assert(!existsSync(socket));
    await assert.rejects(launchHub(socket, { port, bind: "127.0.0.1" }, [], () => {
      assert(hubPresent(socket));
      throw new Error("cancel bootstrap");
    }), /cancel bootstrap/);
    await until(async () => !existsSync(socket)); // no orphan before commit
    process.env.PI_REMOTE_HUB_PAIR = randomBytes(32).toString("base64url");
    assert.match(await owner.run("start"), /socket missing/);
    delete process.env.PI_REMOTE_HUB_PAIR;
    writeFileSync(socket, "unsafe");
    assert.match(await owner.run("start"), /private/);
    assert.equal(readFileSync(socket, "utf8"), "unsafe");
    unlinkSync(socket);
    assert.match(await owner.run("standalone"), /pi-remote started/);
    assert(!existsSync(socket));
    await owner.run("stop");
    assert.equal(owner.prompts.length, prompts);

    configure("ask", port, "manual");
    owner.choose(0);
    const originalPath = process.env.PATH;
    process.env.PATH = bin;
    const started = await owner.run("start").finally(() => { process.env.PATH = originalPath; });
    assert.match(started, /connected to background hub/);
    assert.equal(owner.prompts.length, prompts + 1);
    assert(hubPresent(socket));
    assert(!existsSync(joinSocket), "project settings cannot enable local pairing");
    await assert.rejects(localPair(socket), /unavailable/);
    delete process.env.PI_REMOTE_HUB_ADMIN;
    const info = await owner.run("hub status");
    const browser = info.match(/Network key: ([^\n]+)/)?.[1];
    assert(browser && browser.length === 43 && info.includes(admin));
    assert(!started.includes(browser) && !started.includes(admin));
    assert(![await owner.run("config"), await owner.run("status")].some(s => s.includes(admin) || s.includes(browser)));
    const list = async () => (await (await get(base + "/api/sessions", browser)).json()).sessions;
    await until(async () => (await list()).length === 1);
    assert((await (await get(base, browser)).text()).includes("<body data-hub>"));
    assert.equal((await get(base)).status, 401);
    assert.equal((await get(base, admin)).status, 401);
    assert.match(await other.run("hub start"), /already exists/);
    const detected = await other.run("hub status");
    assert(detected.includes("not connected") && detected.includes("/web hub login") && detected.includes(socket));
    assert(!detected.includes(admin) && !detected.includes(browser) && !detected.includes(base));
    assert.equal(other.inputs.length, 0);
    assert.equal((await list()).length, 1, "status never joins a hub");
    const pair = (await owner.run("hub pair")).split(": ")[1];
    assert(pair && pair !== browser && pair !== admin);
    for (const denied of [browser, pair, randomBytes(32).toString("base64url")]) {
      await assert.rejects(manageHub(socket, denied, "stop"), /authentication failed/);
      await assert.rejects(manageHub(socket, denied, "restart"), /authentication failed/);
    }
    configure("always", port, "manual");
    await other.start(admin); // Management credentials cannot register an agent.
    assert.match(other.notes.at(-1)!, /authentication failed/);
    assert(!other.events.has("input"));
    assert.equal((await list()).length, 1);
    configure("never"); // Default clients still prompt on manual and legacy hubs.
    await other.start(pair);
    assert.equal(other.prompts.length, 0);
    await until(async () => (await list()).length === 2);
    const inputs = other.inputs.length;
    const redacted = await other.run("hub status");
    assert(redacted.includes(`${base}/ (2 connected)`) && redacted.includes("/web hub login"));
    assert(![browser, admin, pair, "Network key:", "Management key"].some(s => redacted.includes(s)));
    assert.equal(await other.run("hub"), redacted);
    assert.equal(other.inputs.length, inputs);
    other.input("");
    assert.match(await other.run("hub login"), /cancelled/);
    for (const denied of [browser, pair]) {
      other.input(denied);
      assert.match(await other.run("hub login"), /authentication failed/);
      assert.equal(await other.run("hub status"), redacted, "failed login must not grant or remember access");
    }
    assert.match(await other.run("hub stop"), /authentication failed/);
    assert.equal(other.inputs.length, inputs + 4);
    assert.equal((await list()).length, 2);
    other.input(randomBytes(32).toString("base64url"));
    assert.match(await other.run("restart"), /authentication failed/);
    assert.equal((await list()).length, 2, "failed re-pair leaves the original link alive");
    const spare = (await owner.run("hub pair")).split(": ")[1];
    const inventory = await owner.run("hub pairs");
    assert(inventory.includes(pairId(spare)) && !inventory.includes(spare));
    // Worker must re-resolve the launcher's original PATH after an upgrade.
    unlinkSync(join(bin, "node"));
    writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    assert.match(await owner.run("hub restart"), /previous worker retained/);
    assert.equal((await list()).length, 2);
    unlinkSync(join(bin, "node"));
    symlinkSync(process.execPath, join(bin, "node"));
    const before = await list();
    const id = before[0].id;
    assert(!before.some((s: any) => "link" in s));
    assert.match(await owner.run("hub restart"), /background hub restarted/);
    assert.equal((await get(base)).status, 401);
    assert.equal((await get(`${base}/s/${id}/api/stream`, browser, "HEAD")).status, 503);
    await until(async () => (await list()).length === 2, 9000);
    for (const session of before) {
      const result = await get(`${base}/s/${session.id}/api/state`, browser);
      assert.equal((await result.json()).sessionId, session.name);
    }
    assert((await owner.run("hub status")).includes(browser));
    assert.equal(await other.run("hub status"), redacted, "a replacement link can read the new worker's status");
    const late = agent("late");
    try {
      await late.start(spare); // Unused authorizations survive as well.
      await until(async () => (await list()).length === 3);
      const oldId = (await list()).find((s: any) => s.name === "late").id;
      assert.deepEqual(await manageHub(socket, admin, "restart"), { restarted: true });
      await late.run("stop");
      late.input(spare);
      await late.run("start"); // New link, same pairing: cannot take over the old tab.
      await until(async () => (await list()).some((s: any) => s.name === "late"));
      assert.equal((await get(`${base}/s/${oldId}/api/state`, browser)).status, 404);
      const ref = pairId(spare);
      await assert.rejects(manageHub(socket, pair, `revoke:${ref}`), /authentication failed/);
      assert.match(await owner.run(`hub revoke ${ref}`), /Revoked/);
      assert.match(await owner.run(`hub revoke ${ref}`), /unknown manual/);
      assert(!(await owner.run("hub pairs")).includes(ref));
      await until(async () => !(await list()).some((s: any) => s.name === "late"));
      await late.run("stop");
      await late.start(spare);
      assert.match(late.notes.at(-1)!, /authentication failed/);
    } finally { await late.quit(); }
    await until(async () => (await list()).length === 2, 9000);
    for (const text of ["/web hub stop", "/web hub login", "/web hub status"]) {
      const blocked: Response = await fetch(`${base}/s/${id}/api/message`, {
        method: "POST", headers: { authorization: `Bearer ${browser}`, "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      assert.equal(blocked.status, 400);
    }
    await owner.run("stop");
    await until(async () => (await list()).length === 1);
    assert.match(await owner.run("hub status"), /1 connected/);
    await owner.quit();
    assert.equal((await list())[0].name, "other", "hub outlives the initiating session");
    other.input(admin);
    const beforeLogin = other.inputs.length;
    for (const stale of ["wrong length", randomBytes(32).toString("base64url")]) {
      process.env.PI_REMOTE_HUB_ADMIN = stale;
      const info = await other.run("hub status");
      assert(info.includes("1 connected") && info.includes("Management access not verified"));
      assert(!info.includes(browser) && !info.includes(stale) && !info.includes(admin));
    }
    assert.equal(other.inputs.length, beforeLogin, "stale credentials never prompt on status");
    assert.match(await other.run("hub login"), /management access enabled/);
    assert.match(other.inputs.at(-1)!, /Stored key rejected/);
    other.input("");
    delete process.env.PI_REMOTE_HUB_ADMIN;
    const full = await other.run("hub status");
    assert(full.includes(browser) && full.includes(admin));
    assert.equal(other.inputs.length, beforeLogin + 1, "explicit login remembered after the launcher exits");
    assert.match(await other.run("hub stop"), /background hub stopped/);
    await until(async () => !existsSync(socket));
    assert(!other.events.has("input"));

    configure("always");
    other.ctx.hasUI = false;
    assert.match(await other.run("start"), /set PI_REMOTE_HUB_ADMIN/);
    process.env.PI_REMOTE_HUB_ADMIN = admin;
    await other.start();
    other.ctx.hasUI = true;
    assert.match(other.notes.at(-1)!, /connected to background hub/);
    assert.equal(other.prompts.length, 0);
    assert.match(await other.run("hub stop"), /background hub stopped/);
    await until(async () => !existsSync(socket));
    configure("never");
    assert.match(await other.run("hub start"), /connected to background hub/);
    assert.match(await other.run("hub stop"), /background hub stopped/);
    await until(async () => !existsSync(socket));
    await other.run("stop"); // Stop the pending local reconnect before testing new launches.
    for (const invalid of [true, null, "", "auto"]) {
      configure("always", port, invalid);
      assert.match(await other.run("start"), /hub\.pairing must/);
    }
    configure("always", port, "local");
    assert.match(await other.run("config"), /hub\.pairing: local\s+\[global\]/);
    configure("always"); // No pairing option needed on the hub or joining agents.
    writeFileSync(joinSocket, "keep");
    assert.match(await other.run("start"), /private/);
    assert.equal(readFileSync(joinSocket, "utf8"), "keep");
    unlinkSync(joinSocket);
    assert.match(await other.run("start"), /connected to background hub/);
    assert(hubPresent(joinSocket));
    const auto = agent("auto"), second = agent("second"), explicit = agent("explicit"), replacement = agent("replacement");
    try {
      const network = (await manageHub(socket, admin, "status")).key!;
      const firstKey = await localPair(socket);
      assert.notEqual(firstKey, await localPair(socket));
      assert.equal((await get(base, firstKey)).status, 401);
      await assert.rejects(manageHub(socket, firstKey, "status"), /authentication failed/);
      assert.equal((await get(base + "/api/join", network)).status, 404);
      auto.ctx.hasUI = false;
      chmodSync(joinSocket, 0o666);
      assert.match(await auto.run("start"), /private/);
      chmodSync(joinSocket, 0o600);
      process.env.PI_REMOTE_HUB_PAIR = randomBytes(32).toString("base64url");
      assert.match(await auto.run("start"), /authentication failed/);
      delete process.env.PI_REMOTE_HUB_PAIR;
      configure("always", port, "manual");
      assert.match(await auto.run("start"), /hub detected/);
      configure();
      await Promise.all([auto.start(), second.start()]);
      assert(auto.events.has("input") && second.events.has("input"));
      assert.equal((await manageHub(socket, admin, "status")).agents, 3);
      assert.match(await auto.run("hub login"), /pi terminal/);
      second.ctx.mode = "rpc";
      assert.match(await second.run("hub login"), /pi terminal/);
      for (const client of [auto, second]) {
        const info = await client.run("hub status");
        assert(info.includes("3 connected") && !info.includes(network) && !info.includes(admin));
        assert.equal(client.inputs.length, 0);
      }
      second.ctx.mode = "interactive";
      assert((await second.run("hub status")).includes(network), "a valid management environment key authorizes status");
      assert.match(await other.run("hub restart"), /background hub restarted/);
      await until(async () => (await manageHub(socket, admin, "status")).agents === 3, 9000);
      assert(hubPresent(joinSocket));
      const explicitKey = (await other.run("hub pair")).split(": ")[1];
      process.env.PI_REMOTE_HUB_PAIR = explicitKey;
      await explicit.start();
      delete process.env.PI_REMOTE_HUB_PAIR;
      assert.equal((await manageHub(socket, admin, "status")).agents, 4);
      assert.match(await other.run("hub stop"), /background hub stopped/);
      await until(async () => !existsSync(socket) && !existsSync(joinSocket));
      await second.run("stop");
      // Let pending unlink notifications drain before replacing the watched directory.
      await sleep(700);
      assert(!existsSync(socket) && !existsSync(joinSocket));
      renameSync(join(agentDir, "remote"), join(agentDir, "old-remote"));
      await sleep(700); // wake while directory is absent; watch fails, timed retry must recover
      assert.match(await replacement.run("hub start"), /connected to background hub/);
      const fresh = (await manageHub(socket, admin, "status")).key!;
      assert.notEqual(fresh, network);
      assert.equal((await get(base, network)).status, 401);
      const names = async () => (await (await get(base + "/api/sessions", fresh)).json()).sessions.map((s: any) => s.name).sort();
      await until(async () => (await names()).length >= 3, 3000);
      assert.deepEqual(await names(), ["auto", "other", "replacement"], "local agents including the first re-pair, stopped and explicit-key agents do not");
      assert.match(await explicit.run("status"), /reconnecting/);
      assert.match(await replacement.run("hub stop"), /background hub stopped/);
      await until(async () => !existsSync(socket) && !existsSync(joinSocket));
    } finally {
      delete process.env.PI_REMOTE_HUB_PAIR;
      await Promise.all([auto.quit(), second.quit(), explicit.quit(), replacement.quit()]);
    }
    console.log("ok — startup policy, pairing, admin isolation, restart, socket wake-up and cancellation");
  } finally {
    await Promise.all([owner.quit(), other.quit()]);
    if (existsSync(socket)) await manageHub(socket, admin, "stop").catch(() => {});
    delete process.env.PI_REMOTE_HUB_ADMIN;
  }
}

async function run() {
  const hub = agent("not published", true), a = agent("alpha"), b = agent("beta"), bad = agent("bad");
  try {
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    mkdirSync(project);
    const configure = (hub?: unknown) => writeFileSync(settings, JSON.stringify({
      port: port + 1, token: standaloneToken, bind: "0.0.0.0", hub,
    }));
    configure();
    writeFileSync(join(project, "pi-remote.json"), JSON.stringify({
      port: port + 1, token: standaloneToken, hub: { bind: "::1", port: port + 1, token: "project-hub-key" },
    }));
    const defaults = await hub.run("config");
    assert.match(defaults, /hub\.bind: 127\.0\.0\.1 \+ ::1\s+\[default\]/);
    assert.match(defaults, /hub\.port: 4173\s+\[default\]/);
    assert.match(defaults, /hub\.token: random per start\s+\[default\]/);
    configure({ bind: "tailscale" });
    assert.match(await hub.run("config"), /Tailscale Serve/);
    assert.match(await hub.run("start"), /Tailscale Serve/);
    assert(!existsSync(socket) && !existsSync(joinSocket));
    // The worker also validates its options, including handoffs from older hubs.
    assert.throws(() => new HubServer(socket, { bind: "tailscale" }), /Tailscale Serve/);
    for (const bind of ["0.0.0.0", "::", "192.168.0.5", "100.64.0.7", "fd7a:115c:a1e0::7"]) {
      assert.throws(() => new HubServer(socket, { bind }), /loopback/);
    }
    assert.deepEqual(new HubServer(socket, { bind: "127.0.0.1", port }).urls, [`${base}/`]);
    assert.deepEqual(new HubServer(socket, { bind: "::1", port }).urls, [`http://[::1]:${port}/`]);
    configure({ port });
    await new Promise<void>((ok, reject) => canary.once("error", reject).listen(port + 1, "127.0.0.1", ok));
    assert.equal(hubPresent(socket), false);
    await hub.start();
    assert.equal(hubPresent(socket), true, hub.notes.join(" "));
    assert(hubPresent(joinSocket), "foreground hubs default to local pairing");
    assert.equal(lstatSync(socket).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(agentDir, "remote")).mode & 0o777, 0o700);
    await assert.rejects(new HubServer(socket, { bind: "127.0.0.1" }).start(), /already exists/);
    const key = (await hub.run("status")).split("Network key: ")[1];
    assert.equal(key.length, 43);
    const config = await hub.run("config");
    assert(config.includes(`pi-remote hub: ${base}/ http://[::1]:${port}/`));
    assert.match(config, /hub\.bind: 127\.0\.0\.1 \+ ::1\s+\[default\]/);
    assert(config.includes(`hub.port: ${port}  [global]`));
    assert(!config.includes(key) && !config.includes(standaloneToken));
    // Invalid edits must not tear down a working hub during /web restart.
    configure({ bind: "127.0.0.1", port: port + 1 });
    assert.match(await hub.run("restart"), /EADDRINUSE/);
    assert.equal((await fetch(base, { headers: { authorization: `Bearer ${key}` } })).status, 200);
    configure({ bind: "0.0.0.0" });
    assert.match(await hub.run("restart"), /hub bind must be loopback/);
    configure({ bind: false });
    assert.match(await hub.run("restart"), /hub\.bind must be/);
    configure({ port: 65536 });
    assert.match(await hub.run("restart"), /hub\.port must be/);
    for (const token of [null, false, "", "weak", "private\nkey", "   \t    ", standaloneToken]) {
      configure({ bind: "127.0.0.1", port, token });
      const error = await hub.run("restart");
      assert.match(error, /hub\.token must/);
      if (typeof token === "string" && token) assert(!error.includes(token));
    }
    writeFileSync(settings, "{");
    assert.match(await hub.run("restart"), /expected a JSON object/);
    assert((await hub.run("status")).includes(key));
    configure({ port, pairing: "manual" }); // Exercise manual clients against a local-capable hub.
    assert(!hub.notes[0].includes(key));
    const first = (await hub.run("pair")).split(": ")[1];
    const second = (await hub.run("pair")).split(": ")[1];
    assert.equal(new Set([key, first, second, standaloneToken]).size, 4);
    const auth = { authorization: `Bearer ${key}` };
    const basic = { authorization: `Basic ${Buffer.from(`pi:${key}`).toString("base64")}` };
    // The suite repeatedly replaces the listener on the same port. Do not
    // reuse a keep-alive connection belonging to the previous hub.
    const get = (path: string, headers: Record<string, string> = auth, method = "GET") =>
      fetch(base + path, { headers: { connection: "close", ...headers }, method, signal: AbortSignal.timeout(5000) });
    const list = async () => (await (await get("/api/sessions")).json()).sessions;
    const post = (path: string, body: any, view: string) => fetch(base + path, {
      method: "POST", headers: { ...auth, "content-type": "application/json", "x-pi-remote-view": view },
      body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
    });
    for (const origin of [base, `http://[::1]:${port}`]) {
      const url = `${origin}/api/sessions`;
      assert.equal((await fetch(url)).status, 401);
      assert.equal((await fetch(url, { headers: auth })).status, 200);
    }
    const proxy = { "tailscale-user-login": "reader@example.org", "x-forwarded-proto": "https" };
    assert.equal((await get("/", proxy)).status, 401, "proxy headers never replace the dashboard login");
    const html = await get("/", { ...proxy, ...basic });
    assert.equal(html.status, 200);
    checkHeaders(html.headers);
    const page = await html.text();
    assert(page.includes("<body data-hub>"));
    assert(!page.includes(key));
    for (const denied of [standaloneToken, "project-hub-key", first, second, randomBytes(32).toString("base64url")]) {
      assert.equal((await get("/", { authorization: `Bearer ${denied}` })).status, 401);
    }
    assert.equal((await get(`/?t=${key}`, { "x-pi-remote-token": key })).status, 401);
    assert.equal((await get("/", { authorization: `Basic ${Buffer.from(`wrong:${key}`).toString("base64")}` })).status, 401);
    assert.deepEqual(await list(), []);

    // A valid socket path or the dashboard key alone doesn't authorize registration.
    await bad.start(randomBytes(32).toString("base64url"));
    assert.match(bad.notes.at(-1)!, /authentication failed/);
    assert(!bad.events.has("input"));
    await bad.start(key);
    assert(!bad.events.has("input"));
    assert.deepEqual(await list(), []);
    await a.start(first);
    await bad.start(first);
    assert(!bad.events.has("input"), "a pairing cannot displace an active agent");
    await b.start(second);
    const sessions = await list();
    assert.deepEqual(sessions.map((s: any) => s.name).sort(), ["alpha", "beta"]);
    assert.deepEqual(Object.keys(sessions[0]).sort(), ["activity", "busy", "cwd", "id", "name", "waiting"]);
    assert(sessions[0].activity > 0);
    const status = async () => (await list()).find((s: any) => s.name === "alpha");
    a.events.get("ui_prompt_start")!({ kind: "input", title: "secret title" });
    const waiting = await status();
    assert(waiting.waiting && !waiting.busy && !JSON.stringify(waiting).includes("secret"));
    a.events.get("ui_prompt_end")!({ title: "secret title" });
    assert.equal((await status()).waiting, false);
    a.events.get("agent_start")!({});
    a.events.get("message_end")!({ message: { role: "assistant", stopReason: "toolUse" } });
    a.events.get("agent_end")!({});
    assert.equal((await status()).outcome, undefined, "tool calls and agent_end are not settlement");
    a.events.get("agent_settled")!({ aborted: true }, a.ctx);
    assert.equal((await status()).outcome, "aborted");
    a.events.get("agent_start")!({});
    a.events.get("message_end")!({ message: { role: "assistant", stopReason: "error" } });
    a.events.get("message_end")!({ message: { role: "assistant", stopReason: "stop" } });
    a.events.get("agent_settled")!({ aborted: false }, a.ctx);
    assert.equal((await status()).outcome, "done", "successful retry supersedes transient failure");
    a.events.get("agent_start")!({});
    a.events.get("message_end")!({ message: { role: "assistant", stopReason: "error", errorMessage: "private failure" } });
    a.events.get("agent_settled")!({ aborted: false }, a.ctx);
    const failed = (await list()).find((s: any) => s.name === "alpha");
    assert.equal(failed.outcome, "error");
    assert(!JSON.stringify(failed).includes("private failure"));
    a.events.get("agent_start")!({});
    assert.equal((await list()).find((s: any) => s.name === "alpha").outcome, undefined);
    assert(![await a.run("status"), await b.run("status"), await a.run("config")].some(note => note.includes(key)));
    const dedicated = await a.run("hub status");
    assert(dedicated.includes(`${base}/ http://[::1]:${port}/ (2 connected)`) && dedicated.includes("dedicated terminal"));
    assert(!dedicated.includes(key) && !dedicated.includes(first) && !dedicated.includes(second));
    assert.match(await hub.run("hub status"), /2 connected/);
    assert.match(await hub.run("hub login"), /Dedicated hub/);
    const alpha = `/s/${sessions.find((s: any) => s.name === "alpha").id}`;
    const beta = `/s/${sessions.find((s: any) => s.name === "beta").id}`;
    for (const [method, path] of [
      ["GET", "/"], ["HEAD", "/"], ["GET", "/api/sessions"], ["GET", alpha + "/"],
      ["GET", alpha + "/api/state"], ["GET", alpha + "/api/stream"], ["HEAD", beta + "/api/stream"],
      ["GET", alpha + "/api/changes"], ["GET", beta + "/api/stats"],
      ["POST", alpha + "/api/stop"], ["POST", beta + "/api/message"], ["GET", "/unknown"],
    ]) {
      const response = await get(path, {}, method);
      assert.equal(response.status, 401, path);
      assert.match(response.headers.get("www-authenticate")!, /^Basic /);
      checkHeaders(response.headers);
    }
    assert.equal((await get(alpha + "/api/stop", basic, "POST")).status, 403, "reject simple browser writes");
    assert.equal((await get("/api/stop")).status, 404);
    assert.equal((await get(`${alpha}/api/summary`)).status, 404);
    assert.equal((await get(`${alpha}/api/proxy?url=${canaryURL}`)).status, 404);
    assert.equal((await get(`${alpha}/api/state?url=${canaryURL}`)).status, 200);
    assert.equal((await get(`${alpha}/api/stream`, auth, "HEAD")).status, 200);
    const snapshot = await get(alpha + "/api/state");
    checkHeaders(snapshot.headers);
    const state = await snapshot.json();
    assert.equal(state.sessionId, "alpha");
    for (const report of ["changes", "stats"]) {
      const headers = { ...auth, "x-pi-remote-view": state.viewId };
      const result = await get(`${alpha}/api/${report}?url=${canaryURL}`, headers);
      assert.equal(result.status, 200);
      assert.equal((await result.json()).viewId, state.viewId);
      assert.equal((await get(`${beta}/api/${report}`, headers)).status, 412);
      assert.equal((await post(`${alpha}/api/${report}`, {}, state.viewId)).status, 404);
    }
    assert(!JSON.stringify(state).includes("private image bytes"));
    assert.equal((await post(beta + "/api/message", { text: "wrong target" }, state.viewId)).status, 412);
    assert.equal((await post(alpha + "/api/message", { text: "/web bind 0.0.0.0" }, state.viewId)).status, 400);
    assert.equal((await post(alpha + "/api/message", { text: "right target" }, state.viewId)).status, 202);
    assert.deepEqual(a.sent, ["right target"]);
    assert.deepEqual(b.sent, []);
    const sse = await get(alpha + "/api/stream?name=tablet", basic);
    assert.match(sse.headers.get("content-type")!, /event-stream/);
    checkHeaders(sse.headers, true);
    const reader = sse.body!.getReader();
    let frames = "";
    const readUntil = async (want: string) => {
      while (!frames.includes(want)) {
        const chunk = await reader.read();
        assert(!chunk.done);
        frames += new TextDecoder().decode(chunk.value);
      }
    };
    await readUntil("tablet");
    a.events.get("ui_prompt_start")!({ title: "peer-secret", kind: "select" });
    await readUntil('"waiting":true');
    a.events.get("ui_prompt_end")!({ title: "peer-secret" });
    b.events.get("session_info_changed")!({ name: "peer-secret" });
    a.events.get("session_info_changed")!({ name: "updated" });
    await readUntil("updated");
    assert(!frames.includes("peer-secret") && !frames.includes(key) && !frames.includes(first));
    await reader.cancel();
    await until(async () => !(await (await get(alpha + "/api/state")).json()).clients.length);
    assert.equal((await post(alpha + "/api/stop", {}, state.viewId)).status, 200);
    await until(async () => (await list()).length === 1);
    assert.equal((await get(alpha + "/api/state")).status, 404);
    assert.equal((await get(beta + "/api/state")).status, 200);
    // Even a paired agent cannot choose a destination, return a redirect,
    // set cookies, see the browser key, or take over an old routing ID.
    const rogue = new HubLink(socket, first);
    try {
      let received = "";
      await rogue.start((req, res) => {
        received += JSON.stringify(req.headers);
        if (req.url === "/api/summary") {
          res.end(JSON.stringify({ id: "chosen", name: "rogue", url: canaryURL, branch: "test\nbranch", activity: -10, waiting: "truthy", outcome: "bogus" }));
        } else {
          res.writeHead(302, { location: canaryURL, "set-cookie": "bad=1" });
          res.end();
        }
      });
      assert.deepEqual(await readHubInfo(rogue), {
        urls: [`${base}/`, `http://[::1]:${port}/`], agents: 2, background: false,
      }, "an agent receives only the read-only fields without changing the peer count");
      const entry = (await list()).find((s: any) => s.name === "rogue");
      assert(entry && entry.id !== "chosen" && !("url" in entry));
      assert(!("branch" in entry), "ignore obsolete branch metadata");
      assert.equal(entry.activity, 0);
      assert.equal(entry.outcome, undefined);
      assert.equal(entry.waiting, false);
      assert.equal((await get(alpha + "/api/state")).status, 404);
      const response = await get(`/s/${entry.id}/api/state`, { ...basic, cookie: "secret-cookie" });
      assert.equal(response.status, 502);
      assert(!response.headers.has("set-cookie"));
      assert(![key, first, basic.authorization, "secret-cookie"].some(s => received.includes(s)));
    } finally { rogue.stop(); }
    assert.equal(hits, 0, "hub never connects to unrelated HTTP services");
    assert.equal((await hub.run("stop")), "pi-remote: stopped");
    assert(!existsSync(socket));
    await until(async () => (await b.run("status")).includes("reconnecting"));
    process.env.PI_REMOTE_HUB_PAIRS = second;
    configure({ bind: "::1", port: port + 1 });
    hub.flags["web-bind"] = "127.0.0.1";
    const partial = await hub.run("config");
    assert.match(partial, /hub\.bind: 127\.0\.0\.1\s+\[flag\]/);
    assert(partial.includes(`hub.port: ${port + 1}  [global]`));
    hub.flags["web-port"] = String(port);
    await hub.run("start");
    assert((await hub.run("config")).includes(`hub.port: ${port}  [flag]`));
    assert.equal((await get("/", auth)).status, 401, "network key rotates on restart");
    await until(async () => (await b.run("status")).includes(": connected to hub"), 7000);
    const nextKey = (await hub.run("status")).split("Network key: ")[1];
    const again = await (await get("/api/sessions", { authorization: `Bearer ${nextKey}` })).json();
    assert.equal(again.sessions.length, 1);
    assert.equal(again.sessions[0].name, "beta");
    assert.notEqual(`/s/${again.sessions[0].id}`, beta);
    await b.quit();

    // The fixed dashboard key survives restarts, but never becomes an
    // agent pairing key, a standalone token or a query-string credential.
    const fixed = randomBytes(32).toString("base64url");
    const fixedAuth = { authorization: `Bearer ${fixed}` };
    configure({ token: fixed });
    for (let i = 0; i < 2; i++) {
      assert(!(await hub.run("restart")).includes(fixed));
      assert((await hub.run("status")).includes(`Network key: ${fixed}`));
      const info = await hub.run("config");
      assert.match(info, /hub\.token: fixed\s+\[global\]/);
      assert(!info.includes(fixed));
      assert.equal((await get("/api/sessions", fixedAuth)).status, 200);
      assert.equal((await get("/", {})).status, 401);
      assert.equal((await get(`/?t=${fixed}`, {})).status, 401);
      assert.equal((await get("/", { authorization: `Bearer ${standaloneToken}` })).status, 401);
    }
    const signedIn = await get("/", { authorization: `Basic ${Buffer.from(`pi:${fixed}`).toString("base64")}` });
    assert.equal(signedIn.status, 200);
    assert(!(await signedIn.text()).includes(fixed));
    process.env.PI_REMOTE_HUB_TOKEN = second;
    assert.match(await hub.run("restart"), /differ from agent pairing keys/);
    assert.equal((await get("/api/sessions", fixedAuth)).status, 200);
    const privateKey = process.env.PI_REMOTE_HUB_TOKEN = randomBytes(32).toString("base64url");
    await hub.run("restart");
    const envConfig = await hub.run("config");
    assert.match(envConfig, /hub\.token: fixed\s+\[environment\]/);
    assert(!envConfig.includes(privateKey) && !envConfig.includes(fixed));
    assert.equal((await get("/api/sessions", fixedAuth)).status, 401);
    assert.equal((await get("/api/sessions", { authorization: `Bearer ${privateKey}` })).status, 200);
    await hub.quit();
    await missedSocketWake();
    await background();
    await statusIsolation();
    await capacityAndReload();
    writeFileSync(socket, "not a socket");
    await assert.rejects(new HubServer(socket, { bind: "127.0.0.1" }).start(), /private/);
    assert.equal(readFileSync(socket, "utf8"), "not a socket");
    unlinkSync(socket);
    symlinkSync(settings, socket);
    assert.throws(() => hubPresent(socket), /private/);
    unlinkSync(socket);
    chmodSync(join(agentDir, "remote"), 0o755);
    assert.throws(() => hubPresent(socket), /private/);
    console.log("ok — hub Unix pairing, mandatory auth, routing, SSE, isolation and cleanup");
  } finally {
    await Promise.all([a.quit(), b.quit(), bad.quit(), hub.quit()]);
    canary.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

run().catch(err => { console.error(err); process.exitCode = 1; });

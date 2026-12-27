/** Exercise the packaged extension in an isolated real pi TUI. No model calls. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { manageHub } from "../extensions/background.ts";
import { checkHeaders, sseFrames } from "./http.ts";

const dir = mkdtempSync(join(tmpdir(), "pir-e2e-"));
const agent = join(dir, "agent");
const extensions = join(agent, "extensions");
const ready = join(dir, "session-ready");
const token = randomBytes(16).toString("hex");
const admin = randomBytes(32).toString("base64url");
const socket = join(agent, "remote/hub.sock");
const pi = process.env.PI || resolve("node_modules/.bin/pi");

// Do not reuse the user's tmux server, environment, pi home or credentials.
function tmux(...args: string[]) {
  return execFileSync("tmux", ["-f", "/dev/null", "-S", join(dir, "tmux.sock"), ...args], {
    env: { HOME: dir, PATH: process.env.PATH, LANG: "en_US.UTF-8", TERM: "xterm-256color", PI_REMOTE_HUB_ADMIN: admin },
    encoding: "utf8", stdio: "pipe", timeout: 5000,
  });
}
process.once("exit", () => {
  try { tmux("kill-server"); } catch { /* already stopped */ }
  rmSync(dir, { recursive: true, force: true });
});
// The worker outlives tmux. Stop it even on a failed assertion or interruption.
async function stopWorker() {
  if (existsSync(socket)) await manageHub(socket, admin, "stop");
}
process.once("SIGINT", () => void stopWorker().finally(() => process.exit(130)));
process.once("SIGTERM", () => void stopWorker().finally(() => process.exit(143)));

function fixture(port: number) {
  const env = { HOME: dir, PATH: process.env.PATH };
  // On releases inspect the supplied archive without rebuilding or modifying it.
  const tarball = process.env.PIR_TARBALL && resolve(process.env.PIR_TARBALL);
  const args = tarball ? ["--dry-run", "--ignore-scripts", tarball] : ["--pack-destination", dir];
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--offline", "--json", ...args], { env, encoding: "utf8" }));
  assert.equal(pack.name, "@georgiou/pi-remote");
  const files: string[] = pack.files.map((file: { path: string }) => file.path);
  for (const required of ["package.json", "LICENSE", "README.md", "CHANGELOG.md", "docs/UPGRADING.md", "web/index.html",
    "extensions/pi-remote.ts", "extensions/presentation.ts", "dist/hub-worker.js", "dist/package.json"]) {
    assert(files.includes(required), `missing from package: ${required}`);
  }
  const excluded = ["AGENTS.md", "Makefile", "extensions/hub-worker.ts", "dist/pi-remote.js", "dist/presentation.js"];
  for (const path of files) {
    assert(!excluded.includes(path) && !/^(test|scripts|\.github)\//.test(path), `unexpected package file: ${path}`);
  }
  // Match pi's managed npm layout and peer policy, without registry access or install hooks.
  const npm = join(agent, "npm");
  mkdirSync(npm, { recursive: true });
  writeFileSync(join(npm, "package.json"), JSON.stringify({ name: "pi-extensions", private: true }));
  execFileSync("npm", ["install", tarball || join(dir, pack.filename), "--offline", "--ignore-scripts",
    "--legacy-peer-deps", "--no-audit", "--no-fund"], { cwd: npm, env });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [`npm:${pack.name}@${pack.version}`] }));
  mkdirSync(extensions);
  mkdirSync(join(dir, ".pi"));
  writeFileSync(join(dir, ".pi/pi-remote.json"), JSON.stringify({ port, bind: "::1", token: "ignored-project-token" }));
  writeFileSync(join(extensions, "pi-remote.json"), JSON.stringify({
    bind: "127.0.0.1", token, hub: { autoStart: "never", bind: "127.0.0.1", port },
  }));
  writeFileSync(join(extensions, "pir-test.ts"), `
    import { writeFileSync } from "node:fs";
    export default pi => {
      // Registered commands run before input hooks. Swallow any stray prompt.
      pi.on("input", () => ({ action: "handled" }));
      pi.on("session_start", ({ reason }) => {
        if (pi.getCommands().some(c => c.name === "web" && c.source === "extension"))
          writeFileSync(${JSON.stringify(ready)}, reason);
      });
      pi.registerCommand("pir-prompt", { async handler(_, ctx) {
        await ctx.ui.confirm("private-data", "private-data");
      }});
      pi.registerCommand("pir-test", { handler() {
        pi.sendMessage({ customType: "hidden", content: "private-data", display: false });
        pi.sendMessage({ customType: "test-report", content: "**checks-passed**", details: { key: "private-data" }, display: true });
      }});
    };
  `);
}

async function until(label: string, check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 15_000;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(75);
  }
}

// Reserve a free port briefly to check project settings and actual listener shutdown.
function freePort(port: number) {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      assert(address && typeof address !== "string");
      server.close(() => resolve(address.port));
    });
  });
}

async function packagedHub(port: number) {
  tmux("send-keys", "/web hub start", "Enter");
  await until("packaged worker startup", () => tmux("capture-pane", "-p").includes("connected to background hub"));
  const { key } = await manageHub(socket, admin, "status");
  assert(key && key !== admin);
  const get = async (path: string, auth = true, view?: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: auth ? { authorization: `Bearer ${key}`, ...(view ? { "x-pi-remote-view": view } : {}) } : {}, signal: AbortSignal.timeout(3000),
    });
    assert.equal(res.status, auth ? 200 : 401, path);
    return res;
  };
  async function dashboard() {
    await (await get("/", false)).body?.cancel();
    assert((await (await get("/")).text()).includes("<body data-hub>"));
    let route: string | undefined;
    await until("paired pi session", async () => {
      const { sessions } = await (await get("/api/sessions")).json();
      route = sessions[0]?.id;
      return sessions.length === 1 && !!route;
    });
    const state = await (await get(`/s/${route}/api/state`)).json();
    assert(state.viewId);
    for (const name of ["changes", "stats"]) {
      const report = await (await get(`/s/${route}/api/${name}`, true, state.viewId)).json();
      assert.equal(report.viewId, state.viewId);
      assert.equal(report.total, 0);
    }
    return { route, view: state.viewId };
  }
  const before = await dashboard();
  tmux("send-keys", "/web hub restart", "Enter");
  await until("packaged worker replacement", () => tmux("capture-pane", "-p").includes("background hub restarted"));
  assert((await manageHub(socket, admin, "status")).key === key);
  assert.deepEqual(await dashboard(), before, "restart preserves the agent route and session");
  tmux("send-keys", "/web hub stop", "Enter");
  await until("worker shutdown", () => !existsSync(socket) && freePort(port).then(() => true, () => false));
  console.log("ok — npm worker startup, authenticated dashboard, pairing, restart and shutdown");
}

async function run() {
  const port = await freePort(Number(process.env.PORT ?? 0));
  const base = `http://127.0.0.1:${port}/api/`;
  fixture(port);
  tmux("new-session", "-d", "-x", "200", "-y", "50", "-c", dir, pi, "--agent-dir", agent, "--offline", "--approve", "--web");
  await until("pi startup and HTTP listener", async () => {
    if (!existsSync(ready)) return false;
    const denied = await fetch(base + "state", { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (!denied) return false;
    assert.equal(denied.status, 401);
    checkHeaders(denied.headers);
    await denied.body?.cancel();
    return true;
  });
  const headers = { "x-pi-remote-token": token, "content-type": "application/json" };
  let view: string;
  async function request(path: string, body?: object) {
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      headers: body ? { ...headers, "x-pi-remote-view": view } : headers,
    });
    assert.equal(res.status, path === "message" ? 202 : 200, path);
    return res.json();
  }
  const state = await request("state");
  view = state.viewId;
  assert.match(state.theme.accent, /^#[0-9a-f]{6}$/i);
  assert(["light", "dark"].includes(state.theme.appearance));
  console.log("ok — isolated package, project port and standalone authentication");

  // Keep the same stream for every action. The deadline covers pending reads too.
  const response = await fetch(base + "stream", { headers, signal: AbortSignal.timeout(45_000) });
  assert.equal(response.status, 200);
  checkHeaders(response.headers, true);
  const stream = sseFrames(response);
  let reports = 0;
  async function receive(type: string) {
    for (;;) {
      const { event, data } = await stream.next();
      const frame = JSON.stringify(data);
      assert(!frame.includes(token) && !frame.includes("private-data"), "private data on the stream");
      if (data.type === "custom") reports += data.entries.filter((e: { customType: string }) => e.customType === "test-report").length;
      if (event === "hello" || data.type === "session_changed") view = (data.snapshot ?? data).viewId;
      if (event === type || data.type === type) return data;
    }
  }
  try {
    assert.equal((await receive("hello")).viewId, state.viewId);
    for (const action of ["new", "reload"]) {
      tmux("send-keys", "/" + action, "Enter");
      assert.equal((await receive("session_changed")).reason, action);
    }
    const commands = async () => (await request("state")).commands.map((c: { name: string; source: string }) => `${c.source}:${c.name}`);
    const afterReload = await commands();
    assert(afterReload.includes("builtin:name") && afterReload.includes("extension:web"));
    const rename = await request("message", { text: "/name Browser test" });
    assert.equal(rename.sessionName, "Browser test");
    assert.equal((await receive("session_name")).name, rename.sessionName);
    const fresh = await request("session", { action: "new", confirmed: true });
    assert.equal((await receive("session_changed")).reason, "new");
    assert.equal(view, fresh.viewId);
    console.log("ok — /new, /reload, browser rename and new session on one stream");

    const registered = await commands();
    assert(registered.includes("extension:pir-test") && registered.includes("extension:web"));
    assert((await request("message", { text: "/pir-test" })).command);
    const report = (await receive("custom")).entries[0];
    assert.equal(report.content, "**checks-passed**");
    assert.deepEqual(report.markdown, [["p", [["strong", ["checks-passed"]]]]]);
    assert(registered.includes("extension:pir-prompt"));
    tmux("send-keys", "/pir-prompt", "Enter");
    assert.deepEqual(await receive("waiting"), { type: "waiting", waiting: true });
    const waiting = await request("state");
    assert(waiting.waiting && !JSON.stringify(waiting).includes("private-data"));
    tmux("send-keys", "Escape");
    assert.deepEqual(await receive("waiting"), { type: "waiting", waiting: false });
    assert((await request("message", { text: "/web status" })).command);
    assert.equal((await receive("command")).text, "/web status");
    assert.deepEqual((await receive("web_status")).urls, [{ base: `http://localhost:${port}` }]);
    await until("terminal status", () => tmux("capture-pane", "-p").includes("pi-remote: running"));
    assert.equal(reports, 1);
    console.log("ok — displayed extension message, hidden data and token-free browser status");
    assert((await request("message", { text: "/web stop" })).command);
  } finally { await stream.cancel(); }

  await until("listener shutdown", () => freePort(port).then(() => true, () => false));
  rmSync(ready);
  tmux("send-keys", "/new", "Enter");
  await until("new session after stop", () => existsSync(ready) && readFileSync(ready, "utf8") === "new");
  tmux("send-keys", "/web status", "Enter");
  await until("stopped status", () => tmux("capture-pane", "-p").includes("pi-remote: not running"));
  console.log("ok — /web stop stays stopped across /new");
  await packagedHub(port);
}

run().finally(stopWorker).catch(err => { console.error(err); process.exitCode = 1; });

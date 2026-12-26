/** Exercise the packaged extension in an isolated real pi TUI. No model calls. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkHeaders, sseFrames } from "./http.ts";

const dir = mkdtempSync(join(tmpdir(), "pir-e2e-"));
const agent = join(dir, "agent");
const extensions = join(agent, "extensions");
const ready = join(dir, "session-ready");
const token = randomBytes(16).toString("hex");
const pi = process.env.PI || resolve("node_modules/.bin/pi");

// Do not reuse the user's tmux server, environment, pi home or credentials.
function tmux(...args: string[]) {
  return execFileSync("tmux", ["-f", "/dev/null", "-S", join(dir, "tmux.sock"), ...args], {
    env: { HOME: dir, PATH: process.env.PATH, LANG: "en_US.UTF-8", TERM: "xterm-256color" },
    encoding: "utf8", stdio: "pipe", timeout: 5000,
  });
}
process.once("exit", () => {
  try { tmux("kill-server"); } catch { /* already stopped */ }
  rmSync(dir, { recursive: true, force: true });
});
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));

function fixture(port: number) {
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], { encoding: "utf8" }));
  const files: string[] = pack.files.map((file: { path: string }) => file.path);
  for (const required of ["package.json", "LICENSE", "README.md", "docs/UPGRADING.md", "web/index.html", "extensions/hub-worker.ts"]) {
    assert(files.includes(required), `missing from package: ${required}`);
  }
  for (const path of files) {
    assert(!/^(test\/|\.github\/|AGENTS\.md$|Makefile$)/.test(path), `unexpected package file: ${path}`);
    cpSync(path, join(extensions, "pi-remote", path));
  }
  mkdirSync(join(dir, ".pi"));
  writeFileSync(join(dir, ".pi/pi-remote.json"), JSON.stringify({ port, bind: "::1", token: "ignored-project-token" }));
  writeFileSync(join(extensions, "pi-remote.json"), JSON.stringify({ bind: "127.0.0.1", token, hub: { autoStart: "never" } }));
  writeFileSync(join(extensions, "pir-test.ts"), `
    import { writeFileSync } from "node:fs";
    export default pi => {
      // Registered commands run before input hooks. Swallow any stray prompt.
      pi.on("input", () => ({ action: "handled" }));
      pi.on("session_start", ({ reason }) => {
        if (pi.getCommands().some(c => c.name === "web" && c.source === "extension"))
          writeFileSync(${JSON.stringify(ready)}, reason);
      });
      pi.registerCommand("pir-test", { handler() {
        pi.sendMessage({ customType: "hidden", content: "private-data", display: false });
        pi.sendMessage({ customType: "test-report", content: "checks-passed", details: { key: "private-data" }, display: true });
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
    assert.equal((await receive("custom")).entries[0].content, "checks-passed");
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
}

run().catch(err => { console.error(err); process.exitCode = 1; });

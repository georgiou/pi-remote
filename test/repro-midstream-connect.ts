/**
 * Regression test: a web client that connects WHILE an assistant message is
 * streaming must receive that (current) message, including its already-
 * streamed prefix — and a reconnecting/second client must see it too.
 *
 * (Before the fix: the in-flight message was invisible — snapshots only
 * contain messages committed at message_end, message_start is a fire-once
 * broadcast, and the client drops deltas for a message whose start it never
 * saw. The message appeared only after the NEXT message started.)
 *
 * Runs the REAL pi-remote extension (fake `pi`), the REAL RemoteServer, and
 * the REAL web/index.html client script (in a minimal DOM stub), over real
 * HTTP. The fake bridge commits messages at message_end, like pi does.
 *
 * Run from the repo root:
 *   npx jiti test/repro-midstream-connect.ts
 * Exits 0 on success, 1 on failure.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import piRemote from "../extensions/pi-remote.ts";

const PORT = 45777;
const A_TEXT = "This is the current in-flight message.";
const B_TEXT = "This is the NEXT message.";

// ------------------------------------------------------- fakes (pi side)

const notified: string[] = [];
let idle = true;
let sessionId = "sid-repro";

/** Committed session entries — grows as messages end (pi appends at message_end). */
const entries: any[] = [
  {
    type: "message",
    id: "e1",
    parentId: null,
    timestamp: "2026-08-21T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
  },
  {
    type: "message",
    id: "e2",
    parentId: "e1",
    timestamp: "2026-08-21T10:00:01.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "hi there" }], timestamp: 2 },
  },
];

// No real settings or credentials: use an isolated agent directory and project.
const PROJECT = mkdtempSync(join(tmpdir(), "pi-remote-repro-"));
process.on("exit", () => rmSync(PROJECT, { recursive: true, force: true }));
const agentDir = join(PROJECT, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
const TOKEN = "reprotoken123456";
mkdirSync(join(agentDir, "extensions"), { recursive: true });
writeFileSync(join(agentDir, "extensions", "pi-remote.json"), JSON.stringify({ token: TOKEN, bind: "127.0.0.1" }));
mkdirSync(join(PROJECT, ".pi"));
writeFileSync(join(PROJECT, ".pi", "pi-remote.json"), JSON.stringify({ port: PORT, token: "ignored-token", bind: "::1" }));

const statuses: string[] = [];
const bridgeCtx: any = {
  cwd: PROJECT,
  model: { provider: "fake", id: "repro" },
  thinkingLevel: "off",
  isProjectTrusted: () => true,
  isIdle: () => idle,
  abort: () => {},
  getContextUsage: () => ({ tokens: 1 }),
  ui: { notify: (m: string) => notified.push(m), setStatus: (_k: string, v: string) => statuses.push(v) },
  sessionManager: {
    getSessionId: () => sessionId,
    getSessionFile: () => "/tmp/sid-repro.jsonl",
    getBranch: () => entries,
  },
};

const handlers: Record<string, (e: any, ctx: any) => void> = {};
const flags: Record<string, unknown> = {};
let webCommand: (args: string, ctx: any) => Promise<void>;
const fakePi = {
  registerFlag: (n: string, d: any) => {
    flags[n] = d.default;
  },
  registerCommand: (_name: string, cmd: any) => { webCommand = cmd.handler; },
  on: (name: string, h: any) => {
    handlers[name] = h;
    return () => { delete handlers[name]; };
  },
  getCommands: () => [],
  getFlag: (n: string) => flags[n],
  getSessionName: () => "repro",
  sendUserMessage: () => {},
} as any;
piRemote(fakePi);
// Bare --web must honor the project port without taking its bind/token.
flags.web = true;

/**
 * Fire an agent event through the real extension bridge, then persist it to
 * the fake session — mirroring pi's order (extension emit, then
 * sessionManager.appendMessage at message_end).
 */
function emit(name: string, event: any): void {
  handlers[name](event, bridgeCtx);
  if (name === "message_end" && event.message && event.message.role !== "custom") {
    entries.push({
      type: "message",
      id: `e${entries.length + 1}`,
      parentId: null,
      timestamp: "t",
      message: event.message,
    });
  }
}

// ------------------------------------------------------- fakes (web side)

function deepText(n: any): string {
  if (n == null) return "";
  if (typeof n === "string") return n;
  if (n.__text) return n.__text; // text node
  return (n.ownText ?? "") + (n.children ?? []).map(deepText).join("");
}

class FakeEl {
  children: any[] = [];
  ownText = "";
  style: any = {};
  hidden = false;
  disabled = false;
  open = false;
  value = "";
  title = "";
  placeholder = "";
  // Simulate a tall message so checking atBottom *after* append would fail.
  get scrollHeight() { return this.children.length * 200; }
  scrollTop = 0;
  clientHeight = 0;
  classList: any;
  constructor() {
    const set = new Set<string>();
    this.classList = {
      add: (...c: string[]) => c.forEach((x) => set.add(x)),
      remove: (...c: string[]) => c.forEach((x) => set.delete(x)),
      toggle: (c: string, force?: boolean) => {
        if (force ?? !set.has(c)) set.add(c);
        else set.delete(c);
      },
      contains: (c: string) => set.has(c),
    };
  }
  appendChild(c: any) {
    this.children.push(c);
    return c;
  }
  listeners: Record<string, (event?: any) => void | Promise<void>> = {};
  addEventListener(name: string, fn: (event?: any) => void | Promise<void>) { this.listeners[name] = fn; }
  focus() {}
  get textContent() {
    return deepText(this);
  }
  set textContent(v: string) {
    this.ownText = String(v);
    this.children = [];
  }
}

/** Minimal SSE client over fetch (this Node build has no global EventSource). */
class SSEClient {
  onopen: any;
  onerror: any;
  private l: Record<string, Function[]> = {};
  private ac = new AbortController();
  closed = false;
  constructor(url: string, base: string) {
    void this.run(url, base);
  }
  private async run(url: string, base: string) {
    try {
      const res = await fetch(new URL(url, base).href, { signal: this.ac.signal });
      this.onopen?.();
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let event = "message";
          const data: string[] = [];
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }
          if (data.length) for (const fn of this.l[event] ?? []) fn({ data: data.join("\n") });
        }
      }
      if (!this.closed) this.onerror?.(new Error("stream closed"));
    } catch (e) {
      if (!this.closed) this.onerror?.(e);
    }
  }
  addEventListener(t: string, fn: Function) {
    (this.l[t] ??= []).push(fn);
  }
  close() {
    this.closed = true;
    this.ac.abort();
  }
}

/** Boot one web client (the real web/index.html script) in a fresh DOM. */
function makeClient(token: string, base: string, html: string) {
  const byId: Record<string, FakeEl> = {};
  for (const id of [
    "transcript", "input", "btn-send", "btn-queue", "btn-abort", "btn-stop",
    "toast", "overlay", "token-input", "token-go", "meta", "status-dot", "connection", "cmd-list", "btn-restore",
  ]) {
    byId[id] = new FakeEl();
  }
  const sandbox: any = {
    document: {
      getElementById: (id: string) => byId[id],
      createElement: () => new FakeEl(),
      createTextNode: (t: string) => ({ __text: t }),
    },
    location: { search: `?t=${token}`, pathname: "/", hash: "" },
    history: { replaceState: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    fetch: (p: string, o?: any) => fetch(new URL(p, base).href, o),
    // Must be a real constructor (client script is strict-mode `new EventSource(...)`).
    EventSource: class extends SSEClient {
      constructor(url: string) {
        super(url, base);
      }
    },
    requestAnimationFrame: (fn: Function) => setTimeout(fn, 16),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    URLSearchParams,
    URL,
  };
  vm.createContext(sandbox);
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], sandbox, { filename: "web-client.js" });
  const transcript = () => deepText(byId.transcript);
  const close = () => vm.runInContext("stopped = true; es?.close()", sandbox);
  return { transcript, close, byId, sandbox };
}

// ------------------------------------------------------------------ steps

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitForText(fn: () => string, needle: string, ms: number, what: string): Promise<void> {
  const t0 = Date.now();
  while (!fn().includes(needle) && Date.now() - t0 < ms) await sleep(10);
  assert.ok(fn().includes(needle), `${what} — transcript:\n${fn()}`);
}

async function checkComposer(c: ReturnType<typeof makeClient>, view: string) {
  const { byId, sandbox } = c;
  const input = byId.input;
  const type = (text: string) => { input.value = text; input.listeners.input(); };
  const realFetch = sandbox.fetch;
  const posts: any[] = [];
  let finish!: (response: Response) => void;
  sandbox.fetch = (_: string, options: any) => {
    posts.push(options);
    return new Promise<Response>((resolve) => { finish = resolve; });
  };
  type("first");
  const sent = byId["btn-send"].listeners.click();
  vm.runInContext('setBusy(false); setBusy(true)', sandbox);
  input.listeners.keydown({ key: "Enter", preventDefault() {} });
  byId["btn-queue"].listeners.click();
  assert.equal(posts.length, 1, "Enter and follow-up share the pending send guard");
  assert.equal(posts[0].headers["x-pi-remote-view"], view);
  assert.ok(byId["btn-send"].disabled && byId["btn-queue"].disabled && !input.disabled);
  type("next draft");
  finish(new Response("{}", { status: 202 }));
  await sent;
  assert.equal(input.value, "next draft", "late response cannot erase edits");
  const queued = byId["btn-queue"].listeners.click();
  finish(new Response("{}", { status: 202 }));
  await queued;
  assert.equal(input.value, "", "unchanged draft clears on success");
  type("not sent");
  const stale = byId["btn-send"].listeners.click();
  finish(new Response("{}", { status: 412 }));
  await stale;
  assert.equal(input.value, "not sent");
  assert.match(byId.toast.textContent, /branch changed/);
  const abort = byId["btn-abort"].listeners.click();
  assert.equal(posts.at(-1).headers["x-pi-remote-view"], view);
  finish(new Response("{}", { status: 412 }));
  await abort;
  sandbox.fetch = realFetch;
}

async function replaceSession(reason: string) {
  await handlers.session_shutdown({ reason }, bridgeCtx);
  assert.equal(handlers.message_start, undefined);
  piRemote(fakePi);
  flags.web = true;
  await handlers.session_start({ reason }, bridgeCtx);
}

async function main() {
  // 1. Start the server through the real extension lifecycle (--web flag).
  await handlers["session_start"]({ reason: "startup" }, bridgeCtx);
  const started = notified.find((n) => n.includes("pi-remote started"));
  assert.ok(started, "server did not start: " + notified.join(" | "));
  // One short start note (port, no URL) — and NO persistent status-bar entry.
  assert.ok(!started!.includes("http://"), "start note must not print the URL: " + started);
  assert.deepEqual(statuses, [], "no status-bar entry while running");
  assert.ok(started.includes(`:${PORT}`), "bare --web should honor project port");
  assert.equal(handlers.tool_execution_update, undefined, "partial tool results cannot reach the wire");
  await webCommand("bind invalid", bridgeCtx);
  assert.match(notified.at(-1)!, /bind must be/, "invalid bind is handled without stopping pi");
  const base = `http://localhost:${PORT}`;
  const state = async () =>
    (await fetch(`${base}/api/state`, { headers: { "x-pi-remote-token": TOKEN } })).json();
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try {
      await state();
      up = true;
    } catch {
      await sleep(50);
    }
  }
  assert.ok(up, "server never came up");
  console.log("[repro] server up");

  const html = readFileSync(resolve(__dirname, "../web/index.html"), "utf8");

  // 2. Agent starts streaming assistant message A — BEFORE any client connects.
  idle = false;
  emit("message_start", { type: "message_start", message: { role: "assistant", content: [], timestamp: 3 } });
  emit("message_update", {
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "This" }], timestamp: 3 },
    assistantMessageEvent: { type: "text_delta", delta: "This" },
  });
  console.log("[repro] A streaming (no clients yet)");

  // 3. Client #1 loads the page mid-A.
  const c1 = makeClient(TOKEN, base, html);
  assert.ok(c1.byId["btn-send"].disabled && c1.byId.input.disabled, "wait for hello before enabling input");
  await waitForText(c1.transcript, "hi there", 5000, "c1 initial snapshot");
  await waitForText(c1.transcript, "This", 2000, "c1 in-flight A prefix");
  {
    const st: any = await state();
    const last = st.entries[st.entries.length - 1];
    assert.equal(last.kind, "message", "in-flight A appended to snapshot");
    assert.equal(last.streaming, true, "in-flight entry flagged streaming");
    assert.equal(last.message.content[0].text, "This");
    console.log("[repro] c1 sees in-flight A (snapshot) — ok");
  }

  // 4. A keeps streaming, then ends.
  emit("message_update", {
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "This is the current" }], timestamp: 3 },
    assistantMessageEvent: { type: "text_delta", delta: " is the current" },
  });
  emit("message_update", {
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: A_TEXT }], timestamp: 3 },
    assistantMessageEvent: { type: "text_delta", delta: " in-flight message." },
  });
  emit("message_end", {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: A_TEXT }], timestamp: 3 },
  });
  await waitForText(c1.transcript, A_TEXT, 2000, "c1 final A");
  {
    const st: any = await state();
    assert.ok(!st.entries.some((e: any) => e.streaming), "no streaming entry after A committed");
    assert.ok(
      st.entries.some((e: any) => e.kind === "message" && !e.streaming && JSON.stringify(e.message).includes(A_TEXT)),
      "A committed in snapshot",
    );
    console.log("[repro] c1 received the full current message A — ok");
  }

  // 5. B starts streaming; client #2 connects mid-B (reconnect / second tab).
  emit("message_start", { type: "message_start", message: { role: "assistant", content: [], timestamp: 4 } });
  emit("message_update", {
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "This is the" }], timestamp: 4 },
    assistantMessageEvent: { type: "text_delta", delta: "This is the" },
  });
  const c2 = makeClient(TOKEN, base, html);
  await waitForText(c2.transcript, "hi there", 5000, "c2 initial snapshot");
  await waitForText(c2.transcript, A_TEXT, 2000, "c2 history contains A");
  await waitForText(c2.transcript, "This is the", 2000, "c2 in-flight B prefix");
  {
    const st: any = await state();
    const last = st.entries[st.entries.length - 1];
    assert.equal(last.streaming, true, "in-flight B in snapshot");
    assert.equal(last.message.content[0].text, "This is the");
    console.log("[repro] c2 (connected mid-B) sees in-flight B + committed A — ok");
  }

  // 6. B finishes. Both clients must end up with the full text.
  emit("message_update", {
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: B_TEXT }], timestamp: 4 },
    assistantMessageEvent: { type: "text_delta", delta: " NEXT message." },
  });
  emit("message_end", {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: B_TEXT }], timestamp: 4 },
  });
  await waitForText(c1.transcript, B_TEXT, 2000, "c1 final B");
  await waitForText(c2.transcript, B_TEXT, 2000, "c2 final B");
  console.log("[repro] both clients have the full transcript — ok");

  // If /web starts mid-run, the first observed partial includes the delta.
  // The final payload may differ from streamed text or arrive on its own.
  emit("message_update", {
    message: { role: "assistant", content: [{ type: "text", text: "prefix plus delta" }] },
    assistantMessageEvent: { type: "text_delta", delta: "delta" },
  });
  await waitForText(c1.transcript, "prefix plus delta", 2000, "partial without start");
  assert.ok(!c1.transcript().includes("deltadelta"));
  emit("message_end", { message: { role: "assistant", content: [
    { type: "thinking", thinking: "final thoughts" }, { type: "text", text: "corrected final" },
  ] } });
  await waitForText(c1.transcript, "corrected final", 2000, "canonical final message");
  assert.match(c1.transcript(), /final thoughts/);
  assert.ok(!c1.transcript().includes("prefix plus delta"));
  emit("message_end", { message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Model unavailable" } });
  await waitForText(c1.transcript, "Error: Model unavailable", 2000, "error without start");
  const transcript = c1.byId.transcript;
  assert.equal(transcript.scrollTop, transcript.scrollHeight, "follow tall messages from the bottom");
  transcript.scrollTop = 0;
  emit("message_start", { message: { role: "assistant", content: [] } });
  emit("message_end", { message: { role: "assistant", content: [], stopReason: "aborted" } });
  await waitForText(c1.transcript, "Aborted", 2000, "aborted response");
  assert.equal(transcript.scrollTop, 0, "don't pull a reader down from history");

  // 7. Metadata deltas compose, even when they arrive separately.
  emit("model_select", { model: { provider: "new", id: "model" } });
  emit("thinking_level_select", { level: "high" });
  emit("session_info_changed", { name: "renamed" });
  await waitForText(() => c1.byId.meta.textContent, "renamed", 2000, "metadata updated");
  assert.match(c1.byId.meta.textContent, /renamed.*new\/model.*thinking:high/);

  // A client connected after tool_start still gets exactly one result block.
  const result = { role: "toolResult", toolCallId: "late", toolName: "read", content: "late result" };
  emit("message_start", { message: result });
  emit("message_end", { message: result });
  await waitForText(c1.transcript, "late result", 2000, "missed tool_start");
  assert.equal(c1.transcript().split("late result").length, 2);

  // Bound the renderer test so a regression can't hang the test process.
  vm.runInContext('renderMarkdown(document.getElementById("toast"), "# Header\\r\\nBody")', c1.sandbox, { timeout: 100 });
  assert.match(c1.byId.toast.textContent, /Header.*Body/);
  const realFetch = c1.sandbox.fetch;
  c1.sandbox.fetch = async () => new Response(null, { status: 503 });
  await c1.byId["btn-stop"].listeners.click();
  assert.match(c1.byId.toast.textContent, /Stop failed/);
  assert.equal(c1.byId["btn-stop"].disabled, false);
  assert.equal(c1.byId.input.disabled, false);
  c1.sandbox.fetch = realFetch;

  await checkComposer(c1, (await state() as any).viewId);

  // 8. /tree replaces the entire branch; /reload hands the live SSE clients
  // to another factory without leaving old handlers or a stale context.
  entries.splice(0, entries.length, { type: "message", message: { role: "user", content: "other branch" } });
  emit("session_tree", {});
  await waitForText(c1.transcript, "other branch", 2000, "branch changed");
  assert.ok(!c1.transcript().includes(A_TEXT));
  assert.equal(c1.byId.input.value, "", "a draft can't follow a branch switch");
  assert.equal(c1.byId["btn-restore"].hidden, false);
  c1.byId["btn-restore"].listeners.click();
  assert.equal(c1.byId.input.value, "not sent");
  await replaceSession("reload");
  emit("message_start", { message: { role: "user", content: "after reload" } });
  await waitForText(c2.transcript, "after reload", 2000, "rebound SSE client");
  await waitForText(c1.transcript, "after reload", 2000, "reloaded view");
  assert.equal(c1.byId.input.value, "not sent", "same session reload preserves edits");
  sessionId = "new-session";
  entries[0].message.content = "new session transcript";
  await replaceSession("new");
  await waitForText(c1.transcript, "new session transcript", 2000, "session changed");
  assert.equal(c1.byId.input.value, "");
  assert.equal(c1.byId["btn-restore"].hidden, true, "other session cannot access previous draft");
  sessionId = "sid-repro";
  entries[0].message.content = "original session transcript";
  await replaceSession("resume");
  await waitForText(c1.transcript, "original session transcript", 2000, "session resumed");
  c1.byId["btn-restore"].listeners.click();
  assert.equal(c1.byId.input.value, "not sent");

  const disconnect = vm.runInContext("es.onerror()", c2.sandbox);
  for (const id of ["input", "btn-send", "btn-queue", "btn-abort", "btn-stop"]) {
    assert.equal(c2.byId[id].disabled, true, `${id} must disable immediately on disconnect`);
  }
  c2.close();
  await disconnect;
  await c1.byId["btn-stop"].listeners.click();
  assert.equal(c1.byId["btn-stop"].disabled, true);
  await sleep(300);
  assert.equal(handlers.message_start, undefined, "HTTP stop removes event listeners");
  await replaceSession("new");
  assert.equal(handlers.message_start, undefined, "--web stays off after HTTP stop");
  await webCommand("start", bridgeCtx);
  assert.ok(handlers.message_start);
  await webCommand("stop", bridgeCtx);
  await replaceSession("reload");
  assert.equal(handlers.message_start, undefined, "--web stays off after command stop");
  console.log("\n[repro] PASS — stream, errors, scroll, composer, drafts, disconnect, handoff and stop");
  process.exit(0);
}

main().catch((e) => {
  console.error("\n[repro] FAIL:", e?.message ?? e);
  process.exit(1);
});

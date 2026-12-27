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
let sessionName = "repro";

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
delete process.env.PI_REMOTE_HUB_PAIR;
writeFileSync(join(agentDir, "extensions", "pi-remote.json"), JSON.stringify({ token: TOKEN, bind: "127.0.0.1", hub: { autoStart: "never" } }));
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
  getContextUsage: () => ({ tokens: idle ? 50 : 25, contextWindow: 100, percent: idle ? 50 : 25 }),
  ui: { notify: (m: string) => notified.push(m), setStatus: (_k: string, v: string) => statuses.push(v) },
  sessionManager: {
    getSessionId: () => sessionId,
    getSessionFile: () => "/tmp/sid-repro.jsonl",
    getBranch: () => entries,
    getLeafEntry: () => entries.at(-1),
    getEntry: (id: string) => entries.find((e) => e.id === id),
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
  getCommands: () => [{ name: "web", source: "extension" }],
  getFlag: (n: string) => flags[n],
  getSessionName: () => sessionName,
  setSessionName: (name: string) => { sessionName = name; emit("session_info_changed", { name }); },
  sendUserMessage: (text: string, opts: any) => {
    assert.equal(text, "/web --session");
    assert.equal(opts.expandPromptTemplates, true);
    // Session actions are only on the command context, never the startup ctx.
    void webCommand("--session", {
      ...bridgeCtx,
      async newSession() {
        sessionId = "web-new";
        entries.length = 0;
        await replaceSession("new");
        return { cancelled: false };
      },
      async fork(entryId: string) {
        const index = entries.findIndex((e) => e.id === entryId);
        assert.ok(index >= 0);
        entries.splice(index);
        sessionId = "web-fork";
        await replaceSession("fork");
        return { cancelled: false };
      },
    });
  },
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
      parentId: entries.at(-1)?.id ?? null,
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
  checked = false;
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
  parent?: FakeEl;
  className = "";
  closest(selector: string): FakeEl | undefined {
    return this.className.split(" ").includes(selector.slice(1)) ? this : this.parent?.closest(selector);
  }
  querySelector(selector: string) { return this.children.find((e) => e.className === selector.slice(1)); }
  querySelectorAll(selector: string): FakeEl[] {
    assert.equal(selector, "button.fork");
    return this.children.flatMap((e) => e instanceof FakeEl ? e.className === "fork" ? [e] : e.querySelectorAll(selector) : []);
  }
  appendChild(c: any) {
    if (c instanceof FakeEl) c.parent = this;
    this.children.push(c);
    return c;
  }
  insertBefore(fragment: FakeEl, before: FakeEl | null) {
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, ...fragment.children);
  }
  listeners: Record<string, (event?: any) => void | Promise<void>> = {};
  addEventListener(name: string, fn: (event?: any) => void | Promise<void>) { this.listeners[name] = fn; }
  focus() {}
  select() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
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
  frames: string[] = [];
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
          this.frames.push(frame);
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
function makeClient(token: string, base: string, html: string, name = "") {
  const byId: Record<string, FakeEl> = {};
  for (const id of [
    "transcript", "input", "btn-send", "btn-queue", "btn-abort", "btn-stop", "btn-fork", "more", "more-actions", "hide-thinking", "hide-tools",
    "toast", "overlay", "token-input", "token-go", "meta", "status-dot", "connection", "cmd-list", "btn-restore",
    "btn-latest", "working", "copy-dialog", "copy-text", "switcher", "theme",
    "report", "report-body", "report-title", "report-refresh", "btn-stats", "btn-changes",
    "clients", "client-count", "client-list", "btn-older", "context-usage", "fleet", "fleet-rows", "fleet-count", "fleet-names", "fleet-toggle",
    "btn-model", "model-name", "thinking-level", "model-picker", "model-search", "model-select", "model-id",
    "thinking-select", "model-apply", "model-cancel", "model-note", "btn-rename", "btn-new", "cwd",
    "session-dialog", "session-title", "session-hint", "name-field", "session-name", "fork-field", "fork-select",
    "fork-preview", "session-note", "session-cancel", "session-confirm",
  ]) {
    byId[id] = new FakeEl();
  }
  const sandbox: any = {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    document: {
      documentElement: { classList: new FakeEl().classList, style: { setProperty() {} } },
      addEventListener: (event: string, fn: Function) => { sandbox[event] = fn; },
      getElementById: (id: string) => byId[id],
      createElement: () => new FakeEl(),
      createDocumentFragment: () => new FakeEl(),
      createTextNode: (t: string) => ({ __text: t }),
    },
    location: { search: `?t=${token}` + (name ? `&name=${encodeURIComponent(name)}` : ""), pathname: "/", hash: "" },
    history: { replaceState: (_: unknown, _title: string, url: string) => { sandbox.cleanedUrl = url; } },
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
    AbortSignal,
    AbortController,
    URLSearchParams,
    URL,
  };
  vm.createContext(sandbox);
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], sandbox, { filename: "web-client.js" });
  const transcript = () => deepText(byId.transcript);
  return { transcript, byId, sandbox };
}

// ------------------------------------------------------------------ steps

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitForText(fn: () => string, needle: string, ms: number, what: string): Promise<void> {
  const t0 = Date.now();
  while (!fn().includes(needle) && Date.now() - t0 < ms) await sleep(10);
  assert.ok(fn().includes(needle), `${what} — transcript:\n${fn()}`);
}

async function checkModelPicker(c1: ReturnType<typeof makeClient>, c2: ReturnType<typeof makeClient>) {
  const ui = c1.byId;
  const open = ui["btn-model"], dialog = ui["model-picker"], apply = ui["model-apply"];
  const models = ui["model-select"], levels = ui["thinking-select"];
  assert.ok(open.disabled, "no model edits mid-turn");
  const target = { provider: "local", id: "test/think", reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, xhigh: "extra" } };
  bridgeCtx.scopedModels = [{ model: bridgeCtx.model }, { model: target, thinkingLevel: "high" }];
  fakePi.setModel = async (model: any) => {
    bridgeCtx.model = model;
    emit("model_select", { model });
    return true;
  };
  fakePi.setThinkingLevel = (level: string) => {
    bridgeCtx.thinkingLevel = level;
    emit("thinking_level_select", { level });
  };
  idle = true;
  emit("agent_settled", {});
  for (const c of [c1, c2]) {
    await waitForText(() => String(c.byId["btn-model"].disabled), "false", 2000, "idle picker");
    assert.equal(c.byId["context-usage"].textContent, "Context 50.0% · 50 / 100 tokens");
    await c.byId["btn-model"].listeners.click();
  }
  assert.ok(dialog.open && apply.disabled && levels.disabled);
  assert.equal(models.value, "0");
  assert.equal(levels.value, "off");
  models.value = "1";
  models.listeners.change();
  assert.deepEqual(levels.children.map((el) => el.value), ["low", "medium", "high", "xhigh"]);
  assert.equal(levels.value, "high");
  assert.ok(!levels.disabled && !apply.disabled);
  levels.value = "xhigh";
  levels.listeners.change();
  const before = c1.transcript();
  const save = apply.listeners.click();
  assert.ok(apply.disabled, "no duplicate model submissions");
  await save;
  for (const c of [c1, c2]) {
    await waitForText(() => c.byId["thinking-level"].textContent, "xhigh", 2000, "model and level reach both tabs");
    assert.equal(c.byId["model-name"].textContent, "local/test/think");
    assert.ok(!c.byId["model-picker"].open, "another tab's edit invalidates an open picker");
  }
  assert.equal(c1.transcript(), before, "model changes aren't prompts");
  await open.listeners.click();
  assert.ok(apply.disabled && levels.value === "xhigh");
  levels.value = "low";
  levels.listeners.change();
  await apply.listeners.click();
  await waitForText(() => c2.byId["thinking-level"].textContent, "low", 2000, "level-only edit");
  // Even a request that ignores abort must not repopulate the closed picker.
  const fetch = c1.sandbox.fetch;
  let finish!: (r: Response) => void;
  c1.sandbox.fetch = () => new Promise<Response>((ok) => { finish = ok; });
  const pending = open.listeners.click();
  idle = false;
  emit("agent_start", {});
  await waitForText(() => String(open.disabled), "true", 2000, "run closes picker");
  finish(Response.json({ models: [] }));
  await pending;
  c1.sandbox.fetch = fetch;
  assert.ok(!dialog.open && !models.children.length);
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
  const queued = input.listeners.keydown({ key: "Enter", ctrlKey: true, preventDefault() {} });
  assert.equal(JSON.parse(posts.at(-1).body).mode, "followUp");
  finish(new Response("{}", { status: 202 }));
  await queued;
  assert.equal(input.value, "", "unchanged draft clears on success");
  assert.equal((byId["btn-send"] as any).ariaLabel, "Stop generation");
  const stop = byId["btn-send"].listeners.click();
  assert.ok(byId["btn-abort"].disabled);
  finish(new Response("{}"));
  await stop;
  type("not sent");
  assert.equal((byId["btn-send"] as any).ariaLabel, "Steer");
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

/** Disconnect the real second tab, then drive retries without wall-clock delays. */
async function checkReconnect({ sandbox, byId }: ReturnType<typeof makeClient>) {
  let status = 429;
  sandbox.fetch = (path: string, opts: RequestInit) => {
    assert.equal(path, "/api/stream");
    assert.equal(opts.method, "HEAD");
    return Promise.resolve(new Response(null, { status }));
  };
  const timers: { fn: () => void; ms: number }[] = [];
  sandbox.setTimeout = (fn: () => void, ms: number) => timers.push({ fn, ms });
  sandbox.EventSource = class {
    constructor(url: string) { assert.equal(new URL(url, "http://localhost").searchParams.get("name"), "My phone"); }
    addEventListener(event: string, handler: Function) { if (event === "hello") sandbox.hello = handler; }
    close() {}
  };
  vm.runInContext("Math.random = () => 0.5", sandbox);
  const fail = () => vm.runInContext("es.onerror()", sandbox);
  for (const delay of [1500, 3000, 6000, 12000, 22500, 22500]) {
    const probe = fail();
    for (const id of ["input", "btn-send", "btn-queue", "btn-abort", "btn-stop", "btn-model"]) {
      assert.equal(byId[id].disabled, true, `${id} must disable immediately on disconnect`);
    }
    assert.ok(byId.clients.hidden, "don't show a stale client count");
    await probe;
    assert.match(byId.connection.textContent, status === 429 ? /Full/ : /reconnecting/);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, delay, "jittered exponential retry with a capped window");
    timers.shift()!.fn();
    assert.ok(byId.input.disabled, "opening the socket alone does not restore controls");
    status = 503;
  }
  vm.runInContext("hello({data: JSON.stringify(metaState)}); Math.random = () => 0", sandbox);
  assert.ok(!byId.input.disabled && byId.connection.hidden);
  await fail();
  assert.equal(timers[0].ms, 1000, "a rendered hello resets backoff");
  timers.shift()!.fn();
  status = 401;
  await fail();
  assert.equal(timers.length, 0, "bad credentials stop retries");
  assert.ok(!byId.overlay.hidden && byId.input.disabled);
  assert.match(byId["token-input"].placeholder, /Token rejected/);
}

async function checkHistory(c: ReturnType<typeof makeClient>) {
  entries.length = 0;
  for (let i = 1; i <= 220; i++) {
    entries.push({ id: `row${i}`, parentId: i === 1 ? null : `row${i - 1}`, type: "message",
      message: { role: "user", content: `entry-${i}.` } });
  }
  idle = true;
  bridgeCtx.model.contextWindow = 100;
  emit("session_tree", {});
  await waitForText(c.transcript, "entry-220.", 2000, "long branch");
  const bar = c.byId["context-usage"];
  await waitForText(() => bar.hidden ? "" : bar.textContent, "50.0%", 2000, "context without a prompt on paged history");
  idle = false;
  emit("agent_start", {});
  await waitForText(() => c.byId.input.placeholder, "Steer", 2000, "busy before reconnect");
  assert.ok(!bar.hidden);
  vm.runInContext("connect()", c.sandbox);
  await waitForText(() => bar.hidden ? "" : bar.textContent, "25.0%", 2000, "busy reconnect refreshes context before settling");
  assert.ok(!bar.hidden);
  assert.ok(!c.transcript().includes("entry-120."));
  const { transcript } = c.byId;
  const older = c.byId["btn-older"];
  assert.ok(!older.hidden && !older.disabled);
  assert.equal(transcript.children.length, 101, "button and latest 100 entries only");
  const first = transcript.children[1];
  emit("message_start", { message: { role: "assistant", content: "working" } });
  await waitForText(c.transcript, "working", 2000, "live block before paging");
  transcript.scrollTop = 12;
  const load = older.listeners.click();
  assert.ok(older.disabled, "only one outstanding page request");
  await older.listeners.click();
  await load;
  assert.equal(transcript.children[101], first, "prepend without rebuilding the current transcript");
  assert.equal(transcript.scrollTop, 20012, "hold the reader's position");
  assert.ok(c.transcript().includes("entry-21.") && !c.transcript().includes("entry-20."));
  emit("message_update", { message: { role: "assistant", content: "working still" },
    assistantMessageEvent: { type: "text_delta", delta: " still" } });
  await waitForText(c.transcript, "working still", 2000, "live block survives history insertion");
  await older.listeners.click();
  assert.ok(older.hidden && c.transcript().includes("entry-1."));
  assert.ok(c.transcript().indexOf("entry-20.") < c.transcript().indexOf("entry-21."));

  // Pi includes only persisted messages in its context estimate. A long tool
  // can keep the turn open well after the assistant's usage became available.
  const originalUsage = bridgeCtx.getContextUsage;
  let reads = 0;
  bridgeCtx.getContextUsage = () => {
    reads++;
    const tokens = entries.at(-1).message.role === "toolResult" ? 47 : 38;
    return { tokens, percent: tokens, contextWindow: 100 };
  };
  emit("message_end", { message: { role: "assistant", content: "working still", stopReason: "toolUse" } });
  emit("tool_execution_start", { toolName: "bash", toolCallId: "slow", args: { command: "run tests" } });
  // A state request can fill the cache before the next broadcast. It mustn't
  // consume the update owed to the already connected browser.
  const state = await c.sandbox.fetch(`/api/state?t=${TOKEN}`).then((r: Response) => r.json());
  assert.equal(state.usage.percent, 38);
  await waitForText(() => bar.textContent, "38.0%", 2500, "update during a long tool before turn_end");
  assert.ok(!idle && !bar.hidden && c.byId.input.placeholder.includes("Steer"));
  emit("tool_execution_end", { toolName: "bash", toolCallId: "slow", isError: false });
  emit("message_end", { message: { role: "toolResult", toolName: "bash", toolCallId: "slow", content: "done" } });
  emit("turn_end", { turnIndex: 0 });
  emit("turn_start", { turnIndex: 1 });
  await waitForText(() => bar.textContent, "47.0%", 2000, "next turn updates context without agent_settled");
  assert.ok(!idle && !bar.hidden && c.byId.input.placeholder.includes("Steer"));
  assert.equal(reads, 2);
  bridgeCtx.getContextUsage = originalUsage;

  // Late history must not cross a branch switch, even if the fetch ignores abort.
  entries.at(-1).message.content = "back to latest";
  emit("session_tree", {});
  await waitForText(c.transcript, "back to latest", 2000, "new snapshot resets paging");
  const realFetch = c.sandbox.fetch;
  let resolve!: (r: Response) => void;
  c.sandbox.fetch = () => new Promise<Response>((ok) => { resolve = ok; });
  const stale = older.listeners.click();
  entries.splice(0, entries.length, { type: "message", id: "single", parentId: null,
    message: { role: "user", content: "short branch" } });
  emit("session_tree", {});
  await waitForText(c.transcript, "short branch", 2000, "switched while loading");
  resolve(Response.json({ viewId: vm.runInContext("metaState.viewId", c.sandbox),
    entries: [{ kind: "custom", content: "stale history" }] }));
  await stale;
  c.sandbox.fetch = realFetch;
  assert.ok(older.hidden && !c.transcript().includes("stale history"));
}

async function checkSessionActions(c1: ReturnType<typeof makeClient>, c2: ReturnType<typeof makeClient>) {
  const ui = c1.byId;
  const dialog = ui["session-dialog"], confirm = ui["session-confirm"];
  assert.ok(ui["btn-new"].disabled, "no switch while busy");
  ui["btn-rename"].listeners.click();
  assert.ok(dialog.open && confirm.disabled);
  ui["session-name"].value = "UI name";
  ui["session-name"].listeners.input();
  await confirm.listeners.click();
  await waitForText(() => c2.byId.meta.textContent, "UI name", 2000, "web rename reaches peers");
  assert.equal(ui.input.value, "not sent", "rename leaves draft intact");
  const other = c2.byId.input;
  other.value = "/name test";
  other.listeners.input();
  await c2.byId["btn-send"].listeners.click();
  await waitForText(c1.transcript, "Session name set: test", 2000, "name command result");
  assert.equal(ui.meta.textContent, "test");
  const enter = (text: string) => {
    other.value = text;
    other.listeners.input();
    other.listeners.keydown({ key: "Enter", preventDefault() {} });
  };
  enter("/name");
  await waitForText(c2.transcript, "Session name: test", 2000, "bare /name shows the name without editing");
  await waitForText(() => String(!other.value), "true", 2000, "query cleared");
  assert.doesNotMatch(c2.byId.toast.textContent, /queued/);
  idle = true;
  emit("agent_settled", {});
  await waitForText(() => String(ui["btn-new"].disabled), "false", 2000, "idle enables switch");
  ui["btn-new"].listeners.click();
  assert.ok(dialog.open);
  ui["session-cancel"].listeners.click();
  assert.ok(!dialog.open && sessionId === "sid-repro");
  const message = { role: "user", content: [{ type: "text", text: "fork this prompt" }, { type: "image", data: "secret" }] };
  emit("message_start", { message });
  emit("message_end", { message });
  await waitForText(c1.transcript, "fork this prompt", 2000, "live fork source");
  await waitForText(c2.transcript, "fork this prompt", 2000, "peer sees live fork source");
  for (const action of ["new", "fork"]) {
    enter("/" + action);
    assert.ok(c2.byId["session-dialog"].open, `/${action} opens confirmation, not a prompt`);
    if (action === "fork") assert.equal(c2.byId["fork-preview"].textContent, "fork this prompt");
    c2.byId["session-cancel"].listeners.click();
    assert.equal(other.value, "/" + action, "cancel leaves input unchanged");
  }
  other.value = "";
  other.listeners.input();
  const prompt = ui.transcript.children.at(-1);
  assert.equal(prompt.ariaLabel, "You");
  assert.equal(prompt.querySelector(".label"), undefined);
  const fork = prompt.querySelector(".fork");
  assert.ok(fork);
  fork.listeners.click();
  assert.equal(ui["fork-preview"].textContent, "fork this prompt");
  const switching = confirm.listeners.click();
  assert.ok(confirm.disabled);
  await switching;
  await waitForText(() => ui.input.value, "fork this prompt", 2000, "fork draft");
  await waitForText(() => vm.runInContext("metaState.sessionId", c2.sandbox), "web-fork", 2000, "peer follows fork");
  assert.equal(other.value, "", "only initiating tab receives the fork draft");
  assert.ok(!c1.transcript().includes("fork this prompt"));
  assert.ok(c1.transcript().includes("original session transcript"));
  assert.equal(vm.runInContext('savedDrafts.get("sid-repro").text', c1.sandbox), "not sent");
  ui["btn-new"].listeners.click();
  await confirm.listeners.click();
  await waitForText(() => vm.runInContext("metaState.sessionId", c1.sandbox), "web-new", 2000, "new session");
  assert.ok(!dialog.open && !ui.input.value && !c1.transcript().includes("original session transcript"));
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
  assert.ok(handlers.tool_execution_update, "tool preview subscription attached");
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
  assert.equal(c1.sandbox.cleanedUrl, "/");
  assert.equal(c1.byId["client-count"].textContent, "1 client");
  {
    const st: any = await state();
    const last = st.entries[st.entries.length - 1];
    assert.equal(last.kind, "message", "in-flight A appended to snapshot");
    assert.equal(last.streaming, true, "in-flight entry flagged streaming");
    assert.equal(last.message.content[0].text, "This");
    console.log("[repro] c1 sees in-flight A (snapshot) — ok");
  }

  // Status is a live command result, not an agent message or a token broadcast.
  await webCommand("status", bridgeCtx);
  await waitForText(c1.transcript, "pi-remote: running", 2000, "web status result");
  const status = c1.byId.transcript.children.at(-1);
  assert.ok(status.textContent.includes(`127.0.0.1 :${PORT}`));
  assert.ok(status.textContent.includes(base));
  assert.ok(!c1.transcript().includes(TOKEN));
  assert.ok(notified.at(-1)?.includes(`${base}/?t=${TOKEN}`), "terminal retains the full URL");
  let copied = "";
  c1.sandbox.navigator = { clipboard: { writeText: (url: string) => { copied = url; } } };
  const copy = status.children[0].children[1];
  await copy.listeners.click();
  assert.equal(copied, `${base}/?t=${TOKEN}`);
  c1.sandbox.navigator = {};
  let manual = "";
  c1.sandbox.window = { prompt: (_: string, url: string) => { manual = url; } };
  await copy.listeners.click();
  assert.equal(manual, copied, "manual copy fallback over plain HTTP");
  assert.ok(!c1.transcript().includes(TOKEN));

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
  const c2 = makeClient(TOKEN, base, html, "My phone");
  await waitForText(c2.transcript, "hi there", 5000, "c2 initial snapshot");
  assert.equal(c2.sandbox.cleanedUrl, "/?name=My+phone", "strip only the token, not the label");
  assert.equal(c2.byId["client-count"].textContent, "2 clients");
  assert.ok(!c2.transcript().includes("pi-remote: running"), "status is not persisted to session history");
  await webCommand("url", bridgeCtx);
  await waitForText(c2.transcript, "pi-remote: running", 2000, "status alias reaches connected tabs");
  await waitForText(() => c1.byId["client-list"].textContent, "My phone", 2000, "named tab joined");
  const extra = await Promise.all([1, 2, 3].map(() => fetch(`${base}/api/stream?t=${TOKEN}`)));
  await waitForText(() => c1.byId["client-count"].textContent, "5/5 full", 2000, "capacity warning");
  assert.ok(c1.byId.clients.classList.contains("full"));
  await Promise.all(extra.map((res) => res.body!.cancel()));
  await waitForText(() => c1.byId["client-count"].textContent, "2 clients", 2000, "capacity recovered");
  assert.ok(!c1.byId.clients.classList.contains("full"));
  await waitForText(c2.transcript, A_TEXT, 2000, "c2 history contains A");
  await waitForText(c2.transcript, "This is the", 2000, "c2 in-flight B prefix");
  {
    const st: any = await state();
    const last = st.entries[st.entries.length - 1];
    assert.equal(last.streaming, true, "in-flight B in snapshot");
    assert.equal(last.message.markdown, undefined, "no lexing a partial on reconnect");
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
  const final = (await state()).entries.at(-1).message;
  assert.deepEqual(final.markdown, [["p", [B_TEXT]]]);
  for (const client of [c1, c2]) {
    const frames: string[] = vm.runInContext("es.frames", client.sandbox);
    assert(frames.some(frame => frame.includes('"type":"message_end"') && frame.includes(JSON.stringify(final.markdown))));
    assert(!frames.some(frame => /"type":"message_(?:start|delta)"/.test(frame) && frame.includes('"markdown"')));
  }
  emit("ui_prompt_start", { title: "PRIVATE_META", kind: "input" });
  await waitForText(() => c1.byId.working.textContent, "Waiting for input", 2000, "terminal prompt status");
  assert.equal((await state()).waiting, true);
  emit("ui_prompt_end", { title: "PRIVATE_META", kind: "input" });
  await waitForText(() => c2.byId["status-dot"].title, "Running", 2000, "busy state survives prompt");
  assert.equal((await state()).waiting, false);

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
  transcript.listeners.scroll();
  const latest = c1.byId["btn-latest"];
  assert.ok(!latest.hidden && !latest.classList.contains("unread"));
  emit("message_start", { message: { role: "assistant", content: [] } });
  emit("message_end", { message: { role: "assistant", content: [], stopReason: "aborted" } });
  await waitForText(c1.transcript, "Aborted", 2000, "aborted response");
  assert.equal(transcript.scrollTop, 0, "don't pull a reader down from history");
  assert.ok(latest.classList.contains("unread"));
  latest.listeners.click();
  assert.equal(transcript.scrollTop, transcript.scrollHeight);
  assert.ok(latest.hidden && !latest.classList.contains("unread"));

  // 7. Metadata deltas compose, even when they arrive separately.
  await checkModelPicker(c1, c2);
  const modelName = () => c1.byId["model-name"].textContent;
  const thinking = () => c1.byId["thinking-level"].textContent;
  emit("model_select", { model: { provider: "new", id: "model" } });
  emit("thinking_level_select", { level: "high" });
  emit("session_info_changed", { name: "renamed" });
  await waitForText(() => c1.byId.meta.textContent, "renamed", 2000, "metadata updated");
  assert.equal(modelName(), "new/model");
  assert.equal(thinking(), "thinking:high");
  const provider = "https://example.test/long/provider/path/v1";
  emit("model_select", { model: { provider, id: "distinctive-model" } });
  emit("thinking_level_select", { level: "low" });
  await waitForText(thinking, "thinking:low", 2000, "long model metadata");
  assert.match(c1.byId.meta.textContent, /renamed/);
  assert.equal(modelName(), "…/distinctive-model");
  assert.ok(c1.byId["btn-model"].title.includes(`${provider}/distinctive-model`));
  assert.ok(c1.byId.meta.title.includes(`${provider}/distinctive-model`), "hover preserves the full ID");
  const longId = "model-" + "x".repeat(80) + "-v42";
  emit("model_select", { model: { provider: "fake", id: longId } });
  await waitForText(modelName, "-v42", 2000, "long model suffix");
  assert.match(modelName(), /fake\/model-…x{24}-v42/);
  assert.ok(c1.byId.meta.title.includes(longId));

  // Idle pi.sendMessage() commits without extension message hooks. Steered
  // messages can also reach those hooks, but both must render exactly once.
  const notice = { role: "custom", customType: "ci-report", display: true, content: "**checks passed**", details: { token: "PRIVATE_META" } };
  const commit = (msg: object) => entries.push({ type: "custom_message", ...msg, id: `e${entries.length + 1}`, parentId: entries.at(-1).id });
  commit(notice);
  await waitForText(c1.transcript, "checks passed", 2500, "idle extension message without hooks");
  for (const message of [{ ...notice, display: false, content: "PRIVATE_META" }, { ...notice, content: "next notice" }]) {
    emit("message_start", { message });
    emit("message_end", { message });
    commit(message);
  }
  for (const name of ["tool_execution_start", "tool_execution_update", "tool_execution_end"]) {
    emit(name, { parentToolCallId: "parent", toolCallId: "nested", toolName: "PRIVATE_META", args: { text: "PRIVATE_META" } });
  }
  for (const c of [c1, c2]) {
    await waitForText(c.transcript, "next notice", 2500, "steered extension message");
    assert.equal(c.transcript().split("ci-report").length, 3, "two labeled messages, no replay");
    assert.doesNotMatch(c.transcript(), /\*\*checks|PRIVATE_META/);
  }

  // Tool results carry IDs, not arguments. Reconnect after one parallel call
  // finishes: both the completed edit and the pending command need their inputs.
  const tools = (c: typeof c1) => c.byId.transcript.children.filter((el) => el.className === "tool");
  const calls = [
    { type: "toolCall", id: "cmd", name: "bash", arguments: { command: "git status --short" } },
    { type: "toolCall", id: "change", name: "edit", arguments: {
      path: "web/index.html", edits: [{ oldText: "before", newText: "after" }],
    } },
  ];
  emit("message_start", { message: { role: "assistant", content: [] } });
  emit("message_end", { message: { role: "assistant", content: calls, stopReason: "toolUse" } });
  for (const call of calls) {
    emit("tool_execution_start", { toolCallId: call.id, toolName: call.name, args: call.arguments });
  }
  const finishTool = (toolCallId: string, toolName: string, text: string, details?: { diff: string }) => {
    const message = { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }],
      details: { ...details, extra: "PRIVATE_META" }, nestedCalls: { calls: ["PRIVATE_META"] }, durationMs: 1350 };
    emit("tool_execution_end", { toolCallId, toolName, isError: false });
    emit("message_start", { message });
    emit("message_end", { message });
  };
  const progress = (text: string) => emit("tool_execution_update", {
    toolCallId: "cmd", partialResult: { content: [{ type: "text", text }, { type: "image", data: "private" }] },
  });
  progress("progress one");
  finishTool("change", "edit", "edited successfully", { diff: "-before\n+after" });
  await waitForText(() => String(tools(c1)[0]?.classList.contains("live")), "true", 2000, "live badge");
  assert.ok(!c1.transcript().includes("progress one"), "closed rows don't render preview text");
  const late = makeClient(TOKEN, base, html);
  await waitForText(late.transcript, "edited successfully", 2000, "tool history");
  for (const c of [c1, late]) {
    const command = tools(c)[0];
    command.open = true;
    command.listeners.toggle();
    assert.match(command.textContent, /progress one/, "latest preview survives late connection");
  }
  progress("progress two");
  await waitForText(c1.transcript, "progress two", 2000, "new progress snapshot");
  assert.ok(!c1.transcript().includes("progress one"), "replace cumulative previews, don't append them");
  progress("must not arrive after final result");
  finishTool("cmd", "bash", "M web/index.html");
  for (const c of [c1, late]) {
    await waitForText(c.transcript, "M web/index.html", 2000, "pending command completed");
    const blocks = tools(c);
    assert.equal(blocks.length, 2, "one block per call, not per event");
    assert.ok(!blocks[0].classList.contains("live"));
    assert.doesNotMatch(blocks[0].textContent, /progress|private|must not arrive/);
    assert.equal(blocks[0].children[0].textContent, "bash · git status --short");
    assert.match(blocks[0].children[2].textContent, /M web\/index.html/);
    assert.equal(blocks[1].children[0].textContent, "edit · web/index.html (1 change)");
    blocks[1].open = true;
    blocks[1].listeners.toggle?.();
    assert.deepEqual(JSON.parse(blocks[1].children[1].textContent), calls[1].arguments);
    assert.match(blocks[1].children[2].textContent, /edited successfully\n-before\n\+after/);
    assert.match(blocks[1].children[2].textContent, /1\.4 s/);
    assert.equal(c.transcript().split("ci-report").length, 3);
    assert.doesNotMatch(vm.runInContext("es.frames.join('')", c.sandbox), /PRIVATE_META/, "no hidden messages, nested calls or private details on SSE");
  }
  assert.doesNotMatch(JSON.stringify(await state()), /PRIVATE_META/);
  vm.runInContext("disconnect()", late.sandbox);

  // An orphan result must not overwrite an older call that used the same ID.
  finishTool("cmd", "read", "late result");
  await waitForText(c1.transcript, "late result", 2000, "missed tool_start");
  assert.equal(tools(c1).length, 3);
  assert.match(tools(c1)[2].children[0].textContent, /read.*result.*late result/);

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

  await waitForText(c2.transcript, "original session transcript", 2000, "second tab resumed");
  assert.match(c1.byId["client-list"].textContent, /My phone/, "handoff preserves clients");
  await checkSessionActions(c1, c2);
  await checkReconnect(c2);
  await waitForText(() => c1.byId["client-count"].textContent, "1 client", 2000, "named client disconnected");
  assert.ok(!c1.byId["client-list"].textContent.includes("My phone"));
  await checkHistory(c1);
  await c1.byId["btn-stop"].listeners.click();
  assert.equal(c1.byId["btn-stop"].disabled, true);
  await sleep(300);
  assert.equal(handlers.message_start, undefined, "HTTP stop removes event listeners");
  assert.equal(handlers.tool_execution_update, undefined, "HTTP stop removes preview subscription");
  await replaceSession("new");
  assert.equal(handlers.message_start, undefined, "--web stays off after HTTP stop");
  await webCommand("start", bridgeCtx);
  assert.ok(handlers.message_start);
  await webCommand("stop", bridgeCtx);
  await replaceSession("reload");
  assert.equal(handlers.message_start, undefined, "--web stays off after command stop");
  console.log("\n[repro] PASS — stream, tools, pagination, errors, scroll, model picker, composer, drafts, clients, session controls, reconnect, handoff and stop");
  process.exit(0);
}

main().catch((e) => {
  console.error("\n[repro] FAIL:", e?.message ?? e);
  process.exit(1);
});

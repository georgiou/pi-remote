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
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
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

// Test-only PROJECT config in a throwaway trusted cwd → deterministic token
// (and no dependence on the developer's real global config).
const PROJECT = mkdtempSync(join(tmpdir(), "pi-remote-repro-"));
const TOKEN = "reprotoken123456";
mkdirSync(join(PROJECT, ".pi"), { recursive: true });
writeFileSync(join(PROJECT, ".pi", "pi-remote.json"), JSON.stringify({ token: TOKEN }));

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
    getSessionId: () => "sid-repro",
    getSessionFile: () => "/tmp/sid-repro.jsonl",
    getBranch: () => entries,
  },
};

const handlers: Record<string, (e: any, ctx: any) => void> = {};
const flags: Record<string, unknown> = {};
piRemote({
  registerFlag: (n: string, d: any) => {
    flags[n] = d.default;
  },
  registerCommand: () => {},
  on: (name: string, h: any) => {
    handlers[name] = h;
  },
  getFlag: (n: string) => flags[n],
  getSessionName: () => "repro",
  sendUserMessage: () => {},
} as any);
// CLI flag values — set AFTER the factory (registerFlag seeds defaults).
flags.web = true;
flags["web-port"] = String(PORT);
flags["web-bind"] = "127.0.0.1";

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
  scrollHeight = 0;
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
  addEventListener() {}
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
    "toast", "overlay", "token-input", "token-go", "meta", "status-dot",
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
  const close = () => {
    try {
      sandbox.__closed = true;
    } catch {
      /* ignore */
    }
  };
  return { transcript, close };
}

// ------------------------------------------------------------------ steps

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitForText(fn: () => string, needle: string, ms: number, what: string): Promise<void> {
  const t0 = Date.now();
  while (!fn().includes(needle) && Date.now() - t0 < ms) await sleep(10);
  assert.ok(fn().includes(needle), `${what} — transcript:\n${fn()}`);
}

async function main() {
  // 1. Start the server through the real extension lifecycle (--web flag).
  await handlers["session_start"]({ reason: "startup" }, bridgeCtx);
  const started = notified.find((n) => n.includes("pi-remote started"));
  assert.ok(started, "server did not start: " + notified.join(" | "));
  // One short start note (port, no URL) — and NO persistent status-bar entry.
  assert.ok(!started!.includes("http://"), "start note must not print the URL: " + started);
  assert.deepEqual(statuses, [], "no status-bar entry while running");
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

  // cleanup
  await fetch(`${base}/api/stop`, { method: "POST", headers: { "x-pi-remote-token": TOKEN } }).catch(() => {});
  await sleep(300);
  console.log("\n[repro] PASS — in-flight messages reach connecting clients");
  process.exit(0);
}

main().catch((e) => {
  console.error("\n[repro] FAIL:", e?.message ?? e);
  process.exit(1);
});

/**
 * pi-remote smoke test — exercises the server module with a fake session bridge.
 *
 * Run from the repo root:
 *   npm ci
 *   npx jiti test/smoke.ts
 */
import assert from "node:assert/strict";
import net from "node:net";
import { EventEmitter } from "node:events";
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_PORT, RemoteServer, detectTailscaleIps, findTailscaleIps, loadConfig, normalizePort, readConfigFile, safe, sanitizeMessage, stripImages, urlHost } from "../extensions/server.ts";

const BASE_PORT = 45123;

// ------------------------------------------------------------------ fakes

function makeBridge() {
  const calls: any = { send: [] as any[], aborts: 0, notified: [] as string[] };
  let idle = true;
  const entries = [
    {
      type: "message",
      id: "e1",
      parentId: null,
      timestamp: "2026-08-20T10:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
    },
    {
      type: "message",
      id: "e2",
      parentId: "e1",
      timestamp: "2026-08-20T10:00:01.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "hi there" },
          { type: "image", source: { mediaType: "image/png", data: "x".repeat(100000) } },
        ],
        timestamp: 2,
      },
    },
    {
      type: "compaction",
      id: "e3",
      parentId: "e2",
      timestamp: "2026-08-20T10:05:00.000Z",
      summary: "did stuff",
      tokensBefore: 12345,
    },
    { type: "label", id: "e4", parentId: "e3", timestamp: "t", targetId: "e1", label: "x" },
    {
      type: "custom_message",
      id: "e5",
      parentId: "e4",
      timestamp: "2026-08-20T10:06:00.000Z",
      customType: "test",
      content: [
        { type: "text", text: "custom note" },
        { type: "image", source: { mediaType: "image/png", data: "y".repeat(5000) } },
      ],
      display: true,
    },
  ];
  const bridge: any = {
    pi: {
      getSessionName: () => "test-session",
      sendUserMessage: (text: string, opts?: any) => calls.send.push({ text, opts }),
      getCommands: () => [
        { name: "web", description: "pi-remote: /web [start|stop|…]", source: "extension", sourceInfo: {} },
        { name: "review", description: "prompt template", source: "prompt", sourceInfo: {} },
        { name: "skill:fmt", description: "skill", source: "skill", sourceInfo: {} },
      ],
    },
    ctx: {
      cwd: "/tmp/proj",
      model: { provider: "anthropic", id: "claude-test" },
      thinkingLevel: "off",
      isIdle: () => idle,
      abort: () => {
        calls.aborts++;
      },
      getContextUsage: () => ({ tokens: 1000 }),
      ui: { notify: (msg: string) => calls.notified.push(msg) },
      sessionManager: {
        getSessionId: () => "sid-123",
        getSessionFile: () => "/tmp/sessions/sid-123.jsonl",
        getBranch: () => entries,
        getLeafEntry: () => entries.at(-1),
        getEntry: (id: string) => entries.find((e) => e.id === id),
      },
    },
  };
  return { bridge, calls, setIdle: (v: boolean) => (idle = v) };
}

// ------------------------------------------------------------------- http

async function req(
  base: string,
  path: string,
  opts: { method?: string; token?: string; view?: string; body?: any; raw?: boolean } = {},
): Promise<{ status: number; body: any; headers: any }> {
  const url =
    opts.token !== undefined
      ? `${base}${path}${path.includes("?") ? "&" : "?"}t=${encodeURIComponent(opts.token)}`
      : base + path;
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    headers: { "content-type": "application/json", ...(opts.view ? { "x-pi-remote-view": opts.view } : {}) },
  });
  const text = await res.text();
  return { status: res.status, body: opts.raw ? text : tryJson(text), headers: res.headers };
}

function tryJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Poll pred() every 5ms until true or timeout; resolves with final state. */
function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
  return new Promise((done) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (pred() || Date.now() - t0 > ms) {
        clearInterval(iv);
        done(pred());
      }
    }, 5);
  });
}

/**
 * Stateful SSE frame reader: call nextFrame() repeatedly on one stream.
 * Buffers partial/coalesced chunks across calls; skips frames without data (retry, pings).
 */
function sseFrames(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const nextFrame = async function (): Promise<{ event: string; data: any }> {
    for (;;) {
      const idx = buf.indexOf("\n\n");
      if (idx !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let event = "message";
        let data: any = undefined;
        for (const line of frame.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) data = JSON.parse(line.slice(6));
        }
        if (data !== undefined) return { event, data };
        continue; // control frame (retry / ping comment) — keep going
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("SSE stream closed before frame");
      buf += decoder.decode(value, { stream: true });
    }
  };
  const cancel = async () => {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  };
  return { next: nextFrame, cancel };
}

async function checkExtensions() {
  const { bridge } = makeBridge();
  const bus = new EventEmitter();
  const rpc = "subagents:rpc:v1:";
  const requests: any[] = [];
  bridge.pi.events = {
    on(name: string, fn: (...args: any[]) => void) { bus.on(name, fn); return () => bus.off(name, fn); },
    emit(name: string, data: any) {
      assert.equal(name, rpc + "request");
      assert.deepEqual(Object.keys(data).sort(), ["method", "requestId", "version"]);
      assert(data.version === 1 && ["ping", "status"].includes(data.method));
      requests.push(data);
    },
  };
  const reply = (request: any, data: any) => bus.emit(`${rpc}reply:${request.requestId}`, { ...request, success: true, data });
  const server = new RemoteServer(bridge, { port: BASE_PORT + 630, bind: "127.0.0.1" });
  const { port, token } = await server.start();
  const stream = async () => sseFrames(await fetch(`http://127.0.0.1:${port}/api/stream?t=${token}`));
  const sm = bridge.ctx.sessionManager;
  const ready = { session: { sessionId: sm.getSessionId() }, capabilities: { fleetStatus: { version: 1 } } };
  const fleet = { version: 1, totalActive: 2, entries: [{ agent: "reviewer", activity: "checking\nlinks", tokens: { total: 34 },
    runId: "secret", details: "secret", model: { headers: "secret" } }] };
  try {
    server.snapshot();
    assert.equal(requests.length, 0, "no RPC for unwatched sessions or HTTP snapshots");
    const a = await stream();
    assert.equal((await a.next()).data.fleet, null);
    assert.equal(requests[0].method, "ping");
    reply(requests[0], { ...ready, session: { sessionId: "another-session" } });
    assert.equal(bus.listenerCount("subagent:jobs-changed"), 0);
    bus.emit(rpc + "ready", ready);
    assert.equal(bus.listenerCount("subagent:jobs-changed"), 1);
    assert(await waitFor(() => requests.length === 2, 2000));
    assert.equal(requests[1].method, "status");
    for (let i = 0; i < 50; i++) bus.emit("subagent:jobs-changed", { version: 1 });
    reply(requests[1], { fleet, text: "secret", asyncSnapshot: { sessionFile: "secret" } });
    const first = (await a.next()).data;
    assert.deepEqual(first, { type: "subagents", fleet: { totalActive: 2, entries: [{ agent: "reviewer", activity: "checking links", tokens: 34 }] } });
    assert(await waitFor(() => requests.length === 3, 2000), "one trailing read for changes during RPC");
    reply(requests[2], { fleet }); // identical projection: no duplicate frame
    const entries = [sm.getLeafEntry()];
    sm.getLeafEntry = () => entries.at(-1);
    sm.getEntry = (id: string) => entries.find(e => e.id === id);
    function append(entry: object) {
      entries.push({ ...entry, id: `custom-${entries.length}`, parentId: entries.at(-1).id, timestamp: "now" });
    }
    append({ type: "custom", data: "secret" });
    append({ type: "custom_message", display: false, content: "secret" });
    append({ type: "message", message: { role: "custom", display: false, content: "secret" } });
    append({ type: "custom_message", customType: "build", display: true, content: "ok", details: { token: "secret" } });
    append({ type: "custom_message", customType: "test", display: true, content: [
      { type: "text", text: "passed", data: "secret" }, { type: "image", mimeType: "image/png", data: "secret" },
    ] });
    const b = await stream(); // pending custom messages belong in b's hello, not another live frame
    const batch = (await a.next()).data, hello = (await b.next()).data;
    assert.equal(batch.type, "custom");
    assert.deepEqual(batch.entries.map((e: any) => e.customType), ["build", "test"]);
    assert.deepEqual(hello.entries.slice(-2), batch.entries);
    assert.equal(hello.fleet.totalActive, 2);
    assert(!JSON.stringify(hello).includes("secret"));
    assert.equal((await a.next()).data.type, "clients");
    for (const client of [a, b]) {
      assert.deepEqual((await client.next()).data, { type: "usage", usage: hello.usage }, "share the new reading after custom messages");
    }
    assert.equal(requests.length, 3, "one watcher across both browsers");
    server.subagentActivity("subagent_workflow");
    assert(await waitFor(() => requests.length === 4, 2000));
    reply(requests[3], { fleet: { version: 1, totalActive: 0, entries: [] } });
    for (const client of [a, b]) assert.deepEqual((await client.next()).data, { type: "subagents", fleet: null });
    bus.emit("subagent:child-status", {});
    assert(await waitFor(() => requests.length === 5, 2000));
    server.refresh("tree");
    assert.equal(reply(requests[4], { fleet }), false, "expired view unsubscribed before stale reply");
    for (const client of [a, b]) assert.equal((await client.next()).data.reason, "tree");
    assert.equal(requests[5].method, "ping");
    reply(requests[5], ready);
    for (let i = 0; i < 101; i++) append({ type: "custom_message", display: true, content: String(i) });
    server.syncCustom();
    const bulk = (await a.next()).data;
    assert.equal(bulk.reason, "sync");
    assert.equal(bulk.snapshot.entries.length, 100);
    assert.equal(bulk.snapshot.entries.at(-1).content, "100");
    await a.cancel();
    await b.cancel();
    assert(await waitFor(() => bus.eventNames().length === 0, 1000), "no subscriptions after last disconnect");
    assert.equal((server as any).customTimer, undefined);
  } finally { await server.stop(); }
}

async function checkHistoryAndPreviews() {
  const { bridge } = makeBridge();
  const rows = new Map<string, any>();
  function append(i: number, data: object = { type: "message", message: { role: "user", content: `line ${i}` } }) {
    rows.set(`m${i}`, { ...data, id: `m${i}`, parentId: i ? `m${i - 1}` : null });
  }
  for (let i = 0; i < 10000; i++) append(i);
  append(9897, { type: "label" });
  append(9898, { type: "custom_message", display: true, content: [{ type: "image", data: "secret" }] });
  // The hundredth entry from the end needs its requesting assistant too.
  append(9899, { type: "message", message: { role: "assistant", content: [
    { type: "toolCall", id: "t", name: "bash", arguments: { command: "echo ok" } },
  ] } });
  append(9900, { type: "message", message: { role: "toolResult", toolCallId: "t", content: "ok" } });
  rows.set("other-branch", { type: "message", id: "other-branch", message: { role: "user", content: "not in view" } });
  let reads = 0, projections = 0, leaf = "m9999";
  bridge.ctx.sessionManager.getLeafEntry = () => rows.get(leaf);
  bridge.ctx.sessionManager.getEntry = (id: string) => { reads++; return rows.get(id); };
  bridge.ctx.model.contextWindow = 100;
  const reading = { tokens: 42, percent: 42, contextWindow: 100 };
  bridge.ctx.getContextUsage = () => { projections++; return reading; };
  const server = new RemoteServer(bridge, { port: BASE_PORT + 600, bind: "127.0.0.1" });
  const { port, token } = await server.start();
  const base = `http://127.0.0.1:${port}`;
  assert.equal(server.refreshUsage(bridge.ctx), null);
  assert.equal(projections, 0, "no context projection while unwatched");
  const pending = { tokens: null, percent: null, contextWindow: 100 };
  assert.deepEqual(server.snapshot(100).usage, pending);
  assert.ok(reads <= 102 && !projections, "first page doesn't block on full context projection");
  reads = 0;
  let inspected = false;
  server.preview("idle", { get content() { inspected = true; return []; } });
  assert.equal(inspected, false, "no partial processing when no clients are connected");
  const stream = sseFrames(await fetch(`${base}/api/stream?t=${token}`));
  try {
    const { data: hello } = await stream.next();
    assert.equal(hello.entries.length, 101);
    assert.equal(hello.entries[0].id, "m9899");
    assert.equal(hello.older, "m9898");
    assert.deepEqual(hello.usage, pending);
    assert.deepEqual((await stream.next()).data, { type: "usage", usage: reading }, "fill in the bar without a prompt");
    assert.equal(projections, 1);
    const view = hello.viewId;
    const path = `/api/history?cursor=${hello.older}`;
    assert.equal((await req(base, path, { view })).status, 401);
    assert.equal((await req(base, path, { token })).status, 412);
    assert.equal((await req(base, "/api/history?cursor=other-branch", { token, view })).status, 400);
    assert.equal((await req(base, path, { method: "POST", token, view })).status, 405);
    append(10000);
    leaf = "m10000";
    const previous = await req(base, path, { token, view });
    assert.equal(previous.status, 200);
    assert.equal(previous.body.entries.length, 100);
    assert.equal(previous.body.entries[0].id, "m9798");
    assert.equal(previous.body.entries.at(-1).id, "m9898", "appends do not move the cursor");
    assert.ok(previous.body.entries.at(-1).content[0].placeholder);
    assert.ok(!JSON.stringify(previous.body).includes("secret"));
    assert.ok(reads <= 205, "paging doesn't revisit the live tail");
    assert.deepEqual(server.snapshot(100).usage, reading, "paged reconnect reuses settled usage");
    const full = (await req(base, "/api/state", { token })).body;
    assert.equal(projections, 1, "snapshots share one context projection");
    assert.equal(full.entries.length, 10000, "direct API retains the full filtered branch");
    assert.equal(full.older, null);
    server.forward({ type: "agent", phase: "start" });
    assert.equal((await stream.next()).data.phase, "start");
    assert.deepEqual(server.snapshot(100).usage, reading, "run start keeps the last reading visible");
    server.forward({ type: "turn", phase: "end" });
    assert.equal((await stream.next()).data.type, "turn");
    assert.deepEqual((await stream.next()).data, { type: "usage", usage: reading });
    assert.equal(projections, 2);

    // Thousands of snapshots and interleaved calls share one small text frame.
    for (let i = 0; i < 2000; i++) server.preview("a", { content: [{ type: "text", text: `old ${i}` }] });
    const output = { content: [{ type: "text", text: "x".repeat(100000) + "last" },
      { type: "image", data: "secret" }], details: { token: "secret" } };
    server.preview("a", output);
    server.preview("b", { content: [{ type: "text", text: "\x1b[31mred\x1b[0m" }] });
    server.preview("image", { content: [{ type: "image", data: "secret" }] });
    server.preview("finished", output);
    server.clearPreviews("finished");
    const batch = (await stream.next()).data;
    assert.deepEqual(batch, { type: "tool_preview", updates: [
      { toolCallId: "a", text: "x".repeat(2044) + "last" }, { toolCallId: "b", text: "red" },
    ] });
    server.preview("a", output);
    await new Promise((resolve) => setTimeout(resolve, 300));
    server.preview("b", { content: [{ type: "text", text: "stale" }] });
    server.refresh("tree");
    const changed = (await stream.next()).data;
    assert.equal(changed.type, "session_changed", "no duplicate preview for unchanged output");
    assert.equal(changed.snapshot.entries.length, 100);
    assert.deepEqual(changed.snapshot.usage, pending, "don't show another branch's reading");
    assert.deepEqual((await stream.next()).data, { type: "usage", usage: reading });
    assert.deepEqual(changed.snapshot.toolPreviews, []);
    assert.equal((await req(base, path, { token, view })).status, 412);
    assert.equal((await req(base, path, { token, view: changed.snapshot.viewId })).status, 400);
    await new Promise((resolve) => setTimeout(resolve, 300));
    server.forward({ type: "turn", phase: "end" });
    assert.equal((await stream.next()).data.type, "turn", "tree cancels pending previews");
  } finally {
    await stream.cancel();
    await server.stop();
  }
}

async function checkSessionActions() {
  const { bridge, calls, setIdle } = makeBridge();
  const { pi, ctx } = bridge;
  let name: string | undefined;
  pi.getSessionName = () => name;
  pi.setSessionName = (text: string) => { name = text; };
  const entry = ctx.sessionManager.getEntry;
  ctx.sessionManager.getEntry = (id: string) => id === "orphan" ? { ...entry("e1"), id } : entry(id);
  const server = new RemoteServer(bridge, { port: BASE_PORT + 620, bind: "127.0.0.1" });
  const { port, token } = await server.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const view = (await req(base, "/api/state", { token })).body.viewId;
    const post = (body: any, path = "/api/session") => req(base, path, { method: "POST", token, view, body });
    const message = (text: string) => post({ text }, "/api/message");
    const fresh = { action: "new", confirmed: true };
    const fork = { action: "fork", entryId: "e1", confirmed: true };
    assert.equal((await req(base, "/api/session", { method: "POST", view, body: fresh })).status, 401);
    assert.equal((await req(base, "/api/session", { method: "POST", token, body: fresh })).status, 412);
    assert.equal((await post({ action: "new" })).status, 400);
    assert.equal((await post({ ...fresh, action: "resume" })).status, 400);
    for (const entryId of [null, "", "not-found", "e2", "e3", "orphan"]) {
      assert.equal((await post({ ...fork, entryId })).status, 400, "only user messages on this branch can be forked");
    }
    setIdle(false);
    assert.equal((await post(fresh)).status, 409);
    assert.equal((await post(fork)).status, 409);
    assert.equal((await message("/name")).body.sessionName, null);
    assert.equal((await message("/name   a new\nname ")).body.sessionName, "a new name");
    assert.equal((await message("/name  ")).body.sessionName, "a new name");
    assert.equal((await message("/name\n")).body.sessionName, "a new name");
    assert.equal((await message("/name bad\x1b[33m")).status, 400);
    assert.equal((await message("/name " + "a".repeat(201))).status, 400);
    assert.equal(name, "a new name");
    setIdle(true);
    for (const text of ["/new", "/new\t", "/fork", "/fork e1", "/fork\ne1"]) assert.equal((await message(text)).status, 400);
    assert.deepEqual(calls.send, [], "no built-in session action goes to a model");
    bridge.switchSession = async () => ({ cancelled: true });
    assert.equal((await post(fresh)).status, 409);
    bridge.switchSession = async () => { throw new Error("private"); };
    const failed = await post(fork);
    assert.equal(failed.status, 503);
    assert.ok(!failed.body.error.includes("private"));
    let finish!: () => void;
    bridge.switchSession = (id: string) => new Promise((resolve) => {
      assert.equal(id, "e1");
      finish = () => { server.rebind(makeBridge().bridge); resolve({ cancelled: false }); };
    });
    const switching = post(fork);
    assert.ok(await waitFor(() => !!finish, 1000));
    assert.equal((await post(fresh)).status, 409, "do not switch twice");
    assert.equal((await message("not sent")).status, 409);
    finish();
    const done = await switching;
    assert.equal(done.status, 200);
    assert.notEqual(done.body.viewId, view);
    assert.equal((await post(fresh)).status, 412);
    assert.equal((await message("/name stale")).status, 412);
    assert.deepEqual(calls.send, []);
    bridge.switchSession = async () => {
      server.rebind(makeBridge().bridge);
      server.refresh("tree");
      return { cancelled: false };
    };
    server.rebind(bridge);
    const latest = (await req(base, "/api/state", { token })).body.viewId;
    const moved = await req(base, "/api/session", { method: "POST", token, view: latest, body: fork });
    assert.equal(moved.status, 503, "never acknowledge a fork draft against a subsequent branch");
  } finally {
    await server.stop();
  }
}

async function checkModels() {
  const { bridge, calls, setIdle } = makeBridge();
  const { ctx, pi } = bridge;
  const first = ctx.model;
  const second = { provider: "https://provider.test/path", id: "team/model", reasoning: true,
    headers: { Authorization: "private" }, baseUrl: "private" };
  const other = { provider: "other", id: "team/model", reasoning: true };
  const target = { provider: second.provider, id: second.id };
  let reads = 0;
  ctx.scopedModels = [{ model: first }, { model: second, thinkingLevel: "high" }];
  ctx.modelRegistry = { getAvailable: () => { reads++; return [first, second, other]; } };
  bridge.getSupportedThinkingLevels = (model: any) => model.reasoning ? ["low", "high"] : ["off"];
  const levels: string[] = [];
  pi.setThinkingLevel = (level: string) => { levels.push(level); ctx.thinkingLevel = level; };
  pi.setModel = async () => { throw new Error("private"); };
  const server = new RemoteServer(bridge, { port: BASE_PORT + 610, bind: "127.0.0.1" });
  const { port, token } = await server.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const view = (await req(base, "/api/state", { token })).body.viewId;
    const list = () => req(base, "/api/models", { view, token });
    const post = (body: any) => req(base, "/api/model", { method: "POST", view, token, body });
    for (const [path, method] of [["/api/models", "GET"], ["/api/model", "POST"]]) {
      assert.equal((await req(base, path, { method, view })).status, 401);
      assert.equal((await req(base, path, { method, token })).status, 412);
      assert.equal((await req(base, path, { method, token, view: "old" })).status, 412);
    }
    const catalog = await list();
    assert.equal(catalog.status, 200);
    assert.equal(catalog.headers.get("cache-control"), "no-store");
    const current = { ...first, thinkingLevel: "off" };
    assert.deepEqual(catalog.body, { current, models: [
      { ...first, levels: ["off"] }, { ...target, levels: ["low", "high"], preferred: "high" },
    ] }, "only scoped identifiers and thinking choices, never model credentials");
    const change = { current, ...target };
    assert.equal((await post({})).status, 400);
    assert.equal((await post({ current, ...other })).status, 400, "scope cannot be bypassed");
    assert.equal((await post({ ...change, thinkingLevel: "max" })).status, 400);
    assert.equal((await post({ ...change, thinkingLevel: null })).status, 400);
    assert.equal((await post({ ...change, current: null })).status, 412);
    setIdle(false);
    assert.equal((await post(change)).status, 409);
    setIdle(true);
    const failed = await post({ ...change, thinkingLevel: "low" });
    assert.equal(failed.status, 503);
    assert.ok(!JSON.stringify(failed.body).includes("private"));
    pi.setModel = async () => false;
    assert.equal((await post(change)).status, 503);
    assert.deepEqual(levels, [], "failed switch does not touch the old model's thinking level");
    let switches = 0;
    pi.setModel = async (model: any) => { switches++; ctx.model = model; return true; };
    const result = await post({ ...change, headers: { Authorization: "forged" } });
    assert.equal(result.status, 200);
    assert.equal(ctx.model, second, "pi receives the actual model, not client-supplied configuration");
    assert.deepEqual(result.body.current, { ...target, thinkingLevel: "high" }, "scoped level on switch");
    assert.equal((await post(change)).status, 412, "another tab switched models");
    const edit = { current: result.body.current, ...target, thinkingLevel: "low" };
    assert.equal((await post(edit)).status, 200);
    assert.equal((await post(edit)).status, 412, "another tab changed levels");
    assert.deepEqual(levels, ["high", "low"]);
    assert.equal(switches, 1, "thinking-only edits do not reset the model");
    ctx.scopedModels = [];
    server.snapshot();
    assert.equal(reads, 0, "no catalogue scan for snapshots or scoped requests");
    const all = (await list()).body;
    assert.equal(all.models.length, 3);
    assert.equal(reads, 1);
    // While pi resolves provider auth, prevent a competing submit. A handoff
    // must invalidate the second half of this request before it touches ctx.
    let finish!: (ok: boolean) => void;
    pi.setModel = (model: any) => new Promise<boolean>((resolve) => { ctx.model = model; finish = resolve; });
    const pending = post({ current: all.current, ...other, thinkingLevel: "high" });
    assert.ok(await waitFor(() => !!finish, 1000));
    assert.equal((await post(change)).status, 409);
    assert.equal((await req(base, "/api/message", { token, view, method: "POST", body: { text: "wait" } })).status, 409);
    assert.deepEqual(calls.send, []);
    server.rebind(makeBridge().bridge);
    finish(true);
    assert.equal((await pending).status, 412);
    assert.deepEqual(levels, ["high", "low"]);
  } finally {
    await server.stop();
  }
}

// Exercise the real module-relative HTML cache without writing into the checkout.
async function checkHtmlCache(tmp: string) {
  cpSync(join(__dirname, "../extensions"), join(tmp, "extensions"), { recursive: true });
  mkdirSync(join(tmp, "web"));
  const html = join(tmp, "web/index.html");
  copyFileSync(join(__dirname, "../web/index.html"), html);
  const moduleUrl = pathToFileURL(join(tmp, "extensions/server.ts"));
  const { RemoteServer: FixtureServer }: typeof import("../extensions/server.ts") = await import(moduleUrl.href);

  const page = async () => {
    const server = new FixtureServer(makeBridge().bridge, { port: BASE_PORT + 500, bind: "127.0.0.1" });
    try {
      const { port } = await server.start();
      const response = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(response.status, 200);
      return await response.text();
    } finally {
      await server.stop();
    }
  };
  const marker = "<!--smoke-html-marker-->";
  assert.ok(!(await page()).includes(marker), "prime the cache before stopping");
  appendFileSync(html, marker);
  assert.ok((await page()).endsWith(marker), "restarted server serves updated HTML");
}

// -------------------------------------------------------------------- main

const watchdog = setTimeout(() => {
  console.error("FAIL: watchdog timeout — a test hung");
  process.exit(1);
}, 30_000);

async function main() {
  // --- unit: sanitizeMessage strips bulky images
  const s = sanitizeMessage({
    role: "assistant",
    content: [{ type: "text", text: "ok" }, { type: "image", source: { mediaType: "image/png", data: "big" } }],
  }) as any;
  assert.equal(s.content[1].placeholder, true);
  assert.equal(s.content[1].data, undefined);
  const details = { diff: "-red\n+green", token: "secret", raw: { type: "image", data: "secret" } };
  const tool = { role: "toolResult", toolCallId: "r", content: "done", details, nestedCalls: { calls: ["secret"] }, durationMs: 1200 };
  const edit = sanitizeMessage({ ...tool, toolName: "edit" });
  assert.deepEqual(edit?.details, { diff: details.diff });
  assert(!JSON.stringify(edit).includes("secret"));
  assert.equal(sanitizeMessage({ ...tool, toolName: "plugin" })?.details, undefined);
  assert.equal(sanitizeMessage({ role: "custom", display: false, content: "secret" }), undefined);
  const projected = sanitizeMessage({ role: "assistant", details, content: [
    { type: "text", text: "hello", textSignature: "secret" },
    { type: "thinking", thinking: "visible", thinkingSignature: "secret" },
    { type: "thinking", thinking: "secret", redacted: true },
    { type: "toolCall", name: "test", id: "abc", arguments: { inputs: [details.raw] }, thoughtSignature: "secret" },
    { type: "plugin-only", data: "secret" },
  ] });
  assert.doesNotMatch(JSON.stringify(projected), /secret/);
  assert.match(JSON.stringify(projected), /visible.*placeholder/);

  // --- unit: live detector returns {} or a CGNAT v4 (100.64.0.0/10)
  const ts = detectTailscaleIps();
  assert.equal(ts.v4 === undefined || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ts.v4), true);

  // --- unit: stripImages (content-array helper; non-arrays pass through)
  assert.equal(stripImages("plain text"), "plain text");
  assert.deepEqual(
    stripImages([{ type: "text", text: "hi" }, { type: "image", source: { mediaType: "image/png", data: "z" } }]),
    [{ type: "text", text: "hi" }, { type: "image", mediaType: "image/png", placeholder: true }],
  );

  // --- unit: findTailscaleIps (Linux tailscale0: v4 + global v6; link-local skipped)
  assert.deepEqual(
    findTailscaleIps({
      tailscale0: [
        { family: "IPv4", address: "100.75.1.2", internal: false },
        { family: "IPv6", address: "fd7a:115c:a1e0::8001:2d60", internal: false },
        { family: "IPv6", address: "fe80::d382:e05e:c009:da93", internal: false },
      ],
    } as any),
    { v4: "100.75.1.2", v6: "fd7a:115c:a1e0::8001:2d60" },
  );
  // only the tailscale0 iface counts; everything else is ignored
  assert.deepEqual(findTailscaleIps({ utun4: [{ family: "IPv4", address: "100.90.0.9" }] } as any), {});
  assert.deepEqual(findTailscaleIps({ eth0: [{ family: "IPv4", address: "100.64.3.7" }] } as any), {});
  assert.deepEqual(findTailscaleIps({ tailscale1: [{ family: "IPv4", address: "100.90.0.9" }] } as any), {});
  assert.deepEqual(findTailscaleIps({} as any), {});
  assert.equal(urlHost("100.75.1.2"), "100.75.1.2");
  assert.equal(urlHost("fd7a::1"), "[fd7a::1]");

  // --- unit: normalizePort (single validation point shared by server + extension)
  assert.equal(normalizePort(4173), 4173);
  assert.equal(normalizePort("4173"), 4173);
  assert.equal(normalizePort(4173.9), undefined);
  assert.equal(normalizePort(65536), undefined);
  assert.equal(normalizePort(65535), 65535);
  assert.equal(normalizePort("0"), undefined);
  assert.equal(normalizePort(-5), undefined);
  assert.equal(normalizePort("abc"), undefined);
  assert.equal(normalizePort(undefined), undefined);
  assert.equal(normalizePort(null), undefined);
  assert.equal(DEFAULT_PORT, 4173);

  // --- unit: safe (swallows throws, passes values through)
  assert.equal(safe(() => 1), 1);
  assert.equal(safe(() => {
    throw new Error("x");
  }), undefined);

  // --- unit: a project can override the port, never network exposure or secrets
  const tmp = mkdtempSync(join(tmpdir(), "pi-remote-smoke-"));
  process.once("exit", () => rmSync(tmp, { recursive: true, force: true }));
  const globalCfg = join(tmp, "global.json");
  const projectCfg = join(tmp, "project.json");
  writeFileSync(globalCfg, JSON.stringify({ port: 4173, bind: "127.0.0.1", token: "globaltoken1" }));
  // no project file → global values
  assert.deepEqual(loadConfig({ global: globalCfg }), { port: 4173, bind: "127.0.0.1", token: "globaltoken1" });
  writeFileSync(projectCfg, JSON.stringify({ port: 45990, bind: "tailscale", token: "projecttoken" }));
  assert.deepEqual(loadConfig({ global: globalCfg, project: projectCfg }), {
    port: 45990, bind: "127.0.0.1", token: "globaltoken1",
  });
  assert.deepEqual(loadConfig({ project: projectCfg }), { port: 45990 });
  writeFileSync(projectCfg, JSON.stringify({ port: 99999 }));
  assert.equal(loadConfig({ global: globalCfg, project: projectCfg }).port, 4173);
  // malformed project file → warned, ignored, global survives
  writeFileSync(projectCfg, "{ not json");
  assert.deepEqual(loadConfig({ global: globalCfg, project: projectCfg }), {
    port: 4173, bind: "127.0.0.1", token: "globaltoken1",
  });
  // no files at all → empty
  assert.deepEqual(loadConfig({}), {});
  assert.deepEqual(loadConfig({ global: join(tmp, "missing.json") }), {});

  // Hub settings are global only, and do not override the standalone token.
  writeFileSync(globalCfg, JSON.stringify({ port: 4444, token: "standalone", hub: { bind: "::1", port: "4666", token: "hub-token", autoStart: "never" } }));
  writeFileSync(projectCfg, JSON.stringify({ port: 4555, hub: { bind: "tailscale", port: 4777, token: "ignored-token", autoStart: "always" } }));
  assert.deepEqual(loadConfig({ global: globalCfg, project: projectCfg }), {
    port: 4555, token: "standalone", hub: { bind: "::1", port: 4666, token: "hub-token", autoStart: "never" },
  });
  assert.deepEqual(loadConfig({ project: projectCfg }), { port: 4555 });
  writeFileSync(globalCfg, JSON.stringify({ port: 4444, hub: null }));
  assert.deepEqual(loadConfig({ global: globalCfg }), { port: 4444 });
  assert.match(readConfigFile(globalCfg).hubError!, /hub must be an object/);

  // --- unit: readConfigFile (missing / valid / malformed)
  const missing = readConfigFile(join(tmp, "nope.json"));
  assert.deepEqual(missing, { value: {}, missing: true });
  writeFileSync(globalCfg, JSON.stringify({ port: 4242 }));
  assert.deepEqual(readConfigFile(globalCfg), { value: { port: 4242 }, missing: false });
  writeFileSync(globalCfg, "[[[");
  const bad = readConfigFile(globalCfg);
  assert.equal(bad.missing, false);
  assert.ok(bad.error);
  assert.deepEqual(bad.value, {});

  await checkExtensions();
  await checkHistoryAndPreviews();
  await checkModels();
  await checkSessionActions();

  // --- server lifecycle
  const { bridge, calls, setIdle } = makeBridge();
  assert.throws(() => new RemoteServer(bridge, { bind: "not an IP" }), /bind must be/);
  const server = new RemoteServer(bridge, { port: BASE_PORT, bind: "127.0.0.1" });
  const info = await server.start();
  assert.ok(server.isRunning);
  assert.ok(info.token.length >= 16, "random token should be long");
  const base = `http://127.0.0.1:${info.port}`;
  const T = info.token;

  // static page
  const home = await req(base, "/", { token: T, raw: true });
  assert.equal(home.status, 200);
  assert.match(home.body as string, /pi-remote/);
  assert.equal(home.headers.get("referrer-policy"), "no-referrer");
  assert.equal(home.headers.get("access-control-allow-origin"), null, "no CORS headers on static page");

  // auth (missing token and wrong token both rejected)
  assert.equal((await req(base, "/api/state", {})).status, 401);
  assert.equal((await req(base, "/api/state", { token: "WRONGTOKEN123" })).status, 401);
  const state = await req(base, "/api/state", { token: T });
  assert.equal(state.status, 200);
  assert.equal(state.body.sessionName, "test-session");
  assert.equal(state.body.model, "anthropic/claude-test");
  assert.deepEqual(state.body.clients, []);
  assert.equal(state.body.clientLimit, 5);
  assert.equal(state.body.entries.length, 4, "labels filtered out");
  const assistantEntry = state.body.entries[1];
  assert.equal(assistantEntry.message.content[1].placeholder, true, "images stripped in snapshot");
  const customEntry = state.body.entries[3];
  assert.equal(customEntry.kind, "custom");
  assert.equal(customEntry.customType, "test");
  assert.deepEqual(
    customEntry.content[1],
    { type: "image", mediaType: "image/png", placeholder: true },
    "images stripped from custom entries",
  );
  assert.equal(state.headers.get("access-control-allow-origin"), null, "no CORS headers on data routes");
  assert.deepEqual(state.body.commands.filter((c: any) => c.source === "builtin").map((c: any) => c.name), ["name", "new", "fork"]);
  assert.deepEqual(state.body.commands.filter((c: any) => c.source !== "builtin"), [
    { name: "web", description: "pi-remote: /web [start|stop|…]", source: "extension" },
    { name: "review", description: "prompt template", source: "prompt" },
    { name: "skill:fmt", description: "skill", source: "skill" },
  ], "snapshot lists dispatchable commands");

  // Regression (in-flight message loss on connect): pi commits a message to
  // the session only at message_end, so a streaming assistant message is
  // absent from getBranch(). bridge.inflight supplies it; snapshot() appends
  // it flagged `streaming` so late-connecting clients receive the current
  // message (its message_start was already broadcast and is not replayed).
  {
    (bridge as any).inflight = () => ({
      role: "assistant",
      content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "partial " }],
      timestamp: 99,
    });
    const sInflight: any = await req(base, "/api/state", { token: T });
    const last = sInflight.body.entries[sInflight.body.entries.length - 1];
    assert.equal(last.kind, "message", "in-flight message appended to snapshot");
    assert.equal(last.streaming, true, "in-flight entry flagged streaming");
    assert.equal(last.message.content[1].text, "partial ");
    (bridge as any).inflight = () => null;
    const sCleared: any = await req(base, "/api/state", { token: T });
    assert.ok(
      !sCleared.body.entries.some((e: any) => e.streaming),
      "no streaming entry once in-flight cleared",
    );
  }

  // 404 / 405
  assert.equal((await req(base, "/nope", { token: T })).status, 404);
  assert.equal((await req(base, "/api/message", { token: T })).status, 405);

  // HEAD checks stream availability without joining or building a transcript.
  assert.equal((await req(base, "/api/stream", { method: "HEAD" })).status, 401);
  const probe = await req(base, "/api/stream", { method: "HEAD", token: T });
  assert.equal(probe.status, 200);
  assert.equal(probe.body, "");

  // SSE: hello frame carries snapshot
  const streamRes = await fetch(`${base}/api/stream?t=${T}`, { headers: { accept: "text/event-stream" } });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get("content-type")!, /text\/event-stream/);
  assert.equal(streamRes.headers.get("access-control-allow-origin"), null, "no CORS headers on SSE");
  const { next, cancel } = sseFrames(streamRes);
  const hello = await next();
  assert.equal(hello.event, "hello");
  assert.equal(hello.data.sessionId, "sid-123");
  assert.deepEqual(hello.data.clients, [null], "hello counts its own unnamed stream, not the HEAD probe");
  const view = hello.data.viewId;
  assert.ok(typeof view === "string" && view.length > 0);
  assert.equal(state.body.viewId, view, "snapshots of one view have the same target");

  // SSE: forwarded events (may be coalesced into one chunk — reader must handle both)
  server.forward({ type: "agent", phase: "start" });
  server.forward({ type: "tool_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
  const f2 = await next();
  assert.equal(f2.event, "msg");
  assert.deepEqual(f2.data, { type: "agent", phase: "start" });
  const f3 = await next();
  assert.equal(f3.data.type, "tool_start");

  // Presence is live and scoped to authenticated SSE connections. Normalize
  // whitespace and bidi controls, then limit by code point (not UTF-16 unit).
  const name = encodeURIComponent("  My\r\n\u202ePhone  " + "📱".repeat(40));
  const second = sseFrames(await fetch(`${base}/api/stream?t=${T}&name=${name}`));
  const names = [null, "My Phone " + "📱".repeat(23)];
  const joined = await second.next();
  assert.equal(joined.event, "hello");
  assert.deepEqual(joined.data.clients, names);
  assert.deepEqual((await next()).data, { type: "clients", clients: names, clientLimit: 5 });
  assert.deepEqual((await req(base, "/api/state", { token: T })).body.clients, names);
  await second.cancel();
  assert.deepEqual((await next()).data, { type: "clients", clients: [null], clientLimit: 5 });

  // Regression (write-after-end crash): a stalled SSE client that gets
  // slow-dropped must not leave an ended response in the client set. On
  // Node 22 a write to an ended response does not throw — it emits 'error'
  // (ERR_STREAM_WRITE_AFTER_END) on nextTick; with no 'error' listener that
  // was an unhandled 'error' event → uncaughtException → pi exited on the
  // very next forwarded event. Keep-alive keeps the socket open past
  // res.end(), so pre-fix the response lingered in the set indefinitely.
  {
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      // Detach the fetch-based stream first (its un-read body would backpressure too).
      await cancel();
      assert.equal(
        await waitFor(() => (server as any).clients.size === 0, 2000),
        true,
        "detached stream closed server-side",
      );

      // Raw SSE client that stops reading once connected (stalled client).
      const sock = net.connect(info.port, "127.0.0.1");
      await new Promise<void>((ok, fail) => {
        sock.once("connect", ok);
        sock.once("error", fail);
      });
      sock.write(`GET /api/stream?t=${T} HTTP/1.1\r\nhost: 127.0.0.1\r\naccept: text/event-stream\r\n\r\n`);
      assert.equal(
        await waitFor(() => (server as any).clients.size === 1, 2000),
        true,
        "stalled client connected",
      );
      sock.pause();

      // Big forwards until the slow-client guard drops it (3 consecutive
      // backpressured writes).
      const big = { type: "agent", phase: "start", pad: "x".repeat(256 * 1024) };
      for (let i = 0; i < 80 && (server as any).clients.size > 0; i++) {
        server.forward(big);
      }
      assert.equal((server as any).clients.size, 0, "stalled client dropped by slow-client guard");

      // The event that used to kill pi: forwarded while the ended response
      // was (pre-fix) still registered.
      server.forward({ type: "agent", phase: "end" });
      await new Promise((r) => setTimeout(r, 50)); // let nextTick 'error' fire
      assert.deepEqual(uncaught, [], "write after end must not crash pi (uncaughtException)");
      assert.equal(server.isRunning, true, "server still running after dead-client writes");
      sock.destroy();
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }

  // Hostile clients: nothing the network can do may crash the process. Same
  // bug class as above — async socket/stream 'error' events and floating
  // rejections that outlive the request handler (pi's runner only guards
  // handler execution itself).
  {
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    const onUnrejected = (e: unknown) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnrejected);
    // Dedicated instance so scenarios can stop it mid-flight.
    const sH = new RemoteServer(bridge, { port: BASE_PORT + 400, bind: "127.0.0.1" });
    const infoH = await sH.start();
    const portH = infoH.port;
    const TH = infoH.token;
    const baseH = `http://127.0.0.1:${portH}`;
    const raw = (data: string) =>
      new Promise<net.Socket>((res, rej) => {
        const sock = net.connect(portH, "127.0.0.1");
        sock.once("connect", () => {
          sock.write(data);
          res(sock);
        });
        sock.once("error", rej);
      });
    const firstLine = (sock: net.Socket, ms = 1000) =>
      new Promise<string>((res) => {
        let b = "";
        const onData = (d: Buffer) => {
          b += d;
          const i = b.indexOf("\r\n");
          if (i !== -1) {
            sock.off("data", onData);
            res(b.slice(0, i));
          }
        };
        sock.on("data", onData);
        setTimeout(() => {
          sock.off("data", onData);
          res(b);
        }, ms);
      });
    const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const clients = () => (sH as any).clients.size;
    try {
      // 1. RST mid-body: POST headers + partial body, then destroy.
      (await raw(
        `POST /api/message?t=${TH} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{"text": "par`,
      )).destroy();

      // 2. Malformed HTTP: garbage, truncated request line, unknown method,
      //    oversized header (node replies 431 and drops the socket).
      for (const junk of [
        "GARBAGE\r\n\r\n",
        "GET /api/state HTTP/1.",
        "FOO /api/state HTTP/1.1\r\nhost: x\r\n\r\n",
        `GET /api/state HTTP/1.1\r\nhost: x\r\nbig: ${"x".repeat(64 * 1024)}\r\n\r\n`,
      ]) {
        const sock = await raw(junk);
        await settle(30);
        sock.destroy();
      }

      // 3. Oversized body (> 1MB MAX_BODY) -> 400, not a crash.
      const sock3 = await raw(
        `POST /api/message?t=${TH} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: 1048598\r\n\r\n`,
      );
      sock3.write("x".repeat(1024 * 1024 + 10));
      assert.match(await firstLine(sock3), / 400 /, "oversized body rejected");
      sock3.destroy();

      // 4. RST mid-SSE + forward hammer: writes to a destroyed socket in the
      //    gap before the server processes 'close'.
      const sseSock = await raw(`GET /api/stream?t=${TH} HTTP/1.1\r\nhost: x\r\n\r\n`);
      assert.equal(await waitFor(() => clients() === 1, 2000), true, "SSE client connected");
      sseSock.destroy();
      for (let i = 0; i < 5; i++) sH.forward({ type: "agent", phase: "start", i });
      await settle(50);
      assert.equal(await waitFor(() => clients() === 0, 2000), true, "disconnected SSE client cleaned up");

      // 5. HEAD / (untested path).
      const head = await req(baseH, "/", { method: "HEAD", token: TH, raw: true });
      assert.equal(head.status, 200);

      // 6. MAX_CLIENTS: 6th stream gets 429 and is not registered.
      const socks: net.Socket[] = [];
      for (let i = 0; i < 5; i++) socks.push(await raw(`GET /api/stream?t=${TH} HTTP/1.1\r\nhost: x\r\n\r\n`));
      assert.equal(await waitFor(() => clients() === 5, 2000), true, "5 clients connected");
      const c6 = await raw(`GET /api/stream?t=${TH} HTTP/1.1\r\nhost: x\r\n\r\n`);
      assert.match(await firstLine(c6), / 429 /, "6th client rejected");
      assert.equal((await req(baseH, "/api/stream", { method: "HEAD", token: TH })).status, 429);
      assert.equal(clients(), 5, "429'd client not registered");
      for (const s of [...socks, c6]) s.destroy();
      assert.equal(await waitFor(() => clients() === 0, 2000), true, "all clients cleaned up");

      // A branch switch during body upload must not deliver to the new branch.
      const body = JSON.stringify({ text: "for the previous branch" });
      const upload = await raw(
        `POST /api/message?t=${TH} HTTP/1.1\r\nhost: x\r\nexpect: 100-continue\r\ncontent-length: ${body.length}\r\n\r\n`,
      );
      assert.match(await firstLine(upload), / 100 /);
      sH.refresh("tree");
      upload.write(body);
      assert.match(await firstLine(upload), / 412 /);
      upload.destroy();
      assert.equal(calls.send.length, 0);

      // 7. Stop with in-flight requests: stalled body + live SSE.
      const stalled = await raw(
        `POST /api/message?t=${TH} HTTP/1.1\r\nhost: x\r\ncontent-length: 999999\r\n\r\n`,
      );
      const sse2 = await raw(`GET /api/stream?t=${TH} HTTP/1.1\r\nhost: x\r\n\r\n`);
      assert.equal(await waitFor(() => clients() === 1, 2000), true, "SSE client connected for stop");
      const stopR = await req(baseH, "/api/stop", { method: "POST", token: TH });
      assert.equal(stopR.status, 200);
      stalled.destroy();
      sse2.destroy();
      await settle(400);
      assert.equal(sH.isRunning, false, "stopped with in-flight requests");

      // 8. Double stop is a no-op (no ERR_SERVER_NOT_RUNNING escape).
      await sH.stop();
      assert.equal(sH.isRunning, false);

      // (Re)start for the no-body-read scenarios below.
      const sH2 = new RemoteServer(bridge, { port: BASE_PORT + 401, bind: "127.0.0.1" });
      const infoH2 = await sH2.start();
      const portH2 = infoH2.port;
      const raw2 = (data: string | Buffer) =>
        new Promise<net.Socket>((res, rej) => {
          const sock = net.connect(portH2, "127.0.0.1");
          sock.once("connect", () => {
            sock.write(data);
            res(sock);
          });
          sock.once("error", rej);
        });

      // 9. RST mid-body on a route that never reads the body (405 path).
      (await raw2(
        `POST /api/stream?t=${TH} HTTP/1.1\r\nhost: x\r\ncontent-length: 50\r\n\r\n{"par`,
      )).destroy();

      // 10. Oversized request line (parser must reject, not crash).
      {
        const sock = await raw2(`GET /${"x".repeat(100 * 1024)} HTTP/1.1\r\nhost: x\r\n\r\n`);
        await settle(30);
        sock.destroy();
      }

      await settle(50); // let any nextTick 'error' fire
      assert.deepEqual(uncaught, [], `hostile client crashed the process: ${String(uncaught[0])}`);
      await sH2.stop();
      assert.equal(sH2.isRunning, false);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnrejected);
      try {
        await sH.stop();
      } catch {
        /* already stopped */
      }
    }
  }

  // message send (idle)
  const m1 = await req(base, "/api/message", { method: "POST", token: T, view, body: { text: "from web" } });
  assert.equal(m1.status, 202);
  assert.equal(calls.send.length, 1);
  assert.deepEqual(calls.send[0], { text: "from web", opts: { expandPromptTemplates: true } });
  assert.ok(calls.notified.some((n: string) => n.includes("web")));

  // busy -> send rejected, steer accepted
  setIdle(false);
  const m2 = await req(base, "/api/message", { method: "POST", token: T, body: { text: "again" } });
  assert.equal(m2.status, 409);
  const m3 = await req(base, "/api/message", { method: "POST", token: T, body: { text: "steer me", mode: "steer" } });
  assert.equal(m3.status, 202);
  assert.deepEqual(calls.send[1].opts, { deliverAs: "steer", expandPromptTemplates: true });
  const m4 = await req(base, "/api/message", { method: "POST", token: T, body: { text: "later", mode: "followUp" } });
  assert.equal(m4.status, 202);
  assert.deepEqual(calls.send[2].opts, { deliverAs: "followUp", expandPromptTemplates: true });

  // Slash commands (agent still busy from the m2 test): a registered extension
  // command runs immediately (no 409) and is echoed on the wire; prompt
  // templates, skills, and unknown /text stay messages (409 on send-while-
  // busy, as before).
  {
    const cRes = await fetch(`${base}/api/stream?t=${T}`, { headers: { accept: "text/event-stream" } });
    const cf = sseFrames(cRes);
    assert.equal((await cf.next()).event, "hello");
    for (const text of ["/web hub start", "/web hub status", "/web  HuB stop", "/web pair", "/web restart"]) {
      assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: { text } })).status, 400);
    }
    const c5 = await req(base, "/api/message", { method: "POST", token: T, body: { text: "/web status" } });
    assert.equal(c5.status, 202, "extension command accepted while busy");
    assert.deepEqual(calls.send[calls.send.length - 1], {
      text: "/web status",
      opts: { expandPromptTemplates: true },
    });
    const ev = await cf.next();
    assert.deepEqual(ev.data, { type: "command", text: "/web status", source: "web" }, "command echo on SSE");
    for (const text of ["/web", "/web start"]) {
      assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: { text } })).status, 202);
      assert.equal(calls.send.at(-1)!.text, "/web status", "browser cannot queue a hub launch after stop");
      assert.equal((await cf.next()).data.text, text);
    }
    await cf.cancel();
    assert.equal(await waitFor(() => (server as any).clients.size === 0, 2000), true, "echo stream cleaned up");
  }
  assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: { text: "/nope" } })).status, 409, "unknown /text while busy: 409");
  assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: { text: "/review foo.ts" } })).status, 409, "template while busy (send): 409");
  assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: { text: "/skill:fmt x" } })).status, 409, "skill while busy (send): 409");
  assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: { text: "/web\nstatus" } })).status, 409, "pi splits commands on literal space only");
  const c6 = await req(base, "/api/message", { method: "POST", token: T, body: { text: "/nope", mode: "steer" } });
  assert.equal(c6.status, 202, "unknown /text queued with steer");
  assert.deepEqual(calls.send[calls.send.length - 1].opts, { deliverAs: "steer", expandPromptTemplates: true });

  // bad input
  assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: { text: "  " } })).status, 400);
  assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: "not json" })).status, 400);

  // abort
  const a1 = await req(base, "/api/abort", { method: "POST", token: T, view });
  assert.equal(a1.status, 200);
  assert.equal(calls.aborts, 1);
  setIdle(true);
  assert.equal((await req(base, "/api/abort", { method: "POST", token: T })).status, 409);

  // rebind (session replacement)
  const { bridge: bridge2, calls: calls2, setIdle: setIdle2 } = makeBridge();
  let disposed = 0;
  bridge.dispose = () => disposed++;
  server.detach();
  assert.equal(disposed, 1);
  assert.equal((await req(base, "/api/state", { token: T })).status, 503);
  assert.equal((await req(base, "/api/stream", { token: T })).status, 503);
  assert.equal((await req(base, "/api/stream", { method: "HEAD", token: T })).status, 503);
  assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: { text: "during handoff" } })).status, 503);
  server.rebind(bridge2);
  assert.equal(disposed, 1);
  const state2 = await req(base, "/api/state", { token: T });
  assert.equal(state2.status, 200);
  assert.notEqual(state2.body.viewId, view);
  setIdle2(false);
  for (const stale of [view, state2.body.viewId]) {
    if (stale === state2.body.viewId) server.refresh("tree");
    const opts = { method: "POST", token: T, view: stale };
    assert.equal((await req(base, "/api/message", { ...opts, body: { text: "/web stop" } })).status, 412);
    assert.equal((await req(base, "/api/abort", opts)).status, 412);
  }
  assert.equal(calls2.send.length, 0);
  assert.equal(calls2.aborts, 0);
  setIdle2(true);

  // fixed-token option
  const s2 = new RemoteServer(bridge2, { port: BASE_PORT + 50, bind: "127.0.0.1", token: "fixedtoken123" });
  const info2 = await s2.start();
  assert.equal(info2.token, "fixedtoken123");
  assert.equal((await req(`http://127.0.0.1:${info2.port}`, "/api/state", { token: "fixedtoken123" })).status, 200);
  assert.equal((await req(`http://127.0.0.1:${info2.port}`, "/api/state", { token: "nope-nope-1" })).status, 401);
  await s2.stop();
  assert.equal(s2.isRunning, false);

  // default bind: loopback v4+v6 only — even when a Tailscale iface exists
  const sDefault = new RemoteServer(bridge, { port: BASE_PORT + 200 });
  assert.deepEqual(sDefault.info.binds, ["127.0.0.1", "::1"]);
  const infoD = await sDefault.start();
  assert.equal(infoD.url, `http://localhost:${infoD.port}`);
  assert.equal((await req(`http://localhost:${infoD.port}`, "/api/state", { token: infoD.token })).status, 200);
  assert.equal(
    (await req(`http://[::1]:${infoD.port}`, "/api/state", { token: infoD.token })).status,
    200, "v6 loopback also reachable",
  );
  await sDefault.stop();

  // "tailscale" bind: one server per detected tailnet address, same port
  const sTs = new RemoteServer(bridge, { port: BASE_PORT + 220, bind: "tailscale" });
  const detected = detectTailscaleIps();
  const expected = [detected.v4, detected.v6].filter((x): x is string => x !== undefined);
  const infoTs = await sTs.start();
  assert.deepEqual(infoTs.binds, expected.length ? expected : ["127.0.0.1"]);
  for (const b of infoTs.binds) {
    assert.equal(
      (await req(`http://${urlHost(b)}:${infoTs.port}`, "/api/state", { token: infoTs.token })).status,
      200, `state reachable on ${b}`,
    );
  }
  await sTs.stop();
  assert.equal(sTs.isRunning, false);

  // IPv6 literal bind: single v6 server
  const s6 = new RemoteServer(bridge, { port: BASE_PORT + 230, bind: "::1" });
  const info6 = await s6.start();
  assert.deepEqual(info6.binds, ["::1"]);
  assert.equal((await req(`http://[::1]:${info6.port}`, "/api/state", { token: info6.token })).status, 200);
  await s6.stop();

  // stop via API
  const stopRes = await req(base, "/api/stop", { method: "POST", token: T });
  assert.equal(stopRes.status, 200);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(server.isRunning, false, "server stopped via /api/stop");

  await checkHtmlCache(tmp);

  clearTimeout(watchdog);
  console.log("ok — all pi-remote smoke tests passed");
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});

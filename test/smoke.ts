/**
 * pi-remote smoke test — exercises the server module with a fake session bridge.
 *
 * Run from the repo root:
 *   npm install            # installs jiti (dev dep)
 *   npx jiti test/smoke.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteServer, detectTailscaleIp, detectTailscaleIps, findTailscaleIp, findTailscaleIps, loadConfig, readConfigFile, sanitizeMessage, stripImages, urlHost } from "../extensions/server.ts";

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
      },
    },
  };
  return { bridge, calls, setIdle: (v: boolean) => (idle = v) };
}

// ------------------------------------------------------------------- http

async function req(
  base: string,
  path: string,
  opts: { method?: string; token?: string; body?: any; raw?: boolean } = {},
): Promise<{ status: number; body: any; headers: any }> {
  const url =
    opts.token !== undefined
      ? `${base}${path}${path.includes("?") ? "&" : "?"}t=${encodeURIComponent(opts.token)}`
      : base + path;
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    headers: { "content-type": "application/json" },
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

/**
 * Stateful SSE frame reader: call nextFrame() repeatedly on one stream.
 * Buffers partial/coalesced chunks across calls; skips frames without data (retry, pings).
 */
function sseFrames(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  return async function nextFrame(): Promise<{ event: string; data: any }> {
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

  // --- unit: tailscale detector returns undefined or a full-CGNAT-range ip (100.64.0.0/10)
  const ts = detectTailscaleIp();
  assert.equal(ts === undefined || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ts), true);

  // --- unit: findTailscaleIp over fixture maps (family is 4|6 on Node <17, "IPv4"|"IPv6" on >=18)
  assert.equal(findTailscaleIp({ eth0: [{ family: "IPv4", address: "100.64.3.7" }] as any }), "100.64.3.7");
  assert.equal(findTailscaleIp({ eth0: [{ family: 4, address: "100.127.255.1" }] as any }), "100.127.255.1");
  assert.equal(findTailscaleIp({ eth0: [{ family: "IPv4", address: "192.168.1.5" }] as any }), undefined, "non-CGNAT ignored");
  assert.equal(findTailscaleIp({ eth0: [{ family: "IPv4", address: "100.63.0.1" }] as any }), undefined, "below CGNAT range ignored");
  assert.equal(
    findTailscaleIp({ lo: [{ family: "IPv6", address: "fd7a::1" }] as any, eth0: [{ family: "IPv4", address: "100.80.0.2" }] as any }),
    "100.80.0.2", "IPv6 skipped, CGNAT found",
  );
  assert.equal(findTailscaleIp({} as any), undefined);

  // --- unit: stripImages (content-array helper; non-arrays pass through)
  assert.equal(stripImages("plain text"), "plain text");
  assert.deepEqual(
    stripImages([{ type: "text", text: "hi" }, { type: "image", source: { mediaType: "image/png", data: "z" } }]),
    [{ type: "text", text: "hi" }, { type: "image", mediaType: "image/png", placeholder: true }],
  );

  // --- unit: findTailscaleIps (v4 CGNAT + tailscale* iface v6; link-local skipped)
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
  assert.deepEqual(
    findTailscaleIps({ utun4: [{ family: "IPv4", address: "100.90.0.9", internal: false }] } as any),
    { v4: "100.90.0.9" }, "macOS utun* fallback: v4 only",
  );
  assert.equal(
    findTailscaleIps({
      eth1: [{ family: "IPv4", address: "100.100.110.9", internal: false }],
      tailscale0: [{ family: "IPv4", address: "100.75.9.9", internal: false }],
    } as any).v4,
    "100.75.9.9", "named tailscale* iface wins over stray CGNAT",
  );
  // loopback is never reported, even on a tailscale-named iface
  assert.deepEqual(
    findTailscaleIps({ tailscale0: [{ family: "IPv4", address: "100.75.1.2", internal: true }] } as any),
    {},
  );
  assert.equal(urlHost("100.75.1.2"), "100.75.1.2");
  assert.equal(urlHost("fd7a::1"), "[fd7a::1]");

  // --- unit: loadConfig (pi-convention paths, project overrides global)
  const tmp = mkdtempSync(join(tmpdir(), "pi-remote-cfg-"));
  const globalCfg = join(tmp, "global.json");
  const projectCfg = join(tmp, "project.json");
  writeFileSync(globalCfg, JSON.stringify({ port: 4173, bind: "127.0.0.1", token: "globaltoken1" }));
  // no project file → global values
  assert.deepEqual(loadConfig({ global: globalCfg }), { port: 4173, bind: "127.0.0.1", token: "globaltoken1" });
  // project overrides per-key, global fills the rest
  writeFileSync(projectCfg, JSON.stringify({ bind: "tailscale" }));
  assert.deepEqual(loadConfig({ global: globalCfg, project: projectCfg }), {
    port: 4173, bind: "tailscale", token: "globaltoken1",
  });
  // malformed project file → warned, ignored, global survives
  writeFileSync(projectCfg, "{ not json");
  assert.deepEqual(loadConfig({ global: globalCfg, project: projectCfg }), {
    port: 4173, bind: "127.0.0.1", token: "globaltoken1",
  });
  // no files at all → empty
  assert.deepEqual(loadConfig({}), {});
  assert.deepEqual(loadConfig({ global: join(tmp, "missing.json") }), {});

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

  // --- server lifecycle
  const { bridge, calls, setIdle } = makeBridge();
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
  assert.equal(state.body.entries.length, 4, "labels filtered out");
  const assistantEntry = state.body.entries[1];
  assert.equal(assistantEntry.message.content[1].placeholder, true, "images stripped in snapshot");
  const customEntry = state.body.entries[3];
  assert.equal(customEntry.kind, "custom");
  assert.deepEqual(
    customEntry.content[1],
    { type: "image", mediaType: "image/png", placeholder: true },
    "images stripped from custom entries",
  );
  assert.equal(state.headers.get("access-control-allow-origin"), null, "no CORS headers on data routes");

  // 404 / 405
  assert.equal((await req(base, "/nope", { token: T })).status, 404);
  assert.equal((await req(base, "/api/message", { token: T })).status, 405);

  // SSE: hello frame carries snapshot
  const streamRes = await fetch(`${base}/api/stream?t=${T}`, { headers: { accept: "text/event-stream" } });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get("content-type")!, /text\/event-stream/);
  assert.equal(streamRes.headers.get("access-control-allow-origin"), null, "no CORS headers on SSE");
  const next = sseFrames(streamRes);
  const hello = await next();
  assert.equal(hello.event, "hello");
  assert.equal(hello.data.sessionId, "sid-123");

  // SSE: forwarded events (may be coalesced into one chunk — reader must handle both)
  server.forward({ type: "agent", phase: "start" });
  server.forward({ type: "tool_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
  const f2 = await next();
  assert.equal(f2.event, "msg");
  assert.deepEqual(f2.data, { type: "agent", phase: "start" });
  const f3 = await next();
  assert.equal(f3.data.type, "tool_start");

  // message send (idle)
  const m1 = await req(base, "/api/message", { method: "POST", token: T, body: { text: "from web" } });
  assert.equal(m1.status, 202);
  assert.equal(calls.send.length, 1);
  assert.deepEqual(calls.send[0], { text: "from web", opts: undefined });
  assert.ok(calls.notified.some((n: string) => n.includes("web")));

  // busy -> send rejected, steer accepted
  setIdle(false);
  const m2 = await req(base, "/api/message", { method: "POST", token: T, body: { text: "again" } });
  assert.equal(m2.status, 409);
  const m3 = await req(base, "/api/message", { method: "POST", token: T, body: { text: "steer me", mode: "steer" } });
  assert.equal(m3.status, 202);
  assert.deepEqual(calls.send[1].opts, { deliverAs: "steer" });
  const m4 = await req(base, "/api/message", { method: "POST", token: T, body: { text: "later", mode: "followUp" } });
  assert.equal(m4.status, 202);
  assert.deepEqual(calls.send[2].opts, { deliverAs: "followUp" });

  // bad input
  assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: { text: "  " } })).status, 400);
  assert.equal((await req(base, "/api/message", { method: "POST", token: T, body: "not json" })).status, 400);

  // abort
  const a1 = await req(base, "/api/abort", { method: "POST", token: T });
  assert.equal(a1.status, 200);
  assert.equal(calls.aborts, 1);
  setIdle(true);
  assert.equal((await req(base, "/api/abort", { method: "POST", token: T })).status, 409);

  // rebind (session replacement)
  const { bridge: bridge2 } = makeBridge();
  server.rebind(bridge2);
  const state2 = await req(base, "/api/state", { token: T });
  assert.equal(state2.status, 200);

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

  clearTimeout(watchdog);
  console.log("ok — all pi-remote smoke tests passed");
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});

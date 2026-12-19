# pi-remote — Design

Status: implemented for pi 1.10.0. Companion to `AGENTS.md` (working rules) and `docs/PLAN.md` (roadmap).

## 1. Problem & requirements

See the current pi session **and** control it from a browser, while the terminal (normally a tmux session) keeps working normally.

| Requirement | Resolution |
|---|---|
| Some form of authentication | Per-start random token (or fixed via config), required on all data routes, constant-time compare |
| Use web **and** terminal together | One session, two clients. Web input via `pi.sendUserMessage()` — the same queue as terminal input (send / steer / follow-up / abort) |
| Start/stop at will, default off | Server object only exists between `/web` (or `--web`) and stop/quit. Zero overhead when off |
| Minimal performance/memory overhead | In-process, zero runtime deps, no timers/forwards when no browser is connected, delta-only streaming |
| Access via Tailscale | `--web-bind tailscale` reads the Linux `tailscale0` interface (v4 + v6) and listens on all of them, on no other interface |
| Scope decisions (user-confirmed) | Full web control · current session only · installable pi package · fixed default port 4173 |

## 2. Architecture overview

```
tmux → pi TUI process
         │
         ├─ pi TUI (unchanged, primary client)
         │
         └─ pi-remote extension (in-process)
              │  per instance:  RemoteServer                    ← detached during replacement
              │  per instance:  event subscriptions, pi/ctx     ← re-created on rebind
              │
              └─ node:http server (loopback or tailscale IP)
                   ├─ GET  /              static UI (open, no data)
                   ├─ GET  /api/state     snapshot JSON          (auth)
                   ├─ GET  /api/stream    SSE: hello + events    (auth)
                   ├─ POST /api/message   {text, mode}           (auth)
                   ├─ POST /api/abort                                 (auth)
                   └─ POST /api/stop                                  (auth)
```

### Why an in-process extension (and not the alternatives)

| Option | Verdict |
|---|---|
| **In-process extension** (chosen) | Real-time events at the source; native input path (`sendUserMessage`) with steer/followUp semantics; TUI untouched; zero cost when off |
| Tail `~/.pi/agent/sessions/*.jsonl` | No input path; real-time limited by file appends; session-switch semantics fiddly |
| tmux `pipe-pane` + xterm.js | Pixel-perfect mirror, but input = raw keystrokes (no steer/followUp/stop), couples to tmux |
| `pi --mode rpc` bridge | RPC is a separate process/mode — cannot share the user's live TUI session |

### Key API facts (pi 1.10.0)

- `pi.on()` returns an unsubscribe function. A reload clears the extension module cache.
- `pi.sendUserMessage(content, { deliverAs: "steer" | "followUp" })` sends a real user message; throws if streaming without `deliverAs`.
- The `input` event fires for web-originated messages too, with `source: "extension"` — used to badge message origin.
- `ctx.sessionManager.getBranch()` returns the full current-branch entry list (compaction entries included, nothing deleted by compaction).
- `AssistantMessageEvent` stream events carry a `partial` (full message so far) that grows per token — stripped on the wire (see §6.4).

## 3. Components

### 3.1 `extensions/pi-remote.ts` (entry)

- Registers `/web` command (`start|stop|restart|status|url|config|bind <addr>`; `config` is a read-only provenance display — by pi convention, config files are edited by hand, cf. the bundled `sandbox` extension's `/sandbox`), plus `--web` / `--web-port` / `--web-bind` flags. Start/restart announce only the port (one note, no persistent status-bar entry); the URL(s) with token are on demand via `status` (alias `url`).
- `session_start`: rebind an active listener and push `session_changed` with a fresh snapshot. Only `reason: "startup"` honors `--web` to start a new listener, so an explicit stop persists across session replacement.
- `session_shutdown`: stop on `quit`; otherwise detach and hand off the listener. `/tree` emits `session_tree` without replacement, so refresh the branch separately.
- `attach()` subscribes typed session, agent and tool handlers only while serving. `detach()` removes them on stop or replacement. No partial tool results are forwarded.
- `/web` commands run serially. Start and restart errors are reported via the TUI, not as unhandled promise rejections.
- `note()` wraps every `ctx.ui.*` call — `ctx.ui` may be absent in print/json modes.

### 3.2 `extensions/server.ts` (`RemoteServer`)

- `start()`: one `node:http` server per bound address, **all on the same port** (a server can only bind one address); fallback `port..port+10` rolls back the whole set and retries the next port; 20 s SSE ping (unref'd); token = config token (≥8 chars) or `randomBytes(16)` base64url.
- Bind resolution: literal v4/v6 → that address; `0.0.0.0`/`::` → that wildcard; `tailscale` → detected v4 + v6 (v4 first); default → `127.0.0.1` + `::1` (loopback both stacks, **even when Tailscale is present**).
- `snapshot()`: session metadata (id, file, name, cwd, `provider/modelId`, thinking level, busy, context usage) + branch entries filtered to `message` / `compaction` / `custom_message(display)` with image payloads replaced by `{type:"image", placeholder:true}` (applied to `message` content *and* `custom` entry content — `stripImages`). The in-flight assistant message (if any, from `bridge.inflight`) is appended as a `streaming` entry — it is not in `getBranch()` yet (pi commits at `message_end`), and without it a client connecting mid-stream would miss the current message entirely (its `message_start` was already broadcast; deltas alone are orphaned).
- `handleMessage()`: mode `send` (409 when busy), `steer`, `followUp` → `pi.sendUserMessage`; 1 MB body cap; TUI notification on success.
- `checkAuth()`: `?t=` | `Authorization: Bearer` | `x-pi-remote-token`, length check + `timingSafeEqual`.
- `detectTailscaleIps()`: reads the Linux `tailscale0` interface from `os.networkInterfaces()` (pure Node, no shell-outs) — its v4 plus global (non-link-local) v6. The interface name is the whole signal; the pure `findTailscaleIps(map)` is unit-tested over fixtures.
- Caps concurrent SSE clients at 5 (429 beyond).

### 3.3 `web/index.html` (UI)

Single file, no CDN, no framework.

- Token: URL `?t=` → `sessionStorage`; overlay form when missing or after 401 (token changes on restart).
- `EventSource` with `retry: 2000`; wait for `hello` and a rendered snapshot before enabling controls. On disconnect disable them immediately, show connection status and check for 401 (token overlay) vs transient failure (retry).
- Transcript: user bubbles (source badge: terminal/web), assistant blocks (collapsible live **thinking** + markdown text), tool `<details>` (args + result, error styling), compaction dividers.
- Streaming: `text_delta`/`thinking_delta` appended to buffers, flushed via `requestAnimationFrame`; render the authoritative final message on `message_end`. Error and abort details use plain text in both live and historical messages. Check scroll position before appending or flushing, so large updates follow the bottom only when already near it.
- Composer: Enter = send (idle) or **steer** (busy), Follow-up button (busy), Stop (abort), Stop-server button. All send paths share one pending request guard. A successful response clears only its submitted edit revision. Switching views sets aside the last unsent draft per session in tab memory; restoration is explicit. A live `/reload` of the same session keeps the editor intact.
- Markdown: minimal DOM-building renderer (fenced code, inline code, bold/italic, links, headings, lists, blockquotes, hr). **No `innerHTML` on content** — safe against tool-output-injected markup.

## 4. Lifecycle

```
        /web  |  --web                 /web stop | quit
  OFF ─────────────────────► RUNNING ─────────────────────► OFF
   ▲                          │  ▲
   └──────────────────────────┘  │  (listener handed to the replacement instance)
        session replacement (/new, /resume, /fork, /reload):
        session_shutdown(old) → factory re-run → session_start(new)
        → server.rebind({pi, ctx}) → forward session_changed + snapshot
```

- **Start** is idempotent (`/web` while running → status only); `restart` mints a fresh token unless a fixed one is configured.
- **Rebind** is the critical path: the HTTP server never restarts, so open browser tabs keep their SSE connection; they receive `session_changed` with a full snapshot and re-render.
- **Stop paths**: `/web stop`, `POST /api/stop`, process quit (`session_shutdown reason=quit`), or a handoff left unclaimed for 30 seconds (e.g. the extension was removed).

## 5. Wire protocol

### 5.1 `GET /api/state` (and `hello` SSE frame) — snapshot

```jsonc
{
  "viewId": "…",                         // opaque target for messages and aborts
  "sessionId": "…", "sessionFile": "…" | null, "sessionName": "…" | null,
  "cwd": "/abs/path",
  "model": "provider/modelId" | null,     // custom providers may have URL-style ids
  "thinkingLevel": "off|minimal|low|medium|high|xhigh|max" | null,
  "busy": false,                           // !ctx.isIdle()
  "usage": { "tokens": 0, "contextWindow": 0, "percent": 0 } | null,
  "commands": [ { "name": "…", "description": "…" | null, "source": "extension|prompt|skill" } ],
  "entries": [
    { "kind": "message",    "id": "…", "timestamp": "…", "message": AgentMessage },
    { "kind": "compaction", "id": "…", "timestamp": "…", "summary": "…", "tokensBefore": 0 },
    { "kind": "custom",     "id": "…", "timestamp": "…", "content": "…" },
    { "kind": "message",    "streaming": true, "message": AgentMessage }  // in-flight, see below
  ]
}
```

`AgentMessage.content` image items are replaced by `{ "type": "image", "mediaType": "…", "placeholder": true }`. The same stripping is applied to the content of `custom` entries.

An assistant message that is **currently streaming** is not in the session yet (pi commits at `message_end`), and its `message_start` was already broadcast (SSE has no replay) — so a client connecting mid-stream would otherwise miss it entirely. The extension therefore tracks the in-flight partial (`bridge.inflight`) and the snapshot appends it as a final entry flagged `"streaming": true`. The client renders it as a *live* streaming block, so deltas arriving afterwards append to it and `message_end` finalizes it as usual. Node is single-threaded and the tracker update + `forward()` for one event run in the same synchronous stretch, so a given delta reaches a connecting client either in the snapshot or on the stream — never both, never neither (no dupes, no gaps).

### 5.2 SSE (`GET /api/stream`)

Frames: `event: hello` + `data: <snapshot>` on connect; then `event: msg` + `data: <wire event>`; `: ping` comment every 20 s. Wire events:

| `type` | Fields | Source event |
|---|---|---|
| `message_start` | `message` (sanitized AgentMessage), `source?` (`interactive`\|`rpc`\|`extension`, user msgs only) | `message_start` or first observed assistant partial if start missed |
| `message_delta` | `event: { type: "text_delta"\|"thinking_delta", delta }` | `message_update` (delta-bearing only) |
| `message_end` | `message` (sanitized) | `message_end` |
| `tool_start` | `toolCallId`, `toolName`, `args` | `tool_execution_start` |
| `tool_end` | `toolCallId`, `isError` | `tool_execution_end` |
| `agent` | `phase: start\|end\|settled`, `busy?` (settled) | `agent_start/end/settled` |
| `turn` | `phase: start\|end`, `index` | `turn_start/end` |
| `model` | `model`, `thinkingLevel` | `model_select` |
| `thinking` | `level` | `thinking_level_select` |
| `session_name` | `name` | `session_info_changed` |
| `compact` | `reason` | `session_compact` |
| `input` | `source`, `streamingBehavior`, `preview` (≤120 chars) | `input` |
| `command` | `text` (the /cmd line as sent), `source` ("web") | extension (a `POST /api/message` that dispatches a registered extension command) |
| `session_changed` | `reason` (`new`/`resume`/`fork`/`reload`/`tree`), `snapshot` | extension (on rebind or branch navigation) |

Tool output arrives only as sanitized `toolResult` messages. If the browser missed `tool_start`, it creates a block from the result. The extension does not subscribe to `tool_execution_update`, whose raw partial results can include images.

Client rule: on `hello` or `session_changed` → full re-render; `streaming` snapshot entries render as a live streaming assistant block. When `/web` itself starts during a response, the first observed partial supplies `message_start` **instead of** its already included delta. The `message_end` payload replaces the buffered text and thinking, or creates a complete block if even the partial was missed.

### 5.3 HTTP API

| Route | Auth | Success | Errors |
|---|---|---|---|
| `GET /` | no | 200 HTML (`Referrer-Policy: no-referrer`) | — |
| `GET /api/state` | yes | 200 snapshot | 401 |
| `GET /api/stream` | yes | 200 SSE | 401, 429 (>5 clients) |
| `POST /api/message` `{text, mode?}` | yes | 202 `{ok, mode}` | 400 (bad body/text), 401, 409 (`send` while busy — except extension commands, which run immediately), 412 (stale view), 503 (send failed, e.g. stale session during replacement) |
| `POST /api/abort` | yes | 200 | 409 (idle), 412 (stale view), 500 |
| `POST /api/stop` | yes | 200 (server stops ~50 ms later) | 401 |

The browser sends `X-Pi-Remote-View: <viewId>` from its rendered snapshot on `/api/message` and `/api/abort`. The ID is stable across ordinary messages and reconnects, but changes on rebind or `/tree` (even if the session ID stays the same). Mismatches return 412 without acting. This precondition is **not** authentication; direct API calls without the header still target the current view and require a token.

Non-matching: 404; wrong method: 405. During handoff, authenticated session routes return 503, but `/api/stop` remains available. A message request crossing a session change or branch switch while reading its body is rejected (503 for replacement, 412 for branch change).

Slash-command dispatch (TUI parity): `text` is sent via `pi.sendUserMessage(text, { expandPromptTemplates: true, … })`, so the web composer behaves like the TUI input — a registered **extension command** (`/web …`) is executed immediately, even while the agent is streaming (that is why the 409 busy check is skipped for it); **skill** (`/skill:name`) and **prompt template** (`/name`) references expand into a user message; unknown `/text` is sent as a literal message. pi's built-in TUI commands (`/new`, `/model`, …) are not dispatchable through this path — they are TUI-only. The dispatchable set is exposed in the snapshot's `commands` (from `pi.getCommands()`). Because an executed command commits no transcript entry, the server emits the `command` wire event so clients can show what was dispatched.

## 6. Design decisions & rationale

1. **SSE over WebSocket.** Server→client is 95% of the traffic; the only client→server needs are small POSTs. SSE needs zero deps, gets browser auto-reconnect (`retry:`), and plays well with proxies.
2. **Delta-only streaming, with the in-flight message in the snapshot.** `message_update` carries a growing `partial` snapshot — forwarding it whole would make long responses O(n²) on the wire. Only `{type, delta}` is forwarded. Reconnects re-snapshot, and the snapshot *includes* the in-flight assistant message (`bridge.inflight`, flagged `streaming`) — otherwise a mid-stream connect would lose the current message: pi commits it only at `message_end`, and its `message_start` is a fire-once broadcast. (This was the "current message missing until the next one" bug, 2026-08-21.)
3. **Detached listener handoff.** A module variable cannot survive `/reload`. On replacement, unsubscribe and clear the bridge, then temporarily store the listener on `globalThis` under a `Symbol.for` key scoped to the extension file. The matching `session_start` takes it, cancels the 30-second cleanup timer, attaches a fresh bridge and refreshes connected clients. No session credentials are written to disk for this handoff.
4. **Snapshot from `getBranch()`, not `buildContextEntries()`.** The web view shows the *whole* transcript (including pre-compaction messages with compaction dividers), not just what the LLM currently sees.
5. **Token = capability.** Full agent control (it can run bash) travels with the token, so: loopback default, random per start, constant-time compare, and Tailscale binding as the remote-access mode (tailnet ACLs + token). A fixed token is supported via config for phone ergonomics — documented as a deliberate trade-off.
6. **Global credentials and network exposure.** `configPaths` resolves `<agent-dir>/extensions/pi-remote.json` and, only when `ctx.isProjectTrusted()`, `<cwd>/.pi/pi-remote.json`. Pi can auto-trust a directory containing only the latter, so `loadConfig` takes only a valid `port` from it. The global file supplies `bind` and `token`. Command args and explicitly set `--web` flags take precedence; defaults apply last.
6. **Tailscale detection in pure Node** (read the `tailscale0` interface) instead of shelling out to `ip`/`tailscale` — no dependency on the tailscale CLI. Linux-only by scope decision (the user runs modern Linux); other platforms can still bind via explicit IP literals, which is all the code needs.
7. **`note()`-guarded UI calls.** The extension loads in print/json modes where `ctx.ui` may be absent; any throw there must not break the host session.
8. **Fixed default port 4173 + +10 fallback.** Predictable URL for muscle memory and SSH-tunnel docs; fallback avoids hard failure when a neighbor process holds the port.
9. **Static page is unauthenticated; data routes are not.** The HTML contains no session data; this keeps the token out of page markup while still requiring it for anything meaningful. CORS headers are deliberately absent on every route: the UI is same-origin, so a cross-origin page can't read the stream or send messages. (With a known token a direct request works the same way anyway — this shrinks surface, it is not the security gate.) The page is served with `Referrer-Policy: no-referrer` because the URL carries the token (`?t=`), and the web UI strips `?t=` from the URL bar via `history.replaceState` after moving it to `sessionStorage`.
10. **Client-side markdown is DOM-built.** Tool output is untrusted (can contain attacker text); building nodes with `textContent`/`createElement` avoids XSS without a sanitizer dependency.
11. **Slash-command parity with the TUI, not a second command channel.** The composer dispatches `/cmd` through the same `sendUserMessage({ expandPromptTemplates: true })` path as terminal input rather than a dedicated command route: one code path, pi's own semantics (immediate execution even mid-stream, template/skill expansion, unknown names as literal text), and the web can never do what the TUI cannot. The `command` echo event exists only because an executed command otherwise produces no transcript entry — it is a UI affordance, not session state.

## 7. Known limitations

- No image rendering on the web (stripped, placeholder only); no image *upload* from the composer.
- Long model names may be truncated in the header. Hover for the full metadata.
- Tool output is final-only; a mid-tool connection may lack the arguments.
- One session only (explicit scope decision); no session picker.
- Browser rendering verified via Playwright headless Chromium (desktop 1280×800, mobile 390×844, token overlay, thinking toggle, composer input); no real-device (touch/phone-on-tailnet) check yet.
- No HTTPS. Tailscale encrypts traffic between peers; plain HTTP outside that tunnel has no transport encryption.
- Web composer dispatches `/` commands (extension commands, prompt templates, skills) with TUI semantics and shows a `command` echo for executed extension commands. pi's **built-in TUI commands** (`/new`, `/model`, `/compact`, …) are terminal-only — they are not part of `pi.getCommands()` and cannot be dispatched through `sendUserMessage`.

## 8. Performance budget

| State | Cost |
|---|---|
| Off (default) | Registration of 1 command + 3 flags + 2 lifecycle handlers. No sockets, timers, or files touched. |
| On, 0 browsers | One idle `node:http` server per bound address (default: 2 — loopback v4 + v6; `tailscale`: 1–2). `forward()` early-returns before JSON serialization. |
| On, N≤5 browsers | 20 s ping writes; per-token SSE frames ~10–50 B; one snapshot per connect/reconnect (O(transcript size)); snapshot images stripped |

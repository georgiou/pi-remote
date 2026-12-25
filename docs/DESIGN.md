# pi-remote — Design

Status: implemented for pi 1.10.0. Companion to `AGENTS.md` (working rules) and `docs/PLAN.md` (roadmap).

## 1. Problem & requirements

See the current pi session **and** control it from a browser, while the terminal (normally a tmux session) keeps working normally.

| Requirement | Resolution |
|---|---|
| Some form of authentication | Per-start random token (or fixed via config), required on all data routes, constant-time compare |
| Use web **and** terminal together | One session, two clients. Web input via `pi.sendUserMessage()` — the same queue as terminal input (send / steer / follow-up / abort) |
| Start/stop at will, default off | No listener until explicitly requested. Session resources stop on quit; a detached hub lasts until `/web hub stop` or termination. |
| Minimal performance/memory overhead | In-process, zero runtime deps, paged history, assistant deltas and batched text previews only while clients are connected |
| Access via Tailscale | `--web-bind tailscale` reads the Linux `tailscale0` interface (v4 + v6) and listens on all of them, on no other interface |
| Scope | Full web control · current session per process · optional dashboard of paired processes · one installable pi package · default port 4173 |

## 2. Architecture overview

Standalone topology below. In hub mode (§5.4), only the hub (background or dedicated) listens on TCP; each agent opens an authenticated Unix connection to it instead of listening.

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
                   ├─ GET  /api/state     full snapshot JSON     (auth)
                   ├─ GET  /api/history   older entries          (auth + view)
                   ├─ GET  /api/stream    SSE: hello + events    (auth)
                   ├─ HEAD /api/stream    check availability     (auth)
                   ├─ GET  /api/models    picker options         (auth + view)
                   ├─ POST /api/model     session model/level    (auth + view)
                   ├─ POST /api/session   new or fork            (auth + view)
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
- The `input` event fires for web-originated messages too, with `source: "extension"` — used for the message origin tooltip.
- `ctx.sessionManager.getLeafEntry()` and `getEntry(parentId)` walk the same history as `getBranch()` without building the entire branch first.
- `AssistantMessageEvent` stream events carry a `partial` (full message so far) that grows per token — stripped on the wire (see §6.4).

## 3. Components

### 3.1 `extensions/pi-remote.ts` (entry)

- Registers `/web` command (`start|standalone|stop|restart|status|url|config|bind <addr>|pair|hub [start|restart|status|pair|stop]`; `config` is a read-only provenance display — by pi convention, config files are edited by hand, cf. the bundled `sandbox` extension's `/sandbox`), plus `--web` / `--web-hub-server` / `--web-port` / `--web-bind` flags. Start notices omit credentials. Use `/web status` (alias `url`) for the current service, `/web hub status` for a detached hub.
- `session_start`: rebind an active listener and push `session_changed` with a fresh snapshot. Only `reason: "startup"` honors `--web` to start a new listener, so an explicit stop persists across session replacement.
- `session_shutdown`: stop on `quit`; otherwise detach and hand off the listener. `/tree` emits `session_tree` without replacement, so refresh the branch separately.
- `attach()` subscribes typed session, agent and tool handlers only while serving. `detach()` removes them on stop or replacement. Only a bounded text preview is extracted from top-level tool updates, never the raw partial result.
- `/web` start/stop commands run serially. Start and restart errors are reported via the TUI, not as unhandled promise rejections. A browser-initiated session replacement must run outside that queue (§6).
- `note()` wraps every `ctx.ui.*` call — `ctx.ui` may be absent in print/json modes.

### 3.2 `extensions/server.ts` (`RemoteServer`)

- `start()`: one `node:http` server per bound address, **all on the same port** (a server can only bind one address); fallback `port..port+10` rolls back the whole set and retries the next port; 20 s SSE ping (unref'd); token = config token (≥8 chars) or `randomBytes(16)` base64url.
- Bind resolution: literal v4/v6 → that address; `0.0.0.0`/`::` → that wildcard; `tailscale` → detected v4 + v6 (v4 first); default → `127.0.0.1` + `::1` (loopback both stacks, **even when Tailscale is present**).
- `snapshot()`: session metadata (id, file, name, cwd, `provider/modelId`, thinking level, busy, context usage) + branch entries filtered to `message` / `compaction` / `custom_message(display)` with image payloads replaced by `{type:"image", placeholder:true}` (applied to `message` content *and* `custom` entry content — `stripImages`). The in-flight assistant message (if any, from `bridge.inflight`) is appended as a `streaming` entry — it is not in `getBranch()` yet (pi commits at `message_end`), and without it a client connecting mid-stream would miss the current message entirely (its `message_start` was already broadcast; deltas alone are orphaned).
- `extensions/transcript.ts` defines the shared projection for live and saved messages. `extensions/subagents.ts` consumes the optional pi-subagents fleet API. Only an active SSE audience starts the custom-message check and fleet subscription; they are shared by all tabs watching a session.
- `handleModel()`: resolve the requested provider and model ID against the current session's choices, validate the requested level with pi's host-provided `getSupportedThinkingLevels`, then use `pi.setModel` and/or `pi.setThinkingLevel`. Neither setter writes global settings.
- `handleMessage()`: mode `send` (409 when busy), `steer`, `followUp` → `pi.sendUserMessage`; 1 MB body cap; TUI notification on success.
- `checkAuth()`: `?t=` | `Authorization: Bearer` | `x-pi-remote-token`, length check + `timingSafeEqual`.
- `detectTailscaleIps()`: reads the Linux `tailscale0` interface from `os.networkInterfaces()` (pure Node, no shell-outs) — its v4 plus global (non-link-local) v6. The interface name is the whole signal; the pure `findTailscaleIps(map)` is unit-tested over fixtures.
- Caps concurrent SSE streams at 5 (429 beyond). Tracks optional labels and backpressure per response. `HEAD /api/stream` checks access and capacity without opening a stream or building a snapshot.

### 3.3 `web/index.html` (UI)

Single file, no CDN, no framework.

- Standalone token: URL `?t=` → `sessionStorage`; overlay form when missing or after 401 (token changes on restart). Hub pages instead use the browser's HTTP Basic authentication; the script never receives the network key.
- `EventSource`: wait for a rendered `hello` before enabling controls. On disconnect disable them immediately, hide the stale client count and show connection status. See §6.1 for retries.
- Header: shorten model IDs longer than 40 code points, preferring the last path component; keep full metadata in the tooltip. The client count expands to a list of labels and warns at capacity. The optional `name` URL parameter survives removal of `t` and is sent on each stream request.
- Session controls: the name opens a rename dialog. New and Fork require explicit confirmation while idle. `/fork` lists loaded user messages newest first, while a row’s Fork button selects it directly. The requesting tab restores only the selected text, never images, after the POST’s target `viewId` matches the replacement snapshot, in either arrival order. Other tabs follow the session without receiving this draft.
- Model button: while idle, open a native dialog with the current selection, optional local filter for long lists, and supported thinking levels. Apply explicitly. Discard the list on close, disconnect, or replacement snapshot. A new run or external model/level change dismisses unsaved edits. Existing `model` and `thinking` SSE events update every tab; an HTTP reply never overwrites newer metadata.
- Transcript: right-aligned user bubbles (terminal/web tooltip, Fork on hover, focus or touch), plain assistant replies with screen-reader labels (collapsible live **thinking** + markdown text), tool `<details>` (args, live text preview, final result, error styling), compaction dividers. **Load older messages** inserts a fragment with its own tool lookup, keeping existing DOM, open tools, drafts and live streams intact. Adjust scroll position by the height change. Cancel outstanding page requests on disconnect or replacement snapshot.
- When scrolled away from the bottom, a floating **↓** resumes following. Highlight it for new transcript output, not metadata or filtered activity. A **Working…** label in the header reflects the connected agent's busy state when both filters are active.
- Copy controls use the final assistant's original text blocks (not rendered HTML, thinking or tool arguments) or the contents of a single fenced code block. Write only on click. If the Clipboard API is unavailable or denied, try copying from a selected read-only text area and leave it open for manual copy if necessary.
- **⋯ → Hide thinking** and **Hide tools** are independent browser preferences (`pir-hide-thinking` and `pir-hide-tools` in local storage). Each defaults to the old `pir-text-only` value, otherwise off. CSS hides the selected rows, including empty assistant turns when thinking is hidden. Both together retain the text-only dividers. Toggling keeps the reader at the bottom or anchors the first surviving content in view. Disclosures remain mounted and receive updates. This is not redaction; the wire data and session are unchanged.
- Streaming: `text_delta`/`thinking_delta` appended to buffers, flushed via `requestAnimationFrame`; render the authoritative final message on `message_end`. Error and abort details use plain text in both live and historical messages. Check scroll position before appending or flushing, so large updates follow the bottom only when already near it.
- Composer: one action button sends or steers a draft; with no draft it stops a busy run or stays disabled when idle. Enter sends/steers, Shift+Enter inserts a newline, Ctrl/Cmd+Enter queues a follow-up while busy. Escape dismisses open UI before aborting. The header overflow menu offers follow-up, abort, new, fork and stop server/disconnect. All send paths share one pending request guard. A successful response clears only its submitted edit revision. Switching views sets aside the last unsent draft per session in tab memory (64 sessions per agent, 128 inactive routes, prefer scroll-only eviction and confirm before dropping an agent’s drafts); restoration is explicit. A live `/reload` of the same session keeps the editor intact.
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
- **Rebind** is the critical path: the HTTP server never restarts, so open browser tabs keep their SSE connection; they receive `session_changed` with a fresh first page and re-render.
- **Stop paths**: `/web stop`, `POST /api/stop`, process quit (`session_shutdown reason=quit`), or a handoff left unclaimed for 30 seconds (e.g. the extension was removed).

## 5. Wire protocol

### 5.1 `GET /api/state` (and `hello` SSE frame) — snapshot

```jsonc
{
  "viewId": "…",                         // opaque target for history and session-bound actions
  "clients": [null, "iPad"],             // one label per open stream; null if unnamed
  "clientLimit": 5,
  "older": "…" | null,                   // opaque cursor; null at the root
  "toolPreviews": [{ "toolCallId": "…", "text": "…" }], // last published previews
  "fleet": { "totalActive": 1, "entries": [{ "agent": "scout", "role": "…", "activity": "…", "model": "…", "tokens": 100 }] } | null,
  "sessionId": "…", "sessionFile": "…" | null, "sessionName": "…" | null,
  "cwd": "/abs/path",
  "model": "provider/modelId" | null,     // custom providers may have URL-style ids
  "thinkingLevel": "off|minimal|low|medium|high|xhigh|max" | null,
  "busy": false,                           // !ctx.isIdle()
  "usage": { "tokens": 0, "contextWindow": 0, "percent": 0 } | null,
  "commands": [ { "name": "…", "description": "…" | null, "source": "extension|prompt|skill|builtin" } ],
  "entries": [
    { "kind": "message",    "id": "…", "timestamp": "…", "message": AgentMessage },
    { "kind": "compaction", "id": "…", "timestamp": "…", "summary": "…", "tokensBefore": 0 },
    { "kind": "custom",     "id": "…", "timestamp": "…", "customType": "…", "content": "…" },
    { "kind": "message",    "streaming": true, "message": AgentMessage }  // in-flight, see below
  ]
}
```

`hello` and `session_changed.snapshot` include the newest 100 filtered entries in chronological order, plus any in-flight assistant. If a page would start with tool results, walk farther to include the corresponding assistant (hard limit 200 entries). When `older` is present, include the last reading for this view or unknown counts with the model's context limit, if available. Write the paged snapshot before scheduling pi's full-branch context projection. Run start and message completion mark the reading stale but keep it visible. After a paged connection, view refresh or completed turn, coalesce stale reads into one deferred `usage` update shared by all viewers. During a long turn, the existing one-second session check also flushes pending updates after messages and tool results. A separate pending flag keeps a concurrent snapshot from consuming an update owed to other tabs. Clean ticks and streaming deltas don't compute usage: pi estimates from committed entries, not partial output. Cancel pending reads on last disconnect, view changes and detach. Settled, model and compaction events replace the reading immediately for all viewers, or just invalidate if nobody is subscribed. Never carry numbers across a view, model or compaction boundary. Direct `GET /api/state` still returns the full branch with `older: null`.

`AgentMessage` here is a display projection, not a raw pi object. User, assistant and tool-result rows carry role, timestamp and content. Assistants retain provider, model, stop reason and error text; tools retain call ID, name, error flag, optional duration in ms and **only** the string `details.diff` for `edit`. Don't forward nested tool events, nested-call records, provider signatures, arbitrary tool details or unknown content blocks. Content is a string or an array of text and image placeholders; only assistant content may include unredacted thinking text and tool calls. Replace image blocks with `{ "type": "image", "mediaType": "…", "placeholder": true }` in messages, displayed custom entries and structured tool arguments. Tool arguments themselves are visible, with a 10,000-value / 32-level copy limit.

An assistant message that is **currently streaming** is not in the session yet (pi commits at `message_end`), and its `message_start` was already broadcast (SSE has no replay) — so a client connecting mid-stream would otherwise miss it entirely. The extension therefore tracks the in-flight partial (`bridge.inflight`) and the snapshot appends it as a final entry flagged `"streaming": true`. The client renders it as a *live* streaming block, so deltas arriving afterwards append to it and `message_end` finalizes it as usual. Node is single-threaded and the tracker update + `forward()` for one event run in the same synchronous stretch, so a given delta reaches a connecting client either in the snapshot or on the stream — never both, never neither (no dupes, no gaps).

### 5.2 SSE (`GET /api/stream`)

Frames: `event: hello` + `data: <snapshot>` on connect; then `event: msg` + `data: <wire event>`; `: ping` comment every 20 s. Wire events:

| `type` | Fields | Source event |
|---|---|---|
| `clients` | `clients`, `clientLimit` (as in snapshot) | stream opened, closed or dropped |
| `custom` | `entries` (chronological `kind: custom` rows as in snapshot) | newly committed, displayed custom messages |
| `subagents` | `fleet` (replacement summary or null) | pi-subagents RPC v1 fleet change |
| `message_start` | `message` (sanitized AgentMessage), `source?` (`interactive`\|`rpc`\|`extension`, user msgs only), `forkId?` (live user row) | `message_start` or first observed assistant partial if start missed |
| `message_delta` | `event: { type: "text_delta"\|"thinking_delta", delta }` | `message_update` (delta-bearing only) |
| `message_end` | `message` (sanitized) | `message_end` |
| `tool_start` | `toolCallId`, `toolName`, `args` | `tool_execution_start` |
| `tool_preview` | `updates: [{toolCallId, text}]` (replace each listed tail) | batched `tool_execution_update` |
| `tool_end` | `toolCallId`, `isError` | `tool_execution_end` |
| `agent` | `phase: start\|end\|settled`, `busy?`, `usage?` (settled) | `agent_start/end/settled` |
| `turn` | `phase: start\|end`, `index` | `turn_start/end` |
| `usage` | `usage` (same shape as snapshot) | deferred `ctx.getContextUsage()` after paged snapshot, saved messages or turn |
| `model` | `model`, `thinkingLevel`, `usage?` | `model_select` |
| `thinking` | `level` | `thinking_level_select` |
| `session_name` | `name` | `session_info_changed` |
| `compact` | `reason`, `usage?` | `session_compact` |
| `input` | `source`, `streamingBehavior`, `preview` (≤120 chars) | `input` |
| `command` | `text` (the /cmd line, or `/name`), `source` ("web"), `result?` (plain-text session name or usage) | `POST /api/message` dispatching an extension command or `/name` |
| `web_status` | `text` (running state, binds and port), `urls: [{base, label?}]` (no tokens) | `showStatus` from terminal or web |
| `session_changed` | `reason` (`new`/`resume`/`fork`/`reload`/`tree`/`sync`), `snapshot` | extension (on rebind or branch navigation) |

**Extension messages.** Only `custom_message` or `role: custom` with `display === true` may produce `kind: custom`. Never send `pi.appendEntry()` data, raw custom message hooks or extension renderers. While watching, compare the session leaf once per second, before the next message starts and before adding another viewer. Follow new parent links back to the previous leaf, never the whole branch. On a discontinuity or more than 100 new entries refresh the current page (`sync`). The type is a compact text label and content uses the same DOM-only Markdown renderer as assistant text.

**Subagents.** On first stream, subscribe to `subagents:rpc:v1:ready` and issue `ping` on `subagents:rpc:v1:request` via `pi.events`. Require matching pi session ID and `fleetStatus.version === 1`. Subscribe before the first untargeted `status` read. Background `subagent:{jobs-changed,async-started,async-complete,child-status,process-terminal}` events and foreground `subagent` / `subagent_workflow` tool activity invalidate status. Coalesce over 250 ms with one outstanding read and a trailing refresh; use per-request UUID replies with a four-second timeout. Send at most 16 display rows (only `agent` required) and the total count. No status text, run IDs, raw snapshots, files, management operations or browser-selected RPC calls. No periodic job polling. `fleet` is null until available, on failure, when inactive or without viewers. No subagent requests from dashboard polling. Clear timers, pending replies, listeners and cached data on last disconnect, view change or detach.

The composer displays pi's snapshot `usage` and refreshes it from events carrying the same field. Null hides the line; null `tokens` or `percent` after compaction display as `?`.

`web_status` is the result of `/web status`, `/web url`, or `/web [start]` while already running. It is separate from the web-originated `command` echo. All connected tabs display the token-free addresses as text. Only on an explicit copy action does the browser append its own URL-encoded token locally. The terminal still prints the full URLs. Neither the command echo nor the status result is stored in the session, and other TUI notifications are not forwarded.

`clients` lists authenticated SSE connections, not unique people or devices. The joining stream is counted in its `hello`; existing streams receive a `clients` event. On removal the server sends the remaining list, deferring the update until any in-progress broadcast finishes. Labels come only from the optional `name` query parameter. Whitespace, control characters and bidi controls collapse to spaces; labels are trimmed and capped at 32 Unicode code points. These are untrusted display strings, not identities. Render as text only.

The browser reads `{type: "toolCall", id, name, arguments}` from finalized assistant content, including history. It matches `id` to `toolCallId` on live `tool_start` and `toolResult` messages. Calls stay in request order even if results arrive out of order. The pending lookup ends at the final result so later calls can reuse IDs. Expanding a row formats the arguments on demand; edit results also show `details.diff` when supplied. Without arguments, the row previews the first line of the result instead.

Tool previews are temporary **replacements**, not deltas. While a client is connected, inspect at most the last 16 content blocks per top-level update, accepting only `type: "text"` strings. Never forward the raw partial, image blocks, nested tool output, arguments or details in a preview. One on-demand 250 ms timer batches changed tails for up to eight tools. Strip terminal escape sequences from the last 2,048 UTF-16 units and render as plain text. Closed rows cache the latest text without rendering it. Tool completion cancels pending output; the sanitized `toolResult` is authoritative. Clear previews on agent end, branch change, detach, stop or last disconnect.

Client rule: on `hello` or `session_changed` → full re-render; `streaming` snapshot entries render as a live streaming assistant block. When `/web` itself starts during a response, the first observed partial supplies `message_start` **instead of** its already included delta. The `message_end` payload replaces the buffered text and thinking, or creates a complete block if even the partial was missed.

### 5.3 HTTP API

| Route | Auth | Success | Errors |
|---|---|---|---|
| `GET /` | no | 200 HTML (`Referrer-Policy: no-referrer`) | — |
| `GET /api/state` | yes | 200 full snapshot | 401, 503 |
| `GET /api/history?cursor=…` | yes + view | 200 `{viewId, entries, older}` | 400 (unknown cursor), 401, 412 (missing/stale view), 503 |
| `GET /api/stream` (`name` optional) | yes | 200 SSE | 401, 429 (full), 503 (handoff) |
| `HEAD /api/stream` | yes | 200, no body or registration | 401, 429 (full), 503 (handoff) |
| `GET /api/models` | yes + view | 200 `{current, models}` (see below) | 401, 412 (missing/stale view), 503 |
| `POST /api/model` `{current, provider, id, thinkingLevel?}` | yes + view | 200 `{current}` (effective selection) | 400 (bad selection/level), 401, 409 (busy or switch in progress), 412 (stale view/selection), 503 (handoff or pi rejected the change) |
| `POST /api/session` `{action: "new"\|"fork", confirmed: true, entryId?}` | yes + view | 200 `{ok, viewId}` (replacement view) | 400 (invalid request/target), 401, 409 (busy, concurrent or cancelled), 412 (missing/stale view), 503 (handoff/failure) |
| `POST /api/message` `{text, mode?}` | yes | 202 `{ok, mode, command?, sessionName?}` | 400 (bad body/text), 401, 409 (`send` while busy or non-command during a model change — extension commands still run immediately), 412 (stale view), 503 (send failed, e.g. stale session during replacement) |
| `POST /api/abort` | yes | 200 | 409 (idle), 412 (stale view), 500 |
| `POST /api/stop` | yes | 200 (server stops ~50 ms later) | 401 |

For `/api/history`, send the previous `older` value as `cursor` and the **required** `X-Pi-Remote-View` header. The server accepts only cursors it issued while walking this view. Each points to the next older entry, so new appends cannot shift the page boundary. The cursor set is discarded on detach or `/tree`. Never look up arbitrary client-supplied entry IDs: they could belong to abandoned branches.

Both model routes require `X-Pi-Remote-View: <viewId>`. `GET /api/models` returns `current: {provider, id, thinkingLevel} | null` and `models: [{provider, id, levels: string[], preferred?: string}]`. `preferred` is the optional scoped thinking level. Provider and ID are separate strings because either can contain `/`. The client echoes `current` unchanged in `POST /api/model` as a precondition alongside the desired provider, ID and optional level. On a switch, an omitted level uses the scoped preference if present, otherwise pi's normal per-model/default behavior. A level-only edit skips `pi.setModel` so the model's defaults aren't reapplied.

`POST /api/session` requires `X-Pi-Remote-View` and `confirmed: true`. A fork also requires the user row's `entryId` (historical `entry.id` or live `message_start.forkId`). Only on a fork request, walk parent pointers from the current leaf to verify the target belongs to this branch and is a user message. Pi appends the live message object **after** `message_end`, so a weak map associates it with a temporary ID without retaining content or matching repeated text. The map is reset on detach and branch switch. Competing messages, model changes and switches return 409 during a switch, or 503 while detached.

The browser sends `X-Pi-Remote-View: <viewId>` from its rendered snapshot on `/api/message` and `/api/abort`. The ID is stable across ordinary messages and reconnects, but changes on rebind or `/tree` (even if the session ID stays the same). Mismatches return 412 without acting. This precondition is **not** authentication. Direct message and abort requests without the header still target the current view and require a token.

Non-matching: 404; wrong method: 405. During handoff, authenticated session routes return 503, but `/api/stop` remains available. A message, model or session request crossing a session change or branch switch while reading its body is rejected (503 for replacement, 412 for branch change).

The snapshot adds three `builtin` commands to `pi.getCommands()`. `/name` reads the session name; `/name <name>` and the rename dialog use `pi.setSessionName` (trimmed, newlines flattened, at most 200 UTF-16 units, no control or bidi-control characters). Pi emits `session_info_changed` for all tabs. The `command` result also works for a query or unchanged name. `/new` and `/fork` open browser confirmations; a raw message POST cannot trigger these switches. Ordinary `text` still goes through `pi.sendUserMessage(text, { expandPromptTemplates: true, … })`: registered extension commands execute immediately, skills and templates expand into messages, and unknown `/text` stays literal. `command: true` in the HTTP reply suppresses misleading queue notifications for immediate commands.

### 5.4 Optional hub (`extensions/hub.ts`)

`/web`, `/web start`, `/web restart` and startup `--web` check the private socket first. Only an absent socket **and** no `PI_REMOTE_HUB_PAIR` allow the global `hub.autoStart` policy. `ask` (default) displays a selector; cancel, Esc or no UI never creates a listener or replaces a running service. `never` chooses standalone; `always` starts a detached hub and joins it. `/web standalone` and `/web bind` bypass discovery. `/web hub start` explicitly starts and joins a new hub, never overwriting a socket. `/web` while already running still just shows status. Browser commands cannot administer hubs or change sharing mode.

**Listener replacement.** Verify a new agent link before stopping the old one; reuse identical live links. For overlapping ports, release standalone listeners but retain the bridge, token and streams until commit; restore the original port on failure. Dedicated restarts stage TCP binds before retiring existing Unix links. A rollback can still fail if another process claims a released address.

**Detached lifecycle.** `extensions/background.ts` forks the installed `hub-worker.ts` with Node 22.19+ native type stripping, no inherited environment, exec flags or terminal streams, and one private IPC channel. At each launch the parent uses the absolute `PI_REMOTE_NODE` override, otherwise searches absolute `PATH` entries for an executable `node`, falling back to `process.execPath`. It does not cache a version-specific path. The worker resolves symlinks before checking its entry point and signals readiness before the parent sends the hub settings, socket path and hub credentials over IPC. The worker starts the same `HubServer`, supplies a fresh first-agent pairing key, and shuts down on IPC loss until that agent successfully connects and commits. IPC then closes. The worker has no pi runtime or model, persists across agent quits and stops on authenticated request, SIGTERM or SIGINT. Detaching does not escape sandbox lifetime restrictions. Worker and transitive modules use only erasable TS and Node builtins at runtime.

**Local management.** The launching pi instance holds a separate random 32-byte management PSK (optional `PI_REMOTE_HUB_ADMIN`, required for non-terminal background launches). It follows the bounded handoff, including after `/web stop`, but is not persisted. `/web hub status` shows the addresses, agent count and credentials in the managing terminal only. A new TUI must supply the management key via a dialog or its private environment. The existing private Unix socket accepts a distinct TLS ALPN `pi-remote-control/1` only for background hubs. A rejected stored PSK permits one interactive retry, never a replay after successful authentication. Manual pairing IDs are the first 16 hex digits of the agent identity digest. Revocation requires a unique match, removes the key and pending route, and destroys the live channel. Allowlisted PSK identities (`admin:status`, `admin:pair`, `admin:pairs`, `admin:revoke:<id>`, `admin:restart`, `admin:stop`) select one operation after the mutual TLS handshake; agent hex identities require `h2` instead. No management endpoint exists on TCP. A response is one bounded JSON object, then close. `/web stop` only detaches the agent, not the worker.

**Planned background restart.** `/web hub restart` requests replacement from a running worker. Only that worker forks its installed entry point with an empty environment. It repeats Node lookup using the original launcher’s PATH and optional PI_REMOTE_NODE supplied privately over IPC; legacy workers fall back to their own executable. It waits for a compatible readiness message before releasing listeners. The current options, browser/admin keys, all pairings and eligible active routes travel only through inherited IPC; the control reply is `{restarted:true}` or an error. No disk state, caller-supplied executable, TCP management, or pairing export. A failed replacement attempts to rebind the original worker. Stop/start, crashes and foreground hubs do not use this handoff. A trusted, agent-inaccessible worker installation is essential.

`pi --web-hub-server` remains a foreground dashboard, not a bridge for its own pi session. Stop it explicitly or quit. Neither hub mode has port fallback. Each start resolves `--web-bind` and `--web-port` independently over `hub.bind` and `hub.port` in `<agent-dir>/extensions/pi-remote.json`, then defaults to the same loopback addresses (`127.0.0.1` + `::1`) and port (`4173`) as standalone. No top-level or project setting is inherited. `/web config` uses the same resolution without needing a live interface. Malformed global JSON or invalid hub settings stop startup before replacing a running listener. An explicit `127.0.0.1` or `::1` selects just that address. Explicit `tailscale` mode binds only the detected `tailscale0` addresses, failing before opening any listener or registration socket if there are none. `0.0.0.0`, `::` and LAN binds are rejected. No agent registration endpoint exists on TCP.

**Network authentication is mandatory before routing**, including HTML, HEAD, SSE, unknown paths and loopback. `/web status` in a dedicated hub or `/web hub status` in a managing TUI displays the active network key. In order: `PI_REMOTE_HUB_TOKEN` from the hub's environment, global `hub.token`, or a fresh 32-byte base64url key per start. A fixed key must be 8–256 printable non-space ASCII characters and must differ from the standalone token and configured pairing keys. Reject invalid keys before stopping a working hub. `/web config` reports only mode and source. Accept only `Authorization: Basic <base64(pi:key)>` or `Authorization: Bearer <key>` with a constant-time comparison. Never put this key in a query, script, pairing, agent request or SSE frame. The extension never writes credentials. A fixed key in a shared global file is readable by other agents; prefer hub-only environment injection or random keys. Unauthorized requests get 401 and a Basic challenge. No CORS, no framing, no caching. Require JSON content type on POST to prevent simple cross-origin writes with ambient Basic credentials. Use a protected transport (loopback, SSH tunnel or Tailscale); Basic does not encrypt traffic.

| Hub route | Result (network key required) |
|---|---|
| `GET /` | Local `web/index.html` with a hub marker, dashboard view |
| `GET /api/sessions` | `{sessions:[{id,name,cwd,busy,activity,outcome?}]}`. The dashboard and session sidebar poll every five seconds. `activity` is the agent's last observed activity in epoch milliseconds (0 if unknown); `outcome` is `done` or `error` when known. No transcript or tool requests. |
| `GET /s/<id>/` | Same bundled HTML with the selected agent's route prefix |
| `/s/<id>/api/…` | Only the exact operation/method pairs in §5.3, preserving view checks and SSE. `/api/stop` here disconnects only that agent. No network route to stop the hub. |

**Agent link.** `/web` and `--web` check `~/.pi/remote/hub.sock` (custom `--agent-dir`: `<agent-dir>/remote/hub.sock`). An existing socket always requires pairing, regardless of the startup policy. A symlink, wrong owner/mode, stale socket or rejected pairing fails closed. The hub refuses to overwrite existing paths. The hub owns the `0700` directory and `0600` socket. These modes exclude other users, not other same-UID sandboxes. Use private code/config mounts if sandboxes are mutually untrusted.

**Local pairing (default).** `hub.pairing` is global-only, strictly `local` (default) or `manual`. Local mode on the hub creates a second `0600` Unix socket `remote/join.sock` inside the same private directory. An unconfigured client uses local pairing when the hub offers `join.sock`, otherwise prompts for a manual key. An explicit local policy requires the socket. A supplied `PI_REMOTE_HUB_PAIR` takes precedence; failures never downgrade to another method. The bootstrap socket accepts no commands: it returns one fresh agent PSK, then closes. Only this bootstrap trusts same-user socket access; the actual link still uses `hub.sock` and mutual TLS. Same-UID processes can register or impersonate services on a writable shared home; use manual pairing across trust boundaries. Browser and management authentication are unchanged. Unused or disconnected automatic keys expire after 60 seconds. At 64 keys the oldest disconnected local slot may be reclaimed early, never an active, manual, or not-yet-used key. Worker handoff preserves auto-key classification, idle slots and pairing policy. A v0.6 handoff with no policy stays manual. A cold start is required to change policy.

`/web hub pair` (background) or `/web pair` generates an independent 32-byte base64url pairing key. The agent prompts for it or reads `PI_REMOTE_HUB_PAIR`; the hub can preload `PI_REMOTE_HUB_PAIRS`. Never take trust settings from a project. Each pair allows one active connection. Mutual authentication uses Node TLS over the Unix socket, restricted to an authenticated PSK-only cipher, with a hash of the random pairing key as its identity. HTTP/2 multiplexes requests over the already established stream with the **hub** as HTTP/2 client and **agent** as server. Both derive a per-link bearer token using the TLS exporter, so the same `RemoteServer.checkAuth()` protects every data request. The agent never calls `listen` in this mode. The only additional internal operation is `GET /api/summary` (name, cwd, busy, activity, outcome and a per-HubLink random `link` UUID; bounded to 8 KiB and 1.5 s at the hub). The UUID never appears in the dashboard listing.

**Navigation.** The hub groups by working directory and filters summaries locally. No Git commands run: pi only exposes branch information to custom terminal footers. The browser stores only display preferences and pinned route IDs locally. Navigation changes the history URL, closes the previous stream and cancels pending history/dialog requests before connecting; late writes cannot alter another route's UI. Drafts and scroll anchors stay in tab memory, scoped by route and verified against session and view. Restoring an old anchor fetches at most ten additional history pages. Standalone mode has no sidebar or summary polling.

Ctrl/⌘+K opens a hub-only session switcher over the existing summary list. It ignores sidebar filters, preserves the highlighted agent across list updates when possible, and uses the same history and selection path as sidebar links. Escape dismisses the dialog before the composer can abort a run. Sidebar draft markers come from the active input and route-scoped draft maps, never from session IDs alone or persisted text. A delayed successful send clears only the matching draft revision.

The hub assigns a fresh opaque ID per connection. Only a planned handoff can restore an old ID: the same authenticated pairing must report the same private `link` UUID within 60 seconds. Pending routes return 503 so existing tabs retry instead of treating the agent as gone. Missing continuity information means a fresh route, never a new pairing requirement. No caller supplies a destination, host, port or socket path. Construct only allowlisted operations with the applicable `name` or `cursor`, view precondition and bounded body. Ignore response headers and reject redirects. Use only the hub's HTML, not HTML supplied by agents. `/web status` on an agent sends `web_status` with `urls: []`; no dashboard or management credentials cross the agent link. A dropped link invalidates the route and closes its streams. Retry the existing key without starting a listener or replaying actions. While disconnected, watch the private socket directory and its parent (for directory replacement) with nonpersistent `fs.watch`; coalesce changes to `hub.sock` or `join.sock` into one attempt after 150–499 ms. Subscribe before rechecking for a missing socket, then wait at most five minutes for an event. For a present but unreachable socket, back off exponentially from one second with jitter (75–100% of the delay) to a five-minute cap. Without a watcher cap polling at one minute. Each attempt closes the previous watcher and timer before connecting. Success resets the backoff, and `/web stop` cancels both. A previously connected automatic local link (including the launching agent) may request one fresh key after a failed handshake on a reachable socket. Recheck global local policy and explicit-key absence before bootstrap and before connecting; only adopt the key on authenticated success. Never do this for initial failures, manual or explicit keys, or unsafe sockets. `/web hub stop` keeps local retries alive; `/web stop` cancels them, including during bootstrap. After an unplanned reconnect, choose the new route from the dashboard. Compatible `/reload` and session replacement preserve an existing link through the normal bounded handoff. On a link revision mismatch `/reload` replaces the agent server and link using their existing path, key and original local eligibility. Older links without a local config stay manual. This changes the browser route but does not allocate a new pairing. A connected local agent also reuses its credential for `/web restart`.

## 6. Design decisions & rationale

1. **SSE over WebSocket.** Most traffic is server→client. SSE needs zero deps and works with proxies. The server advertises `retry: 2000` for native SSE clients. The web UI closes the failed `EventSource` to avoid competing retries. Since `onerror` hides HTTP status, it probes `HEAD /api/stream` (5 s timeout): 401 prompts for a token, 429 shows capacity, other failures retry normally. To stagger tabs, each retry waits a random delay in the upper half of a doubling window (2, 4, 8, 16, then 30 seconds). A rendered `hello` or a fresh token resets the window.
2. **Delta-only streaming, with the in-flight message in the snapshot.** `message_update` carries a growing `partial` snapshot — forwarding it whole would make long responses O(n²) on the wire. Only `{type, delta}` is forwarded. Reconnects re-snapshot, and the snapshot *includes* the in-flight assistant message (`bridge.inflight`, flagged `streaming`) — otherwise a mid-stream connect would lose the current message: pi commits it only at `message_end`, and its `message_start` is a fire-once broadcast. (This was the "current message missing until the next one" bug, 2026-08-21.)
3. **Detached listener handoff.** A module variable cannot survive `/reload`. On replacement, unsubscribe and clear the bridge, then temporarily store the listener and optional background management capability on `globalThis` under a `Symbol.for` key scoped to the extension file. The matching `session_start` takes it, cancels the 30-second cleanup timer, attaches a fresh bridge and refreshes connected clients. No session credentials are written to disk for this handoff.
4. **Page the branch, not the model context.** Walking parent IDs back from the current leaf keeps pre-compaction messages accessible without allocating, serializing or rendering the entire branch on every connection. Only an explicit `/api/state` request asks for all entries.
5. **Token = capability.** Full agent control (it can run bash) travels with the token, so: loopback by default for both standalone and hub, random per start, constant-time compare, and tailnet ACLs plus authentication for remote access. A fixed token is supported via config for phone ergonomics — documented as a deliberate trade-off.
6. **Global credentials and network exposure.** `configPaths` resolves `<agent-dir>/extensions/pi-remote.json` and, only when `ctx.isProjectTrusted()`, `<cwd>/.pi/pi-remote.json`. Pi can auto-trust a directory containing only the latter, so `loadConfig` takes only a valid standalone `port` from it. The global file supplies standalone `bind` and `token`. The dedicated hub reads only its global `hub` subsection (§5.4). Command args and explicitly set `--web` flags take precedence; defaults apply last.
6. **Tailscale detection in pure Node** (read the `tailscale0` interface) instead of shelling out to `ip`/`tailscale` — no dependency on the tailscale CLI. Linux-only by scope decision (the user runs modern Linux); other platforms can still bind via explicit IP literals, which is all the code needs.
7. **`note()`-guarded UI calls.** The extension loads in print/json modes where `ctx.ui` may be absent; any throw there must not break the host session.
8. **Fixed default port 4173 + +10 fallback.** Predictable URL for muscle memory and SSH-tunnel docs; fallback avoids hard failure when a neighbor process holds the port.
9. **Only the standalone static page is unauthenticated; data routes are not.** The HTML contains no session data; this keeps the token out of page markup while still requiring it for anything meaningful. CORS headers are deliberately absent on every route: the UI is same-origin, so a cross-origin page can't read the stream or send messages. (With a known token a direct request works the same way anyway — this shrinks surface, it is not the security gate.) The page is served with `Referrer-Policy: no-referrer` because the URL carries the token (`?t=`), and the web UI strips `?t=` from the URL bar via `history.replaceState` after moving it to `sessionStorage`.
10. **Client-side markdown is DOM-built.** Tool output is untrusted (can contain attacker text); building nodes with `textContent`/`createElement` avoids XSS without a sanitizer dependency.
11. **Explicit command results.** The `command` echo and `/name` result are live UI feedback, not transcript history. The extension emits `web_status` directly from the status handler rather than forwarding arbitrary TUI output that may contain secrets.
12. **On-demand session controls.** Model discovery uses `ctx.scopedModels` when nonempty, otherwise `ctx.modelRegistry.getAvailable()` (the in-memory list, no provider refresh). Never send whole model objects, headers, or raw provider errors. Only enumerate choices when the picker opens and revalidate on Apply, not in snapshots or on idle timers. Reject edits against a stale selection or busy agent. While `pi.setModel()` awaits provider authentication, reject competing web edits and non-command submissions. The two pi setters are not atomic: after the await, check the bridge, view, active model and idle state again before setting a level. Never try to roll back a switch on a different view.

13. **Fresh command context for switches.** `ctx.newSession()` and `ctx.fork(entryId)` exist only in command handlers, not on `session_start` contexts. After HTTP validation, verify `/web` is registered and invoke it programmatically with a one-shot callback holding the validated entry ID, not client-supplied command text. Pi 1.10 dispatches synchronously before its first await. Unclaimed callbacks expire immediately. The callback runs outside the start/stop queue: a replacement awaits `session_shutdown`, which itself waits for that queue. On success, only inspect the rebound server, never the old pi context. Acknowledge only the first replacement view: a second switch or `/tree` before the reply must not transfer the draft to a different branch. A cancelled switch leaves the old view intact.

14. **One committed source for custom messages.** In pi, idle `sendMessage()` can append to the session and notify the terminal without running the extension message hooks. Other deliveries can run those hooks before persistence. Reading committed entries by ID handles both paths, including identical repeated notices. Flush to existing tabs before a joining tab receives its snapshot to avoid duplication. Never monkey-patch pi, read session files or replace the terminal UI.

## 7. Known limitations

- No image rendering on the web (stripped, placeholder only); no image *upload* from the composer.
- Long model names may be truncated in the header. Hover for the full metadata.
- Tools that don't report progress or finish before the next preview batch may only show a final result. Updates while no client is connected are not recorded. If neither the assistant call nor `tool_start` is available, the original arguments cannot be recovered.
- Each process serves its current session only. The optional hub selects live agents, not saved sessions.
- Browser rendering verified via Playwright headless Chromium (desktop 1280×800, mobile 390×844, token overlay, thinking toggle, composer input); no real-device (touch/phone-on-tailnet) check yet.
- No HTTPS. Tailscale encrypts traffic between peers; plain HTTP outside that tunnel has no transport encryption.
- Other than `/name`, `/new` and `/fork`, built-in pi commands are terminal-only. Use the header picker for model and thinking controls.

## 8. Performance budget

| State | Cost |
|---|---|
| Off (default) | Registration of 1 command + 4 flags + 2 lifecycle handlers. No sockets, timers, or files touched. |
| On, 0 browsers | One idle `node:http` server per bound address (default: 2 — loopback v4 + v6; `tailscale`: 1–2). `forward()` early-returns before JSON serialization. |
| On, N≤5 browsers | 20 s pings; assistant deltas; one page per connect/reconnect or explicit history fetch; ≤4 tool preview batches/s across all tools, one shared leaf check/s, event-driven optional fleet reads |

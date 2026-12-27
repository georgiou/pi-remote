# pi-remote design

[User guide](../README.md) · [Upgrading](UPGRADING.md) · [Roadmap](PLAN.md) · [Contributor guide](../AGENTS.md)

## 1. Scope

pi-remote lets a terminal and a browser control the same live pi session. Each pi process shares only its current session. A hub groups several processes on one machine without giving them access to each other. Sharing is off until requested.

Browser access grants full session control, including use of tools such as Bash. It is not a read-only view. Treat browser credentials as secrets.

## 2. Architecture

```text
Standalone: browser ── HTTP + SSE ──► RemoteServer in pi

Dashboard:  browser ── HTTP + SSE ──► HubServer
                                        ▲   ▲
                   authenticated Unix   │   │   one outgoing link per agent
                                        │   │
                         pi + HubLink ──┘   └── HubLink + pi
```

The extension subscribes to native pi events and uses pi's input queue, not terminal emulation, a subprocess running another session or a session-file watcher. The browser uses HTTP requests for actions and server-sent events (SSE) for updates. No runtime npm dependencies, installation build step or database are required.

In hub mode only the hub listens on TCP. Each agent initiates a private connection and serves a fixed set of HTTP/2 operations back over it. The hub never accepts a destination from an agent or browser. See §5.4 for routing and authentication.

## 3. Components

| File | Responsibility |
|---|---|
| `extensions/pi-remote.ts` | Register flags and `/web`, resolve startup mode, attach the current session, coordinate replacements. |
| `extensions/config.ts` | Parse settings, validate effective options and resolve precedence and sources for both startup and `/web config`. No pi runtime imports. |
| `extensions/server.ts` | Standalone HTTP, shared security headers, authenticated operations for paired agents, history, snapshots and streams. |
| `extensions/transcript.ts` | Project messages, tool inputs and displayed custom entries onto the browser schema. |
| `extensions/presentation.ts` | Pi-only Markdown lexer and terminal palette adapter. Inject callbacks through the bridge; never import this module from the worker graph. |
| `extensions/reports.ts` | Read-only current-branch change and usage projections. |
| `extensions/subagents.ts` | Read-only integration with pi-subagents through its existing event-bus API. |
| `extensions/hub.ts` | Dashboard HTTP server, agent links, pairing, management authentication and reconnects. |
| `extensions/background.ts`, `extensions/hub-worker.ts` | Launch, control and replace an independent Node worker. |
| `web/index.html` | Self-contained browser application. `onMsg` consumes the events in §5.2. |

### Worker packaging

Pi loads `extensions/pi-remote.ts` in both layouts. The detached worker runs in Node without pi or jiti. In Git checkouts the launcher prefers `extensions/hub-worker.ts`, even if a local build left `dist/` behind. Node will not strip TypeScript under `node_modules`, so `npm pack` substitutes `dist/hub-worker.js` for the worker entry only.

The `prepack` hook runs [scripts/build-worker.mjs](../scripts/build-worker.mjs) with the development TypeScript compiler. It follows the worker's imports, rewrites relative `.ts` imports to `.js` and marks `dist/` as ESM. Both layouts resolve `../web/index.html` from the module and restart from the running worker's own filename. Neither installation runs a compiler.

### Commands and configuration

| Terminal command | Effect |
|---|---|
| `/web`, `/web start`, `pi --web` | Discover a hub or apply `hub.autoStart`. While running, the commands show status. |
| `/web standalone`, `/web bind <addr>` | Skip discovery and start or replace the standalone listener. |
| `/web restart`, `/web stop` | Repeat discovery or stop the current service. Stopping an agent does not stop a background hub. |
| `/web status`, `/web url`, `/web config` | Show the current service and its login where applicable, or inspect configuration sources without secrets. |
| `/web hub start`, `/web hub restart`, `/web hub stop` | Launch and join, replace or stop a background hub. |
| `/web hub status`, `/web hub` | Never prompt. Show hub addresses and agent count for connected agents, plus credentials in an authenticated background manager's terminal. |
| `/web hub login` | Verify the background management key and keep it in this pi process without sharing the session. |
| `/web hub pair`, `/web hub pairs`, `/web hub revoke <id>` | Issue a manual key, list manual pairing IDs or revoke one. In a dedicated hub use `/web pair` to issue a key. |
| `pi --web-hub-server` | Run a dedicated hub without sharing its own session. Use `/web status` and `/web stop` there. |

The global file is `<agent-dir>/extensions/pi-remote.json`. A trusted `<cwd>/.pi/pi-remote.json` can override **only** the standalone port. For the chosen mode, `--web-bind` and `--web-port` override individual settings at launch. An explicit `/web bind` takes precedence over the bind flag. The hub uses its own `hub` section, never the project's settings or the standalone bind, port or credentials.

Both modes default to `127.0.0.1` and `::1` on port `4173`. `resolveBind` accepts only these loopbacks for a hub; standalone also accepts explicit IPv4/IPv6 literals, including wildcards. Validate the effective settings before replacing a working listener. Standalone retries up to ten higher ports on `EADDRINUSE`, rolling back all partial binds so every address uses the same port. Hubs never change ports implicitly.

For private remote access, [Tailscale Serve](../README.md#tailscale-access) can terminate HTTPS and forward to loopback. pi-remote doesn't detect interfaces, manage forwarding rules or trust proxy identity headers. A persistent rule can expose a different application that reuses the port.

### Browser state

- Remove `t` from the address bar with `history.replaceState` before accessing storage. Standalone uses the URL token or prompts if no valid token is available. Remember it in `sessionStorage` for reloads when possible; blocked or full storage leaves it in page memory only. Hub pages use browser-managed Basic authentication and never read or store the network key.
- The dashboard groups by working directory. Search, filters, pins and the Ctrl/⌘+K switcher operate on summaries. Navigation closes the prior stream, cancels outstanding work and ignores stale replies. Only the selected agent has a transcript stream.
- Drafts and scroll positions live in the tab, keyed by route and session, not just session ID. A send acknowledgement clears only the submitted draft revision. Keep up to 64 drafts per agent and 128 inactive routes; evict scroll-only state first and confirm before discarding drafts under pressure. Scroll restoration loads at most ten older pages. Only preferences and up to 128 opaque pin IDs persist locally.
- The renderer constructs DOM nodes, never HTML from messages or tool results. Final assistant text and individual fenced blocks can be copied on request. Thinking and tool filters hide rows without removing their state or changing the wire data. Each preference falls back to the older `pir-text-only` setting. Preserve follow mode or the first surviving visible content when toggling.
- While reading history, highlight the jump button for new visible output, not metadata or hidden activity. Show **Working…** only when connected, busy and both filters are active. Waiting for terminal input takes precedence. Disable controls on disconnect until a fresh snapshot arrives.
- `pir-theme` stores only the choice (`dark` by default, `light`, `system` or `pi`). Match pi applies the selected session's palette to a fixed list of CSS variables. With no palette it follows the browser's system appearance. Don't save the palette or change terminal settings.

## 4. Lifecycle

The factory registers commands and lifecycle handlers, not servers. Only `session_start` with reason `startup` honors launch flags. Terminal service operations run serially, with failures reported through guarded UI calls.

1. **Discover.** Check the private hub socket first. A configured `PI_REMOTE_HUB_PAIR` requires a live hub. Only an absent socket with no explicit key permits `hub.autoStart`: `ask` (default), `always` (background hub) or `never` (standalone). Cancellation, no UI in `ask` mode, unsafe sockets and failed authentication never open a fallback listener.
2. **Attach.** Start the selected service, subscribe to session events and retain their disposers. A bridge carries the active `pi`, `ctx`, model helper, session-switch callback and in-flight assistant message. `session_tree` refreshes the branch without replacing the extension.
3. **Replace a session.** On `/new`, `/resume`, `/fork` or `/reload`, `session_shutdown` detaches the bridge. The next factory claims the listener and optional management capability from a file-scoped `Symbol.for` slot on `globalThis`. Require a matching reason and expire unclaimed handoffs after 30 seconds. Rebind only the new `pi`/`ctx`, change `viewId` and send `session_changed`. `/reload` can clear the module cache; a listener may still run its old code until restarted.
4. **Replace a service.** Reuse an identical authenticated agent link. Check a different one before stopping the original. For conflicting standalone ports, release the listening sockets but retain the bridge, token and streams until commit. Dedicated hubs stage TCP binds before retiring Unix links. Restore previous listeners on failure unless another process has claimed the address.
5. **Stop.** `/web stop`, `POST /api/stop` or process exit removes subscriptions and timers, cancels retries and closes the current service. Quitting a dedicated hub stops it. A detached worker is independent of its launcher.

## 5. Wire protocol

### 5.1 Snapshots and history

`GET /api/state`, the SSE `hello` event and `session_changed.snapshot` share this shape (illustrative values and types):

```jsonc
{
  "viewId": "…", "clients": [null, "iPad"], "clientLimit": 5,
  "older": "…" | null,
  "toolPreviews": [{ "toolCallId": "…", "text": "…" }],
  "fleet": { "totalActive": 1, "entries": [{ "agent": "scout", "role": "…", "activity": "…", "model": "…", "tokens": 100 }] } | null,
  "sessionId": "…" | null, "sessionFile": "…" | null, "sessionName": "…" | null,
  "cwd": "/abs/path", "model": "provider/modelId" | null,
  "thinkingLevel": "off|minimal|low|medium|high|xhigh|max" | null,
  "busy": false, "waiting": false, "outcome": "done|error|aborted" (optional),
  "theme": { "appearance": "dark|light", "accent": "#aabbcc", … } | null,
  "usage": { "tokens": 0, "contextWindow": 0, "percent": 0 } | null,
  "commands": [{ "name": "…", "description": "…" | null, "source": "extension|prompt|skill|builtin" }],
  "entries": [
    { "kind": "message", "id": "…", "timestamp": "…", "message": AgentMessage },
    { "kind": "compaction", "id": "…", "timestamp": "…", "summary": "…", "tokensBefore": 0 },
    { "kind": "custom", "id": "…", "timestamp": "…", "customType": "…", "content": "…" },
    { "kind": "message", "streaming": true, "message": AgentMessage }
  ]
}
```

**Paging.** SSE snapshots walk parent links from the current leaf and return the newest 100 displayable entries in chronological order. If the page starts with tool results, include the requesting assistant when possible (hard cap 200 entries). `older` points to the next displayable entry, or is null. Accept only cursors issued for the current view; arbitrary entry IDs could expose abandoned branches. `/api/state` returns the full branch with `older: null`.

**Projection.** `AgentMessage` is not a raw pi object. Retain role, timestamp and visible content. Assistants can include unredacted thinking, tool calls, provider, model, stop reason and errors. Tool results can include call ID, tool name, error flag, duration in ms and only a string `details.diff` for `edit`. Preserve selected native Bash and summary fields for history clients. Strip signatures, arbitrary details, nested tool events and unknown blocks. Replace image blocks with placeholders in messages, displayed custom entries and tool arguments. JSON tool inputs remain visible, bounded to 10,000 values and 32 levels.

**Markdown.** Final assistant messages and displayed custom entries can include `markdown`, an array of text strings or `[kind, childrenOrText?, value?]` tuples. The agent uses `Marked` from `@earendil-works/pi-tui` in GFM mode on projected text only. Kinds are `p`, `h1`–`h6`, `blockquote`, `strong`, `em`, `del`, `hr`, `br`, `ol` (start), `ul`, `li`, `check` (checked), `a` (URL), `pre` (code and language), `code`, `table`, `thead`, `tbody`, `tr`, `th` and `td` (alignment). Raw HTML becomes text. No rendered HTML, image targets or raw token trees in this field. Both sides restrict links to HTTP(S), FTP and single-slash root paths without whitespace, controls or backslashes. The browser allowlists tags and scalar attributes, disables task checkboxes and uses text nodes. Keep original content for copying. Bound input and link expansion to 65,536 UTF-16 units each, preflight possible ragged table expansion, and limit projection to 4,096 tokens/cells and depth 24. Use `null` for plain text on overflow or lexer failure; an absent field uses the older browser renderer. Never lex partials or deltas.

**Appearance.** Only the selected session sends a palette: `appearance` plus six-digit hex `text`, `dim`, `accent`, `ok`, `err`, `warn`, `tool`, `link`, `selected`, `bubble` and `user`. Resolve `ctx.ui.theme.colors` with pi-tui's `colorToHex` inside pi. Send null if unavailable. No ANSI strings, theme names, paths or custom CSS. Share the watched-view one-second check for changes; the browser independently validates the colors.

**In-flight responses.** pi commits the assistant at `message_end`. Append its current partial as a `streaming` entry when a viewer joins mid-response. Build the snapshot and register the stream synchronously so no delta falls between them. If sharing starts mid-response, send the first partial as `message_start` instead of also sending its included delta.

**Context.** pi estimates usage from committed entries, not streamed text. Keep the last same-view reading during a run. Paginated snapshots can show the model limit with null counts until a shared deferred read completes. Mark usage dirty on run start and message completion. Track notifications owed to existing viewers separately so a concurrent snapshot can't consume them. Coalesce projections after writing snapshots, at turn end and on the watched-session check during long tools. Refresh on settlement, model change or compaction. Cancel pending work on disconnect, detach and view replacement. Never carry readings across views, models or compaction.

### 5.2 SSE events

`GET /api/stream` starts with `retry: 2000` and `event: hello` containing the snapshot. Subsequent `event: msg` frames contain one JSON object with `type` and the fields below. One timer per watched agent sends `: ping` comments every 20 seconds. Start it on the first stream, keep it across session handoffs and cancel it on the last disconnect or server stop. `HEAD` probes and dashboard summaries never start it.

| `type` | Fields | Source |
|---|---|---|
| `clients` | `clients`, `clientLimit` | Stream opened or dropped |
| `custom` | `entries` (chronological custom rows) | Committed display messages |
| `subagents` | `fleet` or null | Fleet status changed |
| `message_start` | `message`, `source?`, `forkId?` | Start or first observed partial; user origin and live fork target when available |
| `message_delta` | `event: {type: text_delta or thinking_delta, delta}` | Assistant text or thinking only |
| `message_end` | `message` | Authoritative final message |
| `tool_start` | `toolCallId`, `toolName`, `args` | Top-level tool execution started |
| `tool_preview` | `updates: [{toolCallId, text}]` | Batched replacement tails |
| `tool_end` | `toolCallId`, `isError` | Top-level tool execution ended |
| `agent` | `phase` (start, end, settled), `busy?`, `outcome?`, `usage?` | Agent lifecycle |
| `waiting` | `waiting` boolean | `ui_prompt_start` / `ui_prompt_end` |
| `theme` | `theme` palette or null | Terminal theme changed |
| `turn` | `phase` (start, end), `index` | Turn lifecycle |
| `usage` | `usage` | Deferred context reading |
| `model` | `model`, `thinkingLevel`, `usage?` | `model_select` |
| `thinking` | `level` | `thinking_level_select` |
| `session_name` | `name` or null | `session_info_changed` |
| `compact` | `reason`, `usage?` | `session_compact` |
| `input` | `source`, `streamingBehavior`, `preview` (≤120 characters) | pi input |
| `command` | `text`, `source: "web"`, `result?` | Web command echo or `/name` result |
| `web_status` | `text`, `urls: [{base}]` | Token-free service status; paired agents send `urls: []` |
| `session_changed` | `reason` (new, resume, fork, reload, tree, sync), `snapshot` | Replacement or branch refresh |

- **Clients.** Names are optional untrusted labels, not identities. Normalize whitespace, control and bidi characters, cap at 32 code points and render as text. The new client sees its count in `hello`; others get `clients`. Drop a client after three consecutive backpressured event writes, removing it before ending the response.
- **Messages.** Rebuild on `hello` and `session_changed`. Batch live deltas with `requestAnimationFrame`; replace the partial with the final message. A user message's optional `source` is `interactive`, `rpc` or `extension`. `command` and `web_status` are transient, not history. Only the terminal prints full standalone links. An explicit browser copy action appends its own URL-encoded token locally.
- **Activity.** Track waiting independently of `busy`, including while unwatched. Pi coalesces overlapping blocking dialogs. Don't forward kind, title, options or response; the normal composer isn't a prompt reply channel. Clear state on session or branch replacement. Clear the previous outcome at run start. Track the most recent assistant stop reason/error privately, but publish `done`, `error` or `aborted` only at `agent_settled`, with its `aborted` flag taking precedence. Neither a tool result nor `agent_end` is final. This allows recovery from a transient error on retry.
- **Tools.** Match calls to results by `toolCallId`, in request order. Use only the last 16 content blocks of a partial result and strip terminal escapes from the last 2,048 UTF-16 units of text. Batch up to eight previews every 250 ms. Never send raw partials. Clear previews on completion, branch change, detach, stop or last disconnect.
- **Extension messages.** Only committed `custom_message` or `role: "custom"` entries with `display === true` qualify. Never expose `pi.appendEntry()` data or custom renderers. Idle messages can bypass hooks. Check the leaf once per second while watched, before a new message and before adding another viewer. Walk at most 100 new parents; use a `sync` snapshot for bulk appends and `tree` for discontinuities.
- **Subagents.** Use the `ready`, `request` and `reply:<requestId>` channels under `subagents:rpc:v1:`. Only `ping` and untargeted `status` are requested. Require a matching session and fleet capability version 1. Subscribe to `subagent:` jobs-changed, async-started, async-complete, child-status and process-terminal events plus foreground subagent tool activity. Coalesce over 250 ms with one outstanding request, a trailing refresh and a four-second timeout. Send only the total and up to 16 sanitized rows (only `agent` required). No child transcripts, run IDs, paths, raw status, RPC errors or controls. Hide the panel on null. Unsubscribe and cancel requests when the last viewer leaves or the view changes.

### 5.3 HTTP API

Only the standalone HTML shell is public. It contains no session data. Accept a standalone token via `?t=`, `Authorization: Bearer` or `x-pi-remote-token`. Use a configured token of at least eight characters or generate 16 random bytes per start. Compare equal-length buffers in constant time.

Both modes set `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Cross-Origin-Resource-Policy: same-origin` on HTML, data and error responses. SSE also sets `no-transform`. Neither mode grants CORS access.

| Route | Success | Additional errors |
|---|---|---|
| `GET`, `HEAD /` | 200 HTML or headers | — |
| `GET /api/state` | 200 full snapshot | — |
| `GET /api/history?cursor=…` | 200 `{viewId, entries, older}` | 400 invalid cursor, 412 stale view |
| `GET /api/stream?name=…` | 200 SSE | 429 full |
| `HEAD /api/stream` | 200 access and capacity check, no registration or snapshot | 429 full |
| `GET /api/models` | 200 `{current, models}` | 412 stale view |
| `GET /api/stats` | 200 `{viewId, records, input, output, cacheRead, cacheWrite, reasoning, imageOutput, cacheWrite1h, total, reported, estimated, missingCost}` | 412 missing or stale view |
| `GET /api/changes` | 200 `{viewId, total, changes}` | 412 missing or stale view |
| `POST /api/model` | 200 `{current}` | 400 invalid choice, 409 busy, 412 stale state, 503 unavailable |
| `POST /api/session` | 200 `{ok: true, viewId}` | 400 invalid target, 409 busy or cancelled, 412 stale view, 503 unconfirmed replacement |
| `POST /api/message` | 202 `{ok: true, mode, command?, sessionName?}` | 400 invalid input, 409 busy, 412 stale view, 503 dispatch failed |
| `POST /api/abort` | 200 `{ok: true}` | 409 idle, 412 stale view, 500 abort failed |
| `POST /api/stop` | 200 `{ok: true, stopping: true}` before shutdown | Available even during handoff |

Missing or incorrect credentials return 401. Unknown authenticated paths return 404 and wrong methods 405. During session replacement, data operations return 503 except stop. Limit request bodies to 1 MiB. `X-Pi-Remote-View` is a precondition, not authentication. Require it for history, reports, model listing, model changes and session switches. The browser also supplies it for messages and aborts; direct clients may omit it there. Reject mismatches with 412. Recheck the bridge and view after reading request bodies.

**Reports.** Only opening or refreshing a report calls `ctx.sessionManager.getBranch()` for that report. Include older pages and pre-compaction history on this branch, never unrelated branches. Cancel and discard stale replies on close, disconnect and snapshot replacement. No additional streams, polling, Git, project file reads or browser-supplied paths.

- `stats` aggregates numeric usage on assistants, tool results, usage entries, compactions and branch summaries. `total` is input + output + cache reads + cache writes; reasoning and image output are subsets of output, one-hour writes a subset of cache writes. Sum recorded `cost.total` in USD into `reported` only for `totalFromProvider === true`, otherwise `estimated`. Each is null if absent; `missingCost` counts records without a usable total. Exclude usage notes and provider metadata. This is not context occupancy.
- `changes` pairs top-level `edit` and `write` calls to explicitly successful results by call ID and tool name. Return the latest 100 matches newest first and the total match count. Each has `tool`, `path` (≤4,096 characters), optional `added`, `removed`, `truncated` and either `patch` or `diff` for edits. Only complete native single-file patches with matching paths and hunk lengths are copyable. Otherwise use the display diff if present. Limit diff data to 131,072 UTF-16 units per change and 524,288 overall. Exclude other details and write contents. Group by path in the browser and build diff rows only on expansion. Counts reflect operations, not net repository changes.

**Messages.** Send `{text, mode?}` with `mode` one of `send` (default), `steer`, `followUp`. Use `pi.sendUserMessage` with prompt expansion and the corresponding queue mode. Registered extension commands run immediately even while busy. Unknown slash text can reach the model. `/name` queries or sets the session name; raw `/new` and `/fork` requests must use the confirmation flow. Browser `/web` commands are limited to status, URL, config and stop. Bare `/web` and `/web start` dispatch as status, never as a mode change.

**Models.** List `ctx.scopedModels` if nonempty, otherwise the in-memory available models. Each choice is `{provider, id, levels, preferred?}`; `current` is `{provider, id, thinkingLevel}` or null. Never send model objects or raw provider errors. POST `{current, provider, id, thinkingLevel?}` and revalidate the current selection, available choices and level. After awaiting `pi.setModel`, recheck the bridge, view, model and idle state before setting the requested level or scoped preference. The setters aren't atomic. Don't roll back a different view or write global settings.

**Session switches.** POST `{action: "new" or "fork", confirmed: true, entryId?}` while idle. A fork must target a user message on the active branch. Match a saved entry ID or the live `forkId` mapped by message object identity. Obtain a fresh command context for `ctx.newSession()` or `ctx.fork()` using a one-shot internal `/web --session` callback. Never accept a target from that command's text. Run outside the service queue because shutdown awaits the queue. Confirm success only against the first replacement view. Only the requesting tab restores the fork text, and only after the reply and replacement snapshot agree in either arrival order.

### 5.4 Hub

**Browser authentication.** Require the network key on every path, including HTML, HEAD, unknown paths and loopback. Resolve it from `PI_REMOTE_HUB_TOKEN`, then global `hub.token`, otherwise 32 random bytes per start. Fixed keys must be 8–256 printable non-space ASCII characters, distinct from standalone, agent and management credentials. Accept only HTTP Basic (`pi` and the key) or Bearer. Compare in constant time; return 401 with a Basic challenge on failure. Basic is not encryption. Reject cross-site browser requests and require `application/json` for POST. No CORS, caching or framing.

| Route | Result |
|---|---|
| `GET`, `HEAD /` | Hub's own HTML with the dashboard marker |
| `GET /api/sessions` | `{sessions: [{id, name, cwd, busy, waiting, activity, outcome?}]}`; activity is epoch ms or 0, outcome is `done`, `error` or `aborted` |
| `GET`, `HEAD /s/<id>/` | Same HTML with an agent selected |
| `/s/<id>/api/…` | Allowlisted §5.3 data operations only. Stop disconnects just that agent. |

The hub supplies route IDs and HTML. Rebuild requests using the allowed method/path, `cursor` for history or `name` for streams, the view precondition and bounded body. Never pass through browser credentials, cookies, arbitrary headers or URLs. Discard agent response headers, reject redirects and report broken upstream requests as 502. Private `GET /api/summary` is limited to 8,192 characters and 1.5 seconds. The hub sanitizes fields and never publishes the private link UUID.

**Local transport.** Agents initiate Unix connections to `~/.pi/remote/hub.sock` (custom agent directory: `<agent-dir>/remote/hub.sock`). Require a user-owned `0700` directory and `0600` sockets; reject symlinks, unsafe modes and paths exceeding 103 bytes. Never overwrite stale sockets. Authenticate both ends with TLS-PSK. Agent identities are digests of random pairing keys and require ALPN `h2`. The hub is the HTTP/2 client, the agent the server. Both derive a per-link bearer token from the TLS exporter for the agent's normal request checks.

**Agent status.** Only on a terminal status request, a connected agent can open a one-shot TLS-PSK connection to `hub.sock` using ALPN `pi-remote-info/1` and identity `info:<pairing digest>`. Its PSK is derived from the live agent TLS session with a separate exporter label `EXPORTER-pi-remote-info`. Recheck the exact peer at handshake completion. Return only `{urls, agents, background}` and close. This consumes no pairing slot, creates no route and grants no management access. If unpaired, reconnecting or using an older hub, report local socket and connection state instead. Never dial the HTTP listener or read addresses from current configuration to infer live settings.

**Pairing.** `hub.pairing` defaults to `local`. A second private socket, `join.sock`, issues one fresh agent key and closes. It accepts no commands. Access trusts processes running as the same user; use manual pairing and protect the installation and configuration across trust boundaries. Unconfigured clients use local pairing only when offered. Explicit local policy requires the socket. `PI_REMOTE_HUB_PAIR` takes precedence and never falls back. Manual keys come from a terminal or `PI_REMOTE_HUB_PAIRS`.

Each key admits one active agent. Of 64 slots, only previously connected idle automatic keys can be reclaimed early under pressure. Unused or disconnected automatic keys expire after 60 seconds. Manual IDs are the first 16 hex characters of the identity digest. Revocation requires a unique manual match, removes its pending route and closes its live channel. It doesn't alter preauthorized environment values or disable local pairing.

**Worker and management.** The launcher uses an absolute `PI_REMOTE_NODE`, otherwise the first executable Node in an absolute directory on the launcher's trusted `PATH`, then `process.execPath`. Fork the installed worker with empty environment, no inherited exec flags or terminal streams and a private IPC channel. Wait for readiness before sending options, socket path and secrets. The worker issues a first-agent key and shuts down on IPC loss before commit. After the launching agent connects, commit and disconnect IPC.

Management uses a separate 32-byte PSK (`PI_REMOTE_HUB_ADMIN` or generated) and ALPN `pi-remote-control/1` on the private socket, never TCP. The authenticated identity selects exactly one operation: `admin:status`, `admin:pair`, `admin:pairs`, `admin:revoke:<id>`, `admin:stop` or `admin:restart`. Never replay an operation after authenticated response loss.

`/web hub status` uses `admin:status` only with a remembered or environment key in an interactive terminal. If missing or rejected, fall back to agent status without prompting or printing either key. `/web hub login` authenticates using `admin:status`, does not echo credentials, and remembers the verified key. Other management commands still prompt if needed. A rejected stored key permits one interactive replacement on login or a protected command. The launcher and logged-in processes retain management access through session handoffs, never on disk. Browser commands cannot invoke either status path for the hub or log in.

**Planned restart.** Only the running worker launches its replacement, resolving Node again from the original runtime settings. The management client cannot select the executable. After readiness, transfer options, credentials, automatic/idle classifications and eligible routes directly through inherited IPC. Preserve manual policy for handoffs without a policy. On replacement failure, attempt to restore the old listeners. No state file or pairing-export API exists.

Reserve eligible browser routes for 60 seconds, returning 503 while pending. Only the same authenticated pairing **and** private per-link UUID can reclaim a route. Missing continuity or an unplanned reconnect gets a new URL. Compatible `/reload` keeps a live link; a link revision mismatch replaces it using the existing path, credentials and local eligibility without allocating another key.

**Recovery.** A dropped channel closes its streams. Retry established links without replaying actions or opening a listener. Watch the socket directory and its parent only while disconnected, recheck after subscribing and coalesce changes over 150–499 ms. Keep one unreferenced retry timer even when the socket is missing: a watcher can miss the entire replacement. Choose each wait randomly between 75% and 100% of a delay that starts at one second and doubles to a cap of five minutes with a watcher or one minute without. A relevant notification or successful connection resets the backoff. Only previously connected automatic links can request a new local key after authentication fails. Recheck configuration, explicit-key absence and socket safety before adoption. `/web stop` cancels retries.

## 6. Design decisions and limits

- **SSE instead of WebSockets:** Actions are ordinary HTTP requests. One stream carries ordered updates. After an error, probe `HEAD /api/stream` with a five-second timeout to distinguish authentication and capacity failures. Reconnect with jittered exponential delays capped at 30 seconds and rebuild from a fresh snapshot rather than replaying events.
- **Session projection instead of terminal capture:** The transcript supports pagination and native commands but cannot reproduce terminal-only widgets, dialogs or renderers. Displayed content can contain secrets even when metadata is filtered. No arbitrary extension markup or browser-controlled event-bus calls.
- **One stream per selected agent per tab:** Poll dashboard summaries every five seconds and share concurrent list requests. Background agents track activity and outcome without serializing transcripts, previewing tools or computing context on every event.
- **Bounded viewer work:** Allow five SSE clients per agent. Share the one-second leaf check, preview timer, deferred usage projection and fleet subscription across viewers. Cancel them on last disconnect or view change. `HEAD` probes do not register viewers. No listening sockets or periodic tasks before sharing starts.

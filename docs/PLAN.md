# pi-remote — Plan & Status

Roadmap and current status. Architecture lives in `docs/DESIGN.md`; working rules in `AGENTS.md`.

## Legend

- ✅ done & verified · 🔶 done, verification pending · ⬜ planned · ➖ out of scope (decided)

## v0.7.0, pi 1.10.0 and 1.11.0

**Pairing change:** New hubs default to local pairing. Processes with access to `~/.pi/remote/join.sock` can register an agent. Set `hub.pairing` to `"manual"` before starting a hub shared with untrusted processes. Browser and management authentication are unchanged.

**Upgrading a running v0.6.0 background hub:** After updating, `/reload` and `/web hub restart` preserve manual pairing and credentials. To enable local pairing, stop and start the hub instead, then run `/web restart` in the other updated agents. A cold start replaces random keys and clears interactive pairings. See [Restart after updating](../README.md#restart-after-updating).

- ✅ Jump to the latest output, copy replies or fenced code, and show **Working…** in text-only mode. Mark unsent drafts and switch hub sessions with Ctrl/⌘+K using the existing session list.
- ✅ Independent **Hide thinking** and **Hide tools** filters in **⋯** for live and saved messages. Both together retain the former text-only layout and dividers. Preserve existing preferences, open rows and reading position when toggling.
- ✅ Fill in context usage after a paged connection without a new prompt. Keep the previous reading visible during a run, and refresh during long tool calls and at turn boundaries without projecting on every delta.

- ✅ Render displayed native extension messages live and in history. Filter private details, hidden messages, nested tool calls and non-display content. Show tool duration and concise subagent call summaries.
- ✅ Optional read-only pi-subagents monitor above the composer. Uses the existing v1 fleet API over `pi.events` only while someone is watching. Real pi custom command and idle fleet RPC verified; active jobs tested with synthetic events and desktop/mobile Chromium, no model calls.

- ✅ Recover from stale management keys, recheck the launcher's Node path during worker replacement, list and revoke manual pairings, and roll back failed listener changes.
- ✅ Bound sidebar navigation state, recover from socket directory replacement, and share context projections across viewers without computing event updates for unwatched agents.
- ✅ Reclaim disconnected local pairing slots under pressure, reuse active credentials during agent restarts, and upgrade incompatible links on `/reload`. Legacy worker handoffs retain manual pairing.
- ✅ Remove Git subprocesses and branch labels: pi exposes Git branch information only to a custom footer.
- ✅ Disconnected agents watch the Unix socket directory, with staggered reconnects and exponential backoff. Five-minute safety check for missing sockets, one-minute polling cap when watching is unavailable.
- ✅ Previously connected local agents re-pair automatically after a cold hub replacement. Manual and explicit keys never switch to automatic pairing.
- ✅ `hub.pairing` defaults to `"local"`: issue fresh agent credentials over a private Unix socket. Set `"manual"` for untrusted same-user environments. `hub.autoStart` still defaults to `"ask"`.
- ✅ Project dashboard, collapsible desktop sidebar and mobile drawer with search, pins, recent activity and attention filters. One transcript stream per tab; preserve drafts and reading positions when switching agents. Optional Chromium regression: `node test/sidebar.cjs` with Playwright on `NODE_PATH`.

## v0.6.0, pi 1.10.0

**Upgrading a running v0.5.0 background hub:** `/reload` updates pi, not the detached worker. Stop and start the hub once and re-pair the other agents. Subsequent `/web hub restart` operations preserve pairings.

- ✅ `/web hub restart` replaces the background worker via private in-memory IPC. Preserve credentials and pairings, and restore browser routes only for returning links.
- ✅ Right-aligned user bubbles, plain assistant replies and compact tool rows without repeated speaker labels.
- ✅ Display pi's context usage below the composer, refreshed after runs, model changes and compaction.
- ✅ Single Send/Steer/Stop composer action, keyboard shortcuts and a header menu for secondary actions.

## v0.5.0, pi 1.10.0

- ✅ Recheck `PATH` for Node on every background launch to pick up Homebrew upgrades while pi is running.
- ✅ Resolve symlinked background worker paths, allow an absolute `PI_REMOTE_NODE` override for packaged pi runtimes, and report worker startup failures with executable and exit details.

- ✅ `/web`, `/web start` and `--web` ask by default when no hub exists. Global `hub.autoStart` also supports `always` and `never`. `/web standalone` bypasses discovery.
- ✅ Background Node hub with automatic first-agent pairing, independent authenticated management (`/web hub start|status|pair|stop`), and no credentials written to disk. Verified with real pi TUIs: cancel, launch, reload, two agents, launcher exit and shutdown from a second terminal. Dedicated `--web-hub-server` remains available.

## v0.4.0, pi 1.10.0

- ✅ Optional fixed dashboard key: hub-only `PI_REMOTE_HUB_TOKEN` overrides global `hub.token`. Random per start when omitted. No project or standalone fallback. `/web config` redacts the value.
- ✅ Global `hub.bind` and `hub.port` with per-setting CLI overrides and `/web config` provenance. The hub ignores project and standalone settings. Both modes default to loopback (`127.0.0.1` + `::1`) on port 4173. Tailscale is opt-in; the hub refuses startup if explicitly set to `tailscale` but no Tailscale address is available.
- ✅ Optional `--web-hub-server` for multiple live pi processes. `/web` discovers a private Unix socket, verifies a separate per-agent pairing and otherwise remains standalone when no hub exists. All hub network routes require a key, including HTML and loopback. Verified with two agents and a dedicated hub in isolated tmux sessions, `pi install`, Chromium desktop/mobile and no model calls.

## v0.3.0, pi 1.10.0

- ✅ Session controls: click the title to rename, confirm a new session, or fork before a user message. `/name`, `/new` and `/fork` work in the web composer. Verified in two Chromium tabs and a real pi TUI with synthetic history and no model calls.
- ✅ Added an idle-only model and thinking-level picker. Verified scoped and unscoped choices, filtering, live two-tab and TUI updates, and mobile layout in Chromium with an isolated pi 1.10.0 session and no model calls.
- ✅ `/web status` and `/web url` show listening addresses in connected tabs. Private URLs are assembled locally on copy, not broadcast on SSE.
- ✅ Paged long branches and added low-CPU live tool previews. Chromium checks with 10,000 entries fetched 100 on connect and preserved the reader's position when prepending history. A burst of 5,000 updates produced one preview batch.
- ✅ Centered tool rows with the transcript and restored commands, paths and edit details for history and mid-tool connections. Live and replayed results match their calls by ID.
- ✅ Shortened long model IDs in the web header, added labeled client counts and capped reconnect backoff. Verified in Chromium at 320, 390 and 1280 px, including a sixth tab joining after a slot freed up and recovery after token rotation.
- ✅ Prevented duplicate sends and lost edits, isolated drafts by session, and added `viewId` checks for stale browser sends and aborts (including `/tree`). Controls wait for the SSE snapshot and disable on disconnect.
- ✅ Recovered late-started streams from partials and final messages, displayed errors and cancellations, and fixed scroll following for large messages. `--web` now starts only at launch; stopping survives session replacement.
- ✅ Typed subscriptions with cleanup on stop, bounded listener handoff across `/reload` and session replacement, `/tree` snapshot refresh. `make e2e` verifies `/new` and `/reload` on one SSE connection.
- ✅ Fixed rejected restart/bind promises, bare `--web` port precedence, and project configuration: trusted projects can override **only the port**. Move fixed tokens and bind addresses to global settings.
- ✅ Dropped unsanitized tool updates. Fixed CRLF markdown hangs, missing late tool results, stale metadata, and false success on failed stop requests. Verified with `make test`, `make check` and Chromium desktop/mobile.

### Previous release: v0.2.0 (tagged)

v0.2.0 adds `/web status` (URL(s) on demand — start/restart announce only the port, no persistent status-bar entry), fixes the `--web-bind` flag default (was v4-loopback-only, now falls through to the documented loopback v4+v6 default), and simplifies server/extension/web internals (DRY: `normalizePort`/`safe`/`listenOne`/`startFresh`/`trackInflight`, web `applyToolResult`/`renderStreamThink`). E2E now uses a per-run scratch dir with a test-only **project** config (never the user's global config). Annotated tag `v0.2.0` on `main` (2026-08-21); no git remote yet — push + git-install path (`pi install git:…@v0.2.0`) pending a remote. All verification so far used **zero LLM calls** (2-slot local engine — see `AGENTS.md` constraint #2).

| Item | Status |
|---|---|
| In-process extension, zero runtime deps | ✅ |
| `/web` start/stop/restart/status/url/bind in TUI (start/restart announce port only, no status-bar entry; URL(s) on demand via `status`, alias `url`) | ✅ (tmux E2E) |
| `--web` / `--web-port` / `--web-bind` flags | ✅ (fixed: `--web-bind`'s registered default was `"127.0.0.1"`, so bare `pi --web` bound v4-loopback only — deviating from the documented v4+v6 default that `/web` used. Default is now `""` (→ server default) and `pi --web` matches `/web`) |
| Token auth (random per start + fixed via global config) | ✅ (smoke + E2E) |
| pi-convention config paths (`~/.pi/agent/extensions/` + trusted `<cwd>/.pi/`, project port overrides global port) | ✅ (smoke + E2E merge test) |
| `/web config` read-only provenance display (no command writes config — by convention) | ✅ (tmux E2E) |
| Loopback default + Tailscale auto-detect bind | ✅ (smoke + tmux E2E on tailscale0: binds only to the 100.x IP, `/api/state` 200 via that IP, URL printed in TUI) |
| Tailscale dual-stack listen (v4 + v6, same port) + explicit v6 literal bind + bracketed URLs | ✅ (smoke + tmux E2E) |
| Default bind fixed to true loopback v4+v6 (was silently auto-tailscale on tailnet machines — violated the loopback default) | ✅ (smoke + tmux E2E) |
| Snapshot + SSE live stream (text, **thinking**, tools, model, compaction, session name) | ✅ (smoke + protocol-level) |
| Web control: send / steer / follow-up / abort | ✅ (smoke + one real LLM turn via web `send`: 202 → full SSE lifecycle `input→agent→turn→message_start→deltas→message_end` → busy cleared, transcript in snapshot) |
| Session-replacement rebind (`/resume` etc.) + `session_changed` | ✅ (tmux E2E) |
| Auto-stop on quit | ✅ |
| Single-page web UI (no CDN/build) | ✅ visually verified in Playwright headless Chromium (desktop 1280×800, mobile 390×844, token overlay, thinking toggle, composer input, zero console errors) + protocol curl |
| Installable pi package (`pi install` path/git) | ✅ local path (tmux E2E: install → `/web` from installed package → 401/200/SSE → stop → remove; note: pi records local paths *relative* in settings.json — moving the repo breaks the ref). Git path pending a remote |
| Copy-install without any settings link (`~/.pi/agent/extensions/pi-remote/`, auto-discovered via package.json `pi` field) + **Makefile** (`install`/`uninstall`/`test`/`check`/`e2e`) | ✅ (`make e2e` run: installed copy serves `/web`, 401/200, stop, settings.json untouched) |
| README / AGENTS / DESIGN / PLAN docs | ✅ |
| Security review fixes (tailscale detector case fix, custom-entry image strip, no CORS, referrer policy, URL token strip, protocol-relative link reject, SSE backpressure, `maxConnections`, start-race guard, generic 500) | ✅ (smoke) |
| Visual pass fixes — **overlay bug** (`#overlay { display: flex }` overrode the `hidden` attribute, so the token dialog covered the whole app and intercepted every click, even on valid-token loads — invisible to all protocol-level tests) + mobile composer stacking + header title wrap | ✅ (Playwright headless, before/after screenshots) |
| **Write-after-end crash fix** — a slow-dropped SSE client left its *ended* response registered (keep-alive keeps the socket open past `res.end()`, so `close` never fired); the next forwarded event wrote to it and Node 22 emitted an unhandled async `ERR_STREAM_WRITE_AFTER_END` ('error' event, not a sync throw — invisible to the existing try/catches) → `uncaughtException` → pi exited. Fix: drop the client from the set immediately on slow-end + `error` listener on every response (drops dead clients instead of crashing) | ✅ (smoke regression: stalled raw-socket client → slow-drop → next forward → no uncaughtException, server alive) |
| **Stale HTML after `/web stop` + `/web`** — module-level HTML cache was never dropped, so edited `web/index.html` was not served on in-process restart (contradicted AGENTS.md's documented workflow). Fix: `stop()` clears the cache | ✅ (smoke: edit → stop → start serves marker; verified to fail pre-fix) |
| **In-flight message lost on connect** — a message streaming when the web client connected never appeared (pi commits to the session only at `message_end`, so snapshots couldn't contain it; `message_start` is a fire-once broadcast; the client drops deltas for a message whose start it missed) — it only "started working" when the next message arrived. Fix: the extension tracks the in-flight assistant partial and `snapshot()` appends it flagged `streaming`; the web renders it as a live block so deltas append and `message_end` finalizes it | ✅ (smoke: snapshot shape; `test/repro-midstream-connect.ts`: real extension + server + real web UI, two clients connecting mid-message — verified to fail pre-fix) |
| **Hostile-client battery** (same bug class, verified safe): RST mid-body (body-reading and no-body-reading routes), garbage/truncated/unknown-method HTTP, 64 KB header (431), oversized request line (414), 2 MB body (400), RST mid-SSE + forward hammer, HEAD, 6th client (429), stop with in-flight requests, double stop — all under `uncaughtException` + `unhandledRejection` traps | ✅ (smoke) |
| Web composer `/` commands — dispatch via `sendUserMessage({expandPromptTemplates:true})` (TUI parity; extension commands run immediately even mid-stream), autocomplete dropdown from `pi.getCommands()` in the snapshot, `command` echo wire event; built-in TUI commands stay terminal-only | ✅ (smoke + tmux E2E: `/web status` + `/web stop` sent from the web) |

### Next (finish v0.1.0)

1. ✅ **Tag** — `v0.1.0` annotated on `main` (2026-08-20). ⬜ **Push** — no remote exists yet; git-install path (`pi install git:…@v0.1.0`) becomes possible once one does.

Done during the visual pass (2026-08-20): one cheap LLM turn via `POST /api/message` (full wire lifecycle verified) + Playwright headless-Chromium screenshots (desktop/mobile/token-overlay/thinking-toggle/composer). Optional: real-device check (phone on tailnet) whenever convenient.

## Backlog (post-v0.1.0, rough priority order)

### Q1 — polish (small, high value)

- ✅ **Truncate model name** in the web header, keeping the full ID on hover. No pi-remote TUI status bar since v0.2.0.
- ✅ **Reconnect backoff** — jittered exponential delays up to 30 s, with a status indicator and a lightweight auth/capacity probe.
- ✅ **Multi-tab awareness** — optional `?name=iPad` labels, expandable live count, warning at five clients and automatic retries for waiting tabs.
- ⬜ **Image upload** in composer (base64 → `sendUserMessage` image content); render inbound images (currently placeholder).
- ✅ **Tool streaming preview** — text-only tails in expandable rows, batched at most four times per second. No preview work without viewers.
- ✅ **Long transcripts** — newest 100 entries on connect, previous pages on demand via **Load older messages**. Direct `/api/state` still returns the full branch.

### Q2 — features

- ✅ **Slash commands from web** — autocomplete combines `pi.getCommands()` with the three supported session actions. Other built-in TUI commands remain terminal-only.
- ✅ **Session actions from web** — rename via `pi.setSessionName`, new session and fork via command context. Viewing remains current-session-only.
- ✅ **Model/thinking control from web** — load scoped or available models on demand, offer supported levels, and apply only to the current session.
- ⬜ **Visualizations** — investigate existing documented formats; no pi-remote-specific extension protocol or arbitrary HTML.
- ⬜ **Read-only token** — second token type that enables state/stream but rejects message/abort/stop (for sharing a view).
- ⬜ **HTTPS via tailscale serve** — document (or one-shot `tailscale serve --bg`) to terminate TLS on the tailnet.
- ⬜ **`/web token`** — regenerate token at runtime (invalidates existing tabs).

### Q3 — packaging & distribution

- ⬜ Publish to npm (scoped) for `pi install npm:@scope/pi-remote`.
- ⬜ Gallery metadata: `image`/`video` in `package.json` `pi` key (screenshot of the UI).
- ⬜ CI: run `npx jiti test/smoke.ts` + `node --check` on web JS on push.
- ⬜ Browser E2E (Playwright against the fake-bridge harness) to de-risk UI changes without the 2-slot engine.

## Non-goals (explicit scope decisions)

- ➖ **Light theme** — keep the web UI dark regardless of system preference.
- ➖ **Browse arbitrary saved sessions** — the opt-in dashboard lists only paired, live processes, each still serving its current session.
- ➖ **Pixel-perfect TUI mirror** (xterm.js + tmux `pipe-pane`) — structured transcript view chosen; raw-keystroke input has no steer/followUp/stop semantics.
- ➖ **Remote machine execution** (ssh.ts-style tool delegation) — different product.
- ➖ **WebSocket transport** — SSE covers the traffic profile (see DESIGN §6.1).
- ➖ **Auth beyond token** (OAuth, per-user accounts) — single-user tool; token + tailnet ACLs is the threat model.
- ➖ **Building/bundling the web UI** — single-file constraint is deliberate (zero-dep, copy-anywhere).

## Test strategy (summary — details in AGENTS.md #2)

1. `npx jiti test/smoke.ts` — always (node-level, fake bridge, real HTTP; covers auth/routes/SSE/modes/abort/stop/rebind/tokens). `test/repro-midstream-connect.ts` — same harness class but boots the **real web UI**: mid-stream connect / reconnect regression (in-flight message visibility).
2. `npx jiti test/hub.ts` — startup policy and cancellation, detached worker, management authentication, Unix socket permissions, authenticated agent links, mandatory dashboard auth, route isolation, SSE and reconnects.
3. `pi -p "/<cmd>" --no-session -e ./extensions/pi-remote.ts` — extension load + command dispatch with **no LLM call**.
4. `make e2e` — tmux `pi --agent-dir <scratch>/agent --offline --approve --web` → auth → `/new` → `/reload` → rename, start a new session, check a native extension's visible and hidden messages, `/web status` and `/web stop` from the browser API. Both the agent and project settings live only in the scratch directory.
5. Check browser rendering with synthetic events or a saved transcript. Never call a model in tests.

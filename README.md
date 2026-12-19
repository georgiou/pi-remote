# pi-remote

Live web view + full control for your current **pi** session. Watch your tmux session from a browser — on the same machine or anywhere on your Tailscale network — and send prompts, steer, or stop the agent from the web. The terminal keeps working normally the whole time; both clients see the same session.

Built as a pi extension that runs **in-process**. The web server is **off by default** and only exists while you have started it, so the overhead when unused is zero.

```
tmux → pi TUI (unchanged, yours)
         └─ pi-remote extension
              └─ node:http server (only while running)
                   ├─ GET  /              static web UI
                   ├─ GET  /api/state     full session snapshot (JSON)
                   ├─ GET  /api/history   previous page of the current branch
                   ├─ GET  /api/stream    SSE live event stream
                   ├─ HEAD /api/stream    check token and stream availability
                   ├─ GET  /api/models    available models and thinking levels
                   ├─ POST /api/model     change model and/or thinking for this session
                   ├─ POST /api/session   confirm a new session or fork
                   ├─ POST /api/message   send | steer | follow-up
                   ├─ POST /api/abort     stop the current run
                   └─ POST /api/stop      stop the web server
```

## Features

- **Live mirror** — streaming assistant text + thinking, tool calls with args/results, model/thinking changes, compaction, session name
- **Full control from the web** — send prompts, steer mid-run, queue follow-ups, abort the current run, and run `/commands` (extension commands, prompt templates, skills) with an autocomplete dropdown
- **Session actions** — rename the current session, start a fresh one, or fork from an earlier user message
- **Session model picker** — change the model or thinking level when pi is idle, without changing defaults for new sessions
- **Both clients at once** — web input appears in the TUI as a normal user message (with a "web" badge in the web view; the TUI shows a "message sent from web" notification)
- **Auth** — random per-start token; the URL with token is printed on demand via `/web status` (the one-time start note shows only the port; no persistent status line). All API routes require it.
- **Tailscale-aware** — bind to your Tailscale IP (auto-detected) so your phone/laptop on the tailnet can open it
- **Start/stop at will** — `/web` in the TUI; `--web` flag; auto-stops on exit; survives `/new`, `/resume`, `/fork`
- **Minimal overhead** — zero runtime dependencies (Node builtins only); no server until started, no preview processing when no browser is connected
- **Session-switch safe** — open tabs stay connected across `/new`, `/resume`, `/fork`, and `/reload`. `/tree` refreshes the displayed branch. The server rejects browser sends and aborts aimed at a previous session or branch.

## Install

Requires **pi 1.10.0 or newer in the 1.x series**. If upgrading from v0.2.0, move project-level `bind` and `token` settings to the global config and restart pi. Replace any token previously committed to a repository.

Local path (development):

```bash
pi install /path/to/pi-remote
```

Note: pi records local-path installs **relative** to `~/.pi/agent/` in `settings.json` — moving the repo breaks the reference (re-run `pi install` with the new path).

Git:

```bash
pi install git:github.com/<you>/pi-remote
```

Copy (recommended for development — no reference to the repo in settings):

```bash
make install     # copies into ~/.pi/agent/extensions/pi-remote (auto-discovered via package.json)
make uninstall   # removes the copy
```

Other Makefile targets: `make test` (server and web regression tests), `make check` (web JS syntax), `make e2e` (isolated tmux TUI: `--web` → auth → `/new` → `/reload` → web commands → stop). None calls a model.

Quick test without installing:

```bash
pi -e ./extensions/pi-remote.ts
```

Verify with the smoke tests (no pi session or LLM needed):

```bash
npm install && npx jiti test/smoke.ts   # or: make test
```

## Usage

In any pi TUI session (e.g. inside tmux):

| Command | Effect |
|---|---|
| `/web` | Start the web view. When already running, show status (URL + token). |
| `/web stop` | Stop the web view. It stays off across session switches and reloads, even with `--web`. |
| `/web restart` | Restart with a fresh token (unless a fixed token is set in config). |
| `/web status` | Show running state + URL(s) with token (on demand — nothing is shown persistently while running). `/web url` is an alias. |
| `/web config` | Show effective config with per-key provenance (global/project/default) and file status. Read-only — config files are edited by hand, by convention (same as the bundled `sandbox` extension's `/sandbox`). |
| `/web bind <addr>` | (Re)start bound to `<addr>`: an IP (v4/v6), `0.0.0.0`, `::`, or `tailscale` (v4+v6). |


**From the web:** type `/` in the composer to see session actions, extension commands, prompt templates and skills. Tab completes a command. Extension commands run immediately, even while the agent is busy. Templates and skills expand into a message. Other built-in commands such as `/model`, `/resume` and `/compact` are terminal-only.

| Session action | In the browser | Composer shortcut |
|---|---|---|
| Rename | Click the session name (or **Untitled session**) and save the new name. | `/name test` sets it; `/name` shows it. |
| New session | Click **+ New session** and confirm. This doesn’t delete the old session. | `/new` opens the same confirmation. |
| Fork | Click **Fork** on a user message and confirm. The new session contains the conversation **before** that message. | `/fork` lets you choose from loaded user messages. Use **Load older messages** to go further back. |

New and Fork are available only when pi is idle. Both switch the terminal and every connected tab. Fork puts the selected message’s text in the initiating tab’s composer and replaces the terminal editor text, just like pi’s `/fork`. Nothing is sent automatically. These three session commands never go to the model.

Run `/web status` or `/web url` in the terminal or browser to show the listening addresses and port in connected tabs. Choose **Copy URL with token** for a private link. If your browser blocks clipboard access, copy it from the dialog instead. The token stays out of the web transcript. Other extension command notifications still appear only in the terminal.

While a submission is pending, you can keep typing. Enter, Send and Follow-up won't submit twice, and the reply won't erase later edits. On a session or branch switch, the tab sets aside the last unsent draft for that session. Use **Restore draft from this session** to bring it back. Drafts are kept in memory only, not saved across page reloads.

The browser disables controls while disconnected and until it receives a fresh snapshot. It retries automatically after 1–2 seconds, then at increasing randomized intervals up to 30 seconds. If the token changed, enter the new one from `/web status`.

**Change model or thinking level:** When pi is idle, tap the **model name ▾** in the header. Choose a model, a thinking level, or both, then **Apply**. The picker uses your session's scoped models (`--models` or `enabledModels`) or all available models if unscoped. For long lists, filter by model ID or provider. Only supported thinking levels appear; a fixed level such as `off` is shown but can't be changed. On a switch, keep the suggested level or **Use pi default** to let pi choose. Changes sync with the terminal and other tabs and are saved with this session, not as defaults for new sessions.

The header shortens long model IDs; hover over the model for the full ID. Tap the **client count** to see connected tabs. Append `&name=iPad` to a URL from `/web status` to label a tab. Labels stay in the URL and are visible to other connected clients, so don't put secrets in them. At **5/5 full**, additional tabs retry until a connection frees up.

Long sessions open at the latest **100 entries**. Scroll to the top and choose **Load older messages** to prepend another page without losing your place. Pages can be slightly larger to keep tool calls with their results. Reconnecting or switching branches starts back at the newest page.

Tool rows show the command, file or search pattern, even after a refresh. Expand a row marked **live** to watch the latest output from tools that report progress, such as `bash`. Previews are text-only, show the last 2,048 characters and update at most four times per second. The final result replaces the preview. Expand a completed row to inspect its arguments, output and any edit diff. If the original call is missing, the row previews the result instead.

Failed and aborted responses appear in the transcript. Scroll up to read without following new output; return to the bottom to follow it again.

CLI flags (`--web` starts the server once at launch):

```bash
pi --web                                # start on boot, default 127.0.0.1:4173
pi --web --web-port 4174                # custom port
pi --web --web-bind tailscale           # bind to the Tailscale IP (auto-detected)
```

### Tailscale access

```bash
pi --web --web-bind tailscale
```

pi-remote finds your Tailscale address(es) on the Linux `tailscale0` interface — the tailnet IPv4 and IPv6 — and listens on **all of them, same port, no other interface**. `/web status` prints the URL(s); open `http://<tailscale-ip>:4173/?t=<token>` or `http://[fd7a:…]:4173/?t=<token>` from any device on your tailnet. (Detection is Linux-only; elsewhere, pass the address explicitly.)

A specific address works too: `/web bind <ip>` accepts v4 or v6 literals (`/web bind fd7a:115c::1`), and `0.0.0.0` / `::` bind all interfaces (`::` serves both stacks). With a wildcard bind the Tailscale URL(s) show in `/web status` alongside localhost. Prefer `tailscale` over `0.0.0.0`/`::` — it avoids exposing the port on your LAN.

### Config files

The project can override **only the port**. Pi may automatically trust a folder containing only `.pi/pi-remote.json`, so project `bind` and `token` are always ignored. Explicit `/web bind` and `--web` flags take precedence over file settings. Bare `--web` respects the configured port.

| Scope | Path | Notes |
|---|---|---|
| Global | `~/.pi/agent/extensions/pi-remote.json` (or `<agent-dir>/extensions/pi-remote.json`) | `port`, `bind`, `token` |
| Project | `<project>/.pi/pi-remote.json` | `port` only, for trusted projects |

Example global config:

```json
{
  "port": 4173,
  "bind": "tailscale",
  "token": "a-fixed-token-min-8-chars"
}
```

Omit `token` to generate a random one on each start. For a fixed URL, use a long random secret (minimum 8 characters) in the global file. Ports must be integers from 1 through 65535. `/web config` shows the configured values and active listener without printing the token.

## Security model

- Default bind is loopback (`127.0.0.1` + `::1`) — only local processes can reach it, **even when Tailscale is present** (tailnet binding is opt-in via `tailscale`, an explicit IP, or `0.0.0.0`/`::`); the token protects against other local users/processes.
- Over Tailscale, access is protected by Tailscale ACLs **plus** the token. Treat the token like a password: anyone with it has full control of the agent (it can run tools, e.g. bash).
- Tokens are compared in constant time; the static page is public but contains no session data — every data route requires the token.
- CORS headers are intentionally absent — the UI is served same-origin, so a page on another origin cannot read the stream or send messages.
- The token travels in the URL (`?t=`) for the SSE stream; the web UI moves it to `sessionStorage` and strips it from the URL bar on load, and the page is served with `Referrer-Policy: no-referrer`.
- Terminal input is previewed (≤120 chars) in connected browsers so you can see what's being typed in the TUI.
- Max 5 concurrent browser clients; SSE pings every 20 s; stalled SSE clients are dropped rather than buffered; image payloads are stripped from the wire (including custom messages).

## Overhead

| State | Cost |
|---|---|
| Not started (default) | Nothing. The extension only registers a command, flags, and event handlers that no-op. |
| Running, no browser open | One idle `node:http` server (~few MB RSS, ~0 CPU). Event forwarding is skipped entirely when no client is connected. |
| Browser open | One recent page on connect/reconnect, then small assistant deltas and batched tool previews. Closed tool rows don't redraw output. The model list loads only when you open the picker. |

## How it works

- The extension walks back from the current leaf just far enough to fill a page, then forwards normalized events over SSE. Older pages are fetched on demand. `GET /api/state` still returns the full current branch for API clients.
- Ordinary web input goes through `pi.sendUserMessage()` with `deliverAs: "steer" | "followUp"` and `expandPromptTemplates: true` — the same path as terminal input, so both clients share one session and pi's normal queueing + slash-command semantics.
- During session replacement the server drops its old pi context, keeps browser streams open, then sends `session_changed` with the new snapshot. Session requests briefly return 503 during the switch. On quit it stops immediately; if no replacement takes over, it stops after 30 seconds.

## Docs

- [`docs/DESIGN.md`](docs/DESIGN.md) — architecture, lifecycle, wire protocol & API spec, design decisions
- [`docs/PLAN.md`](docs/PLAN.md) — current status, backlog, non-goals
- [`AGENTS.md`](AGENTS.md) — working rules for AI agents (test constraints, hard limits, definition of done)

## Project layout

```
extensions/pi-remote.ts   extension entry: commands, flags, lifecycle, event bridge
extensions/server.ts      HTTP + SSE server, auth, snapshot, tailscale detection
web/index.html            single-page UI (no CDN, no build step)
test/smoke.ts             node-level smoke tests (fake bridge, real HTTP)
docs/                     design + plan
```

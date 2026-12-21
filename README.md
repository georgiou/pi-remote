# pi-remote

Live web view + full control for your current **pi** session. Watch your tmux session from a browser — on the same machine or anywhere on your Tailscale network — and send prompts, steer, or stop the agent from the web. The terminal keeps working normally the whole time; both clients see the same session.

The pi extension is **off by default**. Run `/web` to choose between a standalone server in pi and a [background hub](#multiple-agents-on-one-host) that controls several live pi processes from one authenticated dashboard.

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
- **Auth** — random credentials per start unless configured. Use `/web status` for a standalone link or `/web hub status` for a background dashboard login.
- **Tailscale-aware** — bind to your Tailscale IP (auto-detected) so your phone/laptop on the tailnet can open it
- **Start/stop at will** — `/web` in the TUI or the `--web` flag. Quitting pi disconnects that session, not the background hub.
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
pi install git:github.com/georgiou/pi-remote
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
| `/web` or `/web start` | Pair with an existing hub, otherwise ask how to start. If already sharing, show status. |
| `/web standalone` | Start a separate HTTP server without checking for a hub or asking. |
| `/web hub start` | Start a background hub and connect this session without asking. |
| `/web hub status` | Show background hub addresses, connected count, browser login and management key in the terminal. |
| `/web hub pair` | Generate a pairing key for one more agent. `/web pair` also works. |
| `/web hub stop` | Shut down the background hub for all agents. |
| `/web stop` | Disconnect just this agent or stop its standalone server. It stays off across session switches and reloads. |
| `/web restart` | Repeat discovery for this agent. Does not restart a background hub. |
| `/web status` | Show standalone URL(s) with token, hub connection status, or dashboard credentials (hub terminal only). `/web url` is an alias. |
| `/web config` | Show effective config with per-key provenance (global/project/default) and file status. Read-only — config files are edited by hand, by convention (same as the bundled `sandbox` extension's `/sandbox`). |
| `/web bind <addr>` | (Re)start bound to `<addr>`: an IP (v4/v6), `0.0.0.0`, `::`, or `tailscale` (v4+v6). |


**From the web:** type `/` in the composer to see session actions, extension commands, prompt templates and skills. Tab completes a command. Extension commands run immediately, even while the agent is busy. Templates and skills expand into a message. Other built-in commands such as `/model`, `/resume` and `/compact` are terminal-only. Use the terminal to change sharing mode or manage the hub, not the browser composer.

| Session action | In the browser | Composer shortcut |
|---|---|---|
| Rename | Click the session name (or **Untitled session**) and save the new name. | `/name test` sets it; `/name` shows it. |
| New session | Click **+ New session** and confirm. This doesn’t delete the old session. | `/new` opens the same confirmation. |
| Fork | Click **Fork** on a user message and confirm. The new session contains the conversation **before** that message. | `/fork` lets you choose from loaded user messages. Use **Load older messages** to go further back. |

New and Fork are available only when pi is idle. Both switch the terminal and every connected tab. Fork puts the selected message’s text in the initiating tab’s composer and replaces the terminal editor text, just like pi’s `/fork`. Nothing is sent automatically. These three session commands never go to the model.

In standalone mode, run `/web status` or `/web url` in the terminal or browser to show the listening addresses and port in connected tabs. Choose **Copy URL with token** for a private link. If your browser blocks clipboard access, copy it from the dialog instead. The token stays out of the web transcript. Other extension command notifications still appear only in the terminal.

While a submission is pending, you can keep typing. Enter, Send and Follow-up won't submit twice, and the reply won't erase later edits. On a session or branch switch, the tab sets aside the last unsent draft for that session. Use **Restore draft from this session** to bring it back. Drafts are kept in memory only, not saved across page reloads.

The browser disables controls while disconnected and until it receives a fresh snapshot. It retries automatically after 1–2 seconds, then at increasing randomized intervals up to 30 seconds. If the token changed, enter the new one from `/web status`.

**Change model or thinking level:** When pi is idle, tap the **model name ▾** in the header. Choose a model, a thinking level, or both, then **Apply**. The picker uses your session's scoped models (`--models` or `enabledModels`) or all available models if unscoped. For long lists, filter by model ID or provider. Only supported thinking levels appear; a fixed level such as `off` is shown but can't be changed. On a switch, keep the suggested level or **Use pi default** to let pi choose. Changes sync with the terminal and other tabs and are saved with this session, not as defaults for new sessions.

The header shortens long model IDs; hover over the model for the full ID. Tap the **client count** to see connected tabs. Append `&name=iPad` to a URL from `/web status` to label a tab. Labels stay in the URL and are visible to other connected clients, so don't put secrets in them. At **5/5 full**, additional tabs retry until a connection frees up.

Long sessions open at the latest **100 entries**. Scroll to the top and choose **Load older messages** to prepend another page without losing your place. Pages can be slightly larger to keep tool calls with their results. Reconnecting or switching branches starts back at the newest page.

Tool rows show the command, file or search pattern, even after a refresh. Expand a row marked **live** to watch the latest output from tools that report progress, such as `bash`. Previews are text-only, show the last 2,048 characters and update at most four times per second. The final result replaces the preview. Expand a completed row to inspect its arguments, output and any edit diff. If the original call is missing, the row previews the result instead.

Failed and aborted responses appear in the transcript. Scroll up to read without following new output; return to the bottom to follow it again.

CLI flags (`--web` runs the same discovery and selection once at launch):

```bash
pi --web                                # pair or ask; default bind is loopback
pi --web --web-port 4174                # custom port
pi --web --web-bind tailscale           # bind to the Tailscale IP (auto-detected)
```

### Multiple agents on one host

Use one Git, local or copy installation on Unix with Node 22.19+. You don't need a second pi session, tmux or a service manager.

Each background launch uses an absolute `PI_REMOTE_NODE` override first, then the first executable `node` in an absolute directory on pi's `PATH`, then pi's own executable. This picks up Homebrew symlink changes without restarting pi. To pin a runtime, launch with `PI_REMOTE_NODE="$(command -v node)" pi`. Node cannot run the TypeScript worker directly from inside `node_modules`; use the Git install above.

1. Run `/web` in the first session. Choose **Start a background hub and connect**. The hub starts in its own Node process and pairs this agent automatically. **Start standalone** shares only this session. **Cancel** or Esc changes nothing.
2. In the launching terminal, run `/web hub status`. **Save the management key privately before quitting pi.** Open a displayed address and sign in as **`pi`** with the **network key** as the password. Every hub route requires authentication, including on localhost. Anyone with the network key controls all paired agents. Browsers may cache HTTP Basic credentials.
3. Run `/web hub pair` in the launching terminal. In another agent run `/web` and paste the **agent pairing key** into the prompt. Generate a separate pairing key for each agent. Select a connected session on the dashboard to open it.
4. `/web stop` or quitting pi disconnects only that agent. The background hub stays up even with zero agents. `/web hub stop` shuts it down. From a different pi terminal, enter the **management key** when prompted by `/web hub status`, `/web hub pair` or `/web hub stop`. Never paste keys into chat or command arguments.

The management key is independent of the login and agent keys. The launching process remembers it across `/reload` and session changes, but the extension never writes it to disk. If you lose it and the original terminal is gone, verify the `extensions/hub-worker.ts` process belongs to this hub before sending it `SIGTERM`. Do not delete a live socket.

**Dedicated alternative:** `pi --web-hub-server` still runs the hub in the foreground without publishing its own session. Use `/web status`, `/web pair` and `/web stop` in that dedicated terminal. Quitting it stops that hub. Both hub modes default to loopback on port `4173` with no port fallback; use `--web-port 4174` if needed or [opt in to Tailscale](#tailscale-access).

**Local discovery:** agents connect only to `~/.pi/remote/hub.sock` (`<agent-dir>/remote/hub.sock` with a custom agent directory). The hub creates a private directory (`0700`) and socket (`0600`). With bwrap, make that directory visible at the same location in each sandbox. The socket is not proof of identity: a separate pairing key authenticates both ends. Keep the hub's code and credentials outside other agents' write access; a shared writable home is not isolation between same-UID processes.

A detached hub stays inside its original sandbox. If bwrap tears down the PID namespace or kills the process group on exit, launch the hub in a longer-lived sandbox instead. Unsafe permissions, a missing socket for a configured pairing, failed authentication or a stale socket stop startup rather than silently exposing a listener. If the hub crashed, verify no hub is running before removing a stale `hub.sock`. `/web standalone` and `/web bind <addr>` explicitly bypass discovery.

For unattended pairing, give the hub a comma-separated `PI_REMOTE_HUB_PAIRS` list of independent random secrets and each agent just its own `PI_REMOTE_HUB_PAIR`. Generate each with `node -p 'require("node:crypto").randomBytes(32).toString("base64url")'`. Pass them privately to the respective processes, not via a shared profile or project file. Reusing these pairings across hub restarts allows automatic reconnection. They never authorize dashboard access. Agents retry a lost link without opening a TCP listener. For fresh pairings after a restart, generate new keys and run `/web restart` in each agent.

### Tailscale access

Both modes default to loopback. To listen on your tailnet instead, choose one:

```bash
pi --web --web-bind tailscale             # choose standalone or background hub
pi --web-hub-server --web-bind tailscale  # dedicated foreground hub
```

pi-remote listens on the IPv4 and IPv6 addresses it finds on Linux `tailscale0`, on the same port and no other interface. The hub refuses to start in this mode if it finds no Tailscale address. Use `/web hub status` for background hub URLs, or `/web status` for a dedicated hub or standalone session. For the hub, sign in as `pi` with the network key; standalone URLs include the token.

In **standalone mode only**, a specific address works too: `/web bind <ip>` accepts v4 or v6 literals (`/web bind fd7a:115c::1`), and `0.0.0.0` / `::` bind all interfaces (`::` serves both stacks). With a wildcard bind the Tailscale URL(s) show in `/web status` alongside localhost. Prefer `tailscale` over `0.0.0.0`/`::` — it avoids exposing the port on your LAN.

### Config files

The project can override **only the standalone port**. Pi may automatically trust a folder containing only `.pi/pi-remote.json`, so project `bind`, `token` and `hub` settings are always ignored. Explicit `/web bind` and CLI flags take precedence over file settings.

| Scope | Path | Notes |
|---|---|---|
| Global | `~/.pi/agent/extensions/pi-remote.json` (or `<agent-dir>/extensions/pi-remote.json`) | Standalone `port`, `bind`, `token`; hub `hub.autoStart`, `hub.bind`, `hub.port`, `hub.token` |
| Project | `<project>/.pi/pi-remote.json` | Standalone `port` only, for trusted projects |

Example global config for IPv4 loopback only (omit both `bind` fields to listen on IPv6 loopback too):

```json
{
  "bind": "127.0.0.1",
  "port": 4173,
  "hub": {
    "autoStart": "ask",
    "bind": "127.0.0.1",
    "port": 4173
  }
}
```

**`hub.autoStart`** applies to `/web`, `/web start`, `/web restart` and `pi --web` only when there is no hub or configured agent pairing. An existing hub always requires pairing; no setting starts anything on a plain `pi` launch.

| Value | When no hub is running |
|---|---|
| `"ask"` (default) | Choose background hub, standalone or cancel. Without a UI, nothing starts. |
| `"always"` | Start a background hub and pair the launching agent automatically. |
| `"never"` | Start standalone, as in v0.4.0. |

For unattended startup without a terminal, supply a distinct `PI_REMOTE_HUB_ADMIN` to the trusted launcher (32 random bytes encoded as base64url, generated like a pairing key). The same secret can authorize later management from a trusted TUI. Never distribute it to agents or put it in a shared profile.

**Hub:** `--web-bind` and `--web-port` override the corresponding `hub` settings independently. Omit `hub.bind` for both loopback addresses, or set it to `127.0.0.1`, `::1` or `tailscale`. `hub.port` defaults to `4173`. The hub never inherits top-level settings. `/web config` shows the startup policy and its source without revealing credentials. Apply hub changes with `/web hub stop` then `/web hub start` (or `/web restart` in a dedicated hub). Restarting clears interactive pairings.

**Hub network key:** authentication is always required. The hub uses `PI_REMOTE_HUB_TOKEN` first, then `hub.token` in the global file, otherwise a fresh random key per start. For a fixed key, generate one with `node -p 'require("node:crypto").randomBytes(32).toString("base64url")'`. Use a unique value (8–256 printable ASCII characters, no spaces), distinct from the standalone token and agent pairing keys. Blank or invalid values prevent startup.

**Shared sandbox home:** anyone who can read `hub.token` can control every paired agent. Prefer a random key or inject `PI_REMOTE_HUB_TOKEN` only into the dedicated hub process. Do not put it in a shared shell profile or project config. If you use a private global file, restrict it to your user (`chmod 600`); that does not isolate processes sharing your UID.

**Standalone:** omit `token` to generate a random one on each start. For a fixed URL, use a long random secret (minimum 8 characters) in the global file. All ports must be integers from 1 through 65535.

## Security model

- **Standalone and hub** default to loopback (`127.0.0.1` + `::1`), even when Tailscale is present. The hub rejects LAN and wildcard binds.
- Over Tailscale, access is protected by Tailscale ACLs **plus** the token. Treat the token like a password: anyone with it has full control of the agent (it can run tools, e.g. bash).
- Tokens are compared in constant time. Only the standalone static page is public; the hub checks its own network key before serving even HTML. HTTP Basic is not encryption: keep access on loopback, an SSH tunnel or Tailscale.
- CORS headers are intentionally absent — the UI is served same-origin, so a page on another origin cannot read the stream or send messages.
- In standalone mode the token travels in the URL (`?t=`) for the SSE stream; the web UI moves it to `sessionStorage` and strips it from the URL bar on load, and the page is served with `Referrer-Policy: no-referrer`.
- Terminal input is previewed (≤120 chars) in connected browsers so you can see what's being typed in the TUI.
- Max 5 concurrent browser clients; SSE pings every 20 s; stalled SSE clients are dropped rather than buffered; image payloads are stripped from the wire (including custom messages).

## Overhead

| State | Cost |
|---|---|
| Not started (default) | Nothing. The extension only registers a command, flags, and event handlers that no-op. |
| Running, no browser open | One HTTP listener per bound address. A background hub uses its own Node process; paired agents have no TCP listeners. Event forwarding is skipped without clients. |
| Browser open | One recent page on connect/reconnect, then small assistant deltas and batched tool previews. Closed tool rows don't redraw output. The model list loads only when you open the picker. |

## How it works

- The extension walks back from the current leaf just far enough to fill a page, then forwards normalized events over SSE. Older pages are fetched on demand. `GET /api/state` still returns the full current branch for API clients.
- Ordinary web input goes through `pi.sendUserMessage()` with `deliverAs: "steer" | "followUp"` and `expandPromptTemplates: true` — the same path as terminal input, so both clients share one session and pi's normal queueing + slash-command semantics.
- During session replacement the server drops its old pi context, keeps browser streams open, then sends `session_changed` with the new snapshot. Session requests briefly return 503 during the switch. On quit the session's listener or agent link stops immediately; if no replacement takes over, it stops after 30 seconds. This does not stop a background hub.

## Docs

- [`docs/DESIGN.md`](docs/DESIGN.md) — architecture, lifecycle, wire protocol & API spec, design decisions
- [`docs/PLAN.md`](docs/PLAN.md) — current status, backlog, non-goals
- [`AGENTS.md`](AGENTS.md) — working rules for AI agents (test constraints, hard limits, definition of done)

## Project layout

```
extensions/pi-remote.ts   extension entry: commands, flags, lifecycle, event bridge
extensions/server.ts      HTTP + SSE server, auth, snapshot, tailscale detection
extensions/hub.ts         optional keyed dashboard and paired Unix socket links
extensions/background.ts  background launcher and authenticated local management
extensions/hub-worker.ts  independent Node hub process
test/hub.ts               hub auth, routing and lifecycle tests
web/index.html            single-page UI (no CDN, no build step)
test/smoke.ts             node-level smoke tests (fake bridge, real HTTP)
docs/                     design + plan
```

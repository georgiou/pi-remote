# pi-remote

View and control your live [pi](https://pi.dev/) sessions from a browser. Send prompts, follow tool output, steer an active response or stop it. The browser and terminal control the same session, so you can switch between them without losing your place.

Use **standalone** for one session or a **hub** for several pi processes on the same machine. One installation supports both. Nothing is shared until you start it.

## Install

Run this in a shell in the environment where you use pi:

```sh
pi install git:github.com/georgiou/pi-remote
```

Restart pi or run `/reload` in an existing session. Use `pi list` in your shell to confirm the installation. No separate hub package or service is needed.

Requires pi 1.10.0 or newer in the 1.x series. The hub uses Unix sockets and requires Node.js 22.19+.

**Switching from a manual copy?** Move `~/.pi/agent/extensions/pi-remote/` outside the `extensions` directory before installing so pi doesn't load two copies. Leave `~/.pi/agent/extensions/pi-remote.json` in place. It's your configuration.

## Open your first session

1. In the pi terminal, enter `/web`.
2. Choose **Start standalone**. If a hub is already running, use `/web standalone` to skip pairing.
3. Enter `/web status` and open the full URL it prints, including `?t=…`, in a browser on the same machine.
4. Send a message from the browser. You'll see the response in both the browser and the terminal.

Run `/web stop` to stop sharing. Quitting pi also stops the standalone server.

**Keep the link private.** Anyone with it can control the agent, including running tools such as Bash. By default, pi-remote listens only on loopback. For access from a phone or another computer, see [Tailscale access](#tailscale-access).

## Use one dashboard for multiple agents

### Start the hub

Run `/web hub start` in the pi session you want to share. **This starts the background hub and automatically connects your current session as the first agent.** You don't need to run `/web` again or enter a pairing key.

Choosing **Start a background hub and connect** from the `/web` menu does the same thing.

Run `/web hub status` in that same terminal. Open a displayed address and sign in with username **`pi`** and the **network key** as the password.

**Save the management key privately before quitting the launching session.** The hub keeps running after pi exits, but the extension doesn't save that key to disk. You'll need it to manage the hub from another pi process.

### Connect another agent

Run `/web` in each additional pi session, or start it with `pi --web`. By default, agents using the same pi home join the running hub automatically. Select the new session in the dashboard or sidebar.

**Local pairing trusts your OS account.** Any process with access to the private `remote/join.sock` can register an agent. Each gets a separate in-memory key, not browser access, control over other sessions or hub management. If you share your pi home with untrusted sandboxes, use manual pairing instead.

### Require manual pairing

Set `"hub": { "pairing": "manual" }` in `~/.pi/agent/extensions/pi-remote.json` on the hub and joining agents. With a shared pi home, edit just one file. To change the running hub's policy, use `/web hub stop` then `/web hub start`; `/web hub restart` preserves the current settings.

| Where | What to do |
|---|---|
| First pi terminal | Run `/web hub pair` and copy the new **agent pairing key**. |
| Second pi terminal | Run `/web` and paste the pairing key into the prompt. |
| Browser | Select the new session on the dashboard. Use the sidebar or **☰** to switch agents. |

Repeat with a fresh pairing key for each additional agent. Use `/web hub pairs` to list manual pairing IDs and connected dashboard IDs, then `/web hub revoke <id>` with the 16-character **pairing ID** to disconnect that agent and invalidate its key. This also works in a dedicated hub terminal. Remove revoked keys from `PI_REMOTE_HUB_PAIRS` before a cold start. Revocation cannot prevent a trusted local process from registering again through `join.sock`. If the second terminal asks for a **management key**, you ran a hub management command. Cancel it and run just `/web` to join.

### Find and switch sessions

The dashboard groups agents by working directory. Expand a project, search by session name, folder or agent ID, or select **Recent** to sort by last activity. Click **☆** to pin an agent at the top in this browser.

- **Keyboard:** Press Ctrl+K (⌘+K on Mac) to search all connected sessions by name, folder or agent ID, regardless of sidebar filters. Use ↑/↓ and Enter to switch or Esc to cancel.
- **Desktop:** Use **☰** to collapse or reopen the sidebar. Select **pi-remote · Sessions** to return to the full dashboard.
- **Mobile:** Tap **☰** to open the session drawer. Tap a session to switch or tap outside to dismiss it.
- **Attention** shows failed runs and runs that finished in another session while this tab was open. Selecting a finished session clears its notification. The list refreshes every five seconds.

A pencil **✎** beside a session marks an unsent draft in this tab. Switching within a tab keeps drafts and reading positions in memory for up to 128 other agents, preferring to discard scroll positions before drafts. Each agent retains drafts for the last 64 sessions. Reloading the page clears them. Only the selected session streams its transcript.

### Restart after updating

**v0.7.0 changes the default for newly started hubs.** Local pairing lets processes with access to `~/.pi/remote/join.sock` register an agent. If you share your pi home with untrusted processes, [set `hub.pairing` to `"manual"`](#require-manual-pairing) before starting the hub. Browser authentication is still required.

After `pi update git:github.com/georgiou/pi-remote`, run these commands in the launching pi terminal:

```text
/reload
/web hub restart
```

The worker checks the original launcher's `PATH` for Node again on restart, so a Homebrew upgrade can replace the executable. An explicit `PI_REMOTE_NODE` still takes priority. If a different hub has replaced yours, a rejected stored management key triggers a prompt for the new one.

The background hub reloads its code, keeping the same addresses, browser login, management key and agent pairings **in memory only**. Disconnected agents watch for the hub socket to return and reconnect with a short randomized delay. If the socket is missing, they also check every five minutes. If watching is unavailable, retries back off to at most one minute. Leave browser tabs open; if an agent was unavailable during the restart, select it again on the dashboard. Refresh the page for updated browser code. Run `/reload` in each agent to pick up agent-side changes. If the link needs upgrading, it reconnects with the existing key; select it again on the dashboard. Compatible reloads keep the same URL.

**Upgrading a running v0.6.0 hub:** `/web hub restart` preserves manual pairing. To enable local pairing instead, run `/web hub stop` then `/web hub start` and use `/web restart` in the other updated agents. This replaces random browser and management keys and clears interactive pairings. Use `/web hub status` for the new credentials.

**First upgrade from a version without `hub restart`:** the old worker can't hand off its keys. Stop and start it once and pair the agents again. After that, use `/web hub restart` instead of stop/start. A crash, reboot or explicit stop still loses interactive pairings.

### Disconnect or stop

- `/web stop` or quitting pi disconnects **only that agent**. In the browser, choose **⋯ → Disconnect**.
- `/web hub stop` shuts down the **entire background hub**. Running local agents, including the launching agent, keep retrying. Use `/web stop` on any agent that should stay disconnected.
- To manage the hub after the first pi session exits, run `/web hub status`, `/web hub pair`, `/web hub restart` or `/web hub stop` in another pi terminal and enter the saved management key when prompted.

If you prefer a dedicated foreground hub, run `pi --web-hub-server` in a separate terminal. That pi session isn't shared. Use `/web status`, `/web pair` and `/web stop` there. Unlike a background hub, it stops when you quit that terminal's pi process.

## Browser controls

- **↑ Send / Steer:** Click the arrow or press Enter to send. During a run, this steers the agent. Shift+Enter adds a newline.
- **■ Stop:** While the agent is working and the composer is empty, the arrow becomes a stop button. With a draft, press Esc or choose **⋯ → Stop generation** to keep your text and stop the run.
- **Follow-up:** To wait until the current run finishes, use Ctrl+Enter (⌘+Enter on Mac) or **⋯ → Send follow-up**.
- **Context:** Below the message box, pi shows the percentage used and the token count against the context limit. Long sessions load the reading after the transcript, without waiting for a new message. During a run the bar updates as pi saves messages and tool results, not token by token. `?` means pi doesn't have an estimate yet.
- **History:** Scroll up to pause automatic following. The **↓** button highlights when new output arrives. Click it to jump to the latest message and resume following. Use **Load older messages** to read beyond the latest 100 entries. Your messages appear on the right. Hover over a message to see its source when available. Expand tool rows to inspect arguments and results. Images are omitted.
- **Copy:** Use the copy button beside a completed reply for its original Markdown without thinking or tools. The button inside a code block copies just the code. Buttons appear on hover or keyboard focus and stay visible on touch screens.
- **Transcript filters:** Open **⋯** and choose **Hide thinking**, **Hide tools**, or both. Hide tools covers calls, previews and results. Selecting both gives you the text-only layout with thin dividers between messages and a **Working…** indicator during a run. This browser remembers each choice. These filters only change the display, not what pi runs, saves or sends to the browser.
- **Session:** Click the title to rename the session. Open **⋯** and choose **New session** or **Fork session** while idle. These actions affect the terminal and every connected tab. Fork restores the selected prompt for editing without sending it.
- **Model:** Click the model name while idle to change the model or thinking level for this session only.
- **Commands:** Type `/` for suggestions and press Tab to complete. `/name`, `/new` and `/fork` are available in the browser. Use the terminal for hub management and sharing changes.

Up to five browser clients can view each agent at once. A disconnected tab retries automatically. If you restart a standalone server with a random token, get a fresh link with `/web status`.

### Other pi extensions

Messages that extensions send with `pi.sendMessage({ display: true, … })` appear in the transcript with their type and formatted text. Idle commands can take about a second to appear. Hidden messages, private extension entries and arbitrary result metadata aren't forwarded. **Displayed text and tool arguments are still visible** to anyone with browser access. Terminal-only widgets, custom renderers and prompts stay in pi.

If you use [pi-subagents](https://github.com/nicobailon/pi-subagents) with its v1 fleet API, the current session shows a collapsible **active subagents** row above the composer. Expand it for each child's name, activity, model and token count when available. It disappears when there's no active work. This panel is read-only; it doesn't open child transcripts or expose RPC controls. No extra configuration or integration package is needed.

When upgrading a running older listener, use `/web stop`, `/reload` and `/web` once to load the new message filtering and extension support. For a background hub, also use `/web hub restart` to serve the updated browser UI, then refresh the page.

## Tailscale access

For access from another device on your tailnet, run this in a shell on the machine hosting pi:

```sh
pi --web --web-bind tailscale
```

Choose standalone or a background hub. Use `/web status` for the standalone link or `/web hub status` for the dashboard address and login. If you're joining an existing hub, change the bind setting on the hub itself instead.

Automatic detection uses the Linux `tailscale0` interface. An explicitly configured Tailscale hub won't start if it can't find an address there. On macOS, use loopback with an SSH tunnel, or use `/web bind <ip>` with your specific Tailscale IP in standalone mode.

HTTP Basic authentication doesn't encrypt traffic. Keep the dashboard on loopback, an SSH tunnel or Tailscale. Avoid wildcard addresses such as `0.0.0.0` and `::`, which can expose standalone sessions to your LAN. The hub rejects wildcard and LAN binds.

## Configuration

No configuration file is required. Both modes default to `127.0.0.1` and `::1`, port `4173`, and independent random credentials. Run `/web config` to inspect settings without revealing secrets.

To change the defaults, edit `~/.pi/agent/extensions/pi-remote.json` (or `<agent-dir>/extensions/pi-remote.json` with `--agent-dir`). For example, to keep standalone on port `4173` and run the hub on `4174`:

```json
{
  "port": 4173,
  "hub": {
    "autoStart": "ask",
    "port": 4174
  }
}
```

### Choose what `/web` does

If a hub exists, `/web` joins automatically by default (`hub.pairing: "local"`). An explicit `PI_REMOTE_HUB_PAIR` takes precedence. To require a key, [configure manual pairing](#require-manual-pairing). Otherwise, `hub.autoStart` controls `/web`, `/web start`, `/web restart` and `pi --web`:

| Value | When no hub is running |
|---|---|
| `"ask"` (default) | Choose background hub, standalone or cancel. Esc changes nothing. Without a UI, nothing starts. |
| `"always"` | Start a background hub and connect this session automatically. |
| `"never"` | Start standalone, as in v0.4.0. |

Use `/web standalone` to bypass discovery regardless of this setting. Running plain `pi` never starts sharing automatically.

### Addresses and credentials

| Setting | Standalone | Hub |
|---|---|---|
| Address | `bind`: specific IPv4 or IPv6 address, or `tailscale` | `hub.bind`: `127.0.0.1`, `::1` or `tailscale` |
| Port | `port`: tries up to 10 higher ports if busy | `hub.port`: uses exactly the configured port |
| Fixed login | `token`: standalone URL token | `hub.token`: browser password for all paired agents |

Omit `bind` for both loopback addresses. The hub never inherits top-level settings. `--web-bind` and `--web-port` override the corresponding settings at launch. A trusted project's `.pi/pi-remote.json` can change **only the standalone port**.

Use `/web restart` to repeat discovery for the current agent. `/web hub restart` keeps the running hub's settings. To apply new network settings or rotate credentials, run `/web hub stop` followed by `/web hub start`. This clears interactive pairings. **Local agents automatically rejoin** a new local hub at the same socket, even after a crash. They don't start a replacement hub themselves. Open the dashboard again to select the new session URLs and use `/web hub status` in the new launching terminal for the current login. With manual pairing, generate new keys and use `/web restart` in the other agents. Explicit `PI_REMOTE_HUB_PAIR` keys are never replaced automatically.

For fixed credentials, use a different long random secret for each purpose. Generate one at a time in a trusted shell:

```sh
node -p 'require("node:crypto").randomBytes(32).toString("base64url")'
```

Standalone tokens require at least 8 characters. Fixed hub passwords require 8–256 printable ASCII characters without spaces. Never put credentials in project files, chat messages or command arguments.

### Shared sandboxes and unattended startup

Agents need access to the same `~/.pi/remote/hub.sock` (`<agent-dir>/remote/hub.sock` with a custom agent directory). If your sandboxes share the same pi home, install once. A detached hub can survive pi exiting but not the destruction of its sandbox's PID namespace. Launch it in a longer-lived sandbox if needed.

The socket accepts agent connections, not commands for other sessions. Each agent gets only its own pairing key. A shared writable home doesn't isolate processes running as the same user: an agent that can replace the worker code could read secrets on restart. For stronger isolation, run the hub in a trusted sandbox, keep its installation and credentials private, and share only the `remote/` socket directory with agent sandboxes (read-only where possible). For unattended operation, supply these variables privately to the indicated processes, not in a shared shell profile:

| Variable | Purpose |
|---|---|
| `PI_REMOTE_HUB_TOKEN` | Browser password for the hub. Overrides `hub.token`. |
| `PI_REMOTE_HUB_ADMIN` | Separate management key for the background hub. Required for background startup without a terminal. |
| `PI_REMOTE_HUB_PAIRS` | Comma-separated keys to preauthorize on the hub. Reuse them across restarts for automatic reconnection. |
| `PI_REMOTE_HUB_PAIR` | One agent's own pairing key. If its hub is missing, the agent won't start a different server. |

Use the generator above for each management and pairing key. Never share the management key with agents that only need to join.

## Troubleshooting

- **Background hub won't start:** Check `node -v`. The launcher checks `PI_REMOTE_NODE`, then looks for `node` on pi's `PATH`, then tries pi's own executable. To select a specific Node installation, run `PI_REMOTE_NODE="$(command -v node)" pi`. Use the Git install above rather than a package under `node_modules`.
- **Port already in use:** Stop the other listener or launch with `pi --web --web-port 4174`.
- **Pairing limit:** A hub holds 64 keys. At capacity it reuses slots from disconnected local agents first. Active, newly issued and manual keys are protected. Use `/web hub pairs` and `/web hub revoke <id>` to free unused manual slots.
- **Pairing fails:** Check that both sessions use the same pairing policy and socket directory. Local mode needs `join.sock` as well as `hub.sock`. If the hub predates local pairing, update it and run `/web hub stop` then `/web hub start`. In manual mode, use a fresh agent key. Never remove either socket unless you've verified that no hub is running. Unsafe permissions or failed authentication stop startup rather than opening another listener.
- **Lost the management key:** If the original pi process is still running, use `/web hub status` there. Otherwise, identify and verify the correct `extensions/hub-worker.ts` process before sending it `SIGTERM`. Start a new hub and pair the agents again.

## Update or uninstall

Run the appropriate command in your shell:

```sh
pi update git:github.com/georgiou/pi-remote
```

```sh
pi remove git:github.com/georgiou/pi-remote
```

For an update, follow [Restart after updating](#restart-after-updating). Before removal, stop the background hub. Restart pi or run `/reload` afterward. To install a specific release instead of tracking the default branch, append the tag to the install source, for example `pi install git:github.com/georgiou/pi-remote@v0.7.0`.

# pi-remote

View and control your live [pi](https://pi.dev/) sessions from a browser. Send prompts, follow tool output, steer an active response or stop it. The browser and terminal control the same session, so you can switch between them without losing your place.

Use **standalone** for one session or a **hub** for several pi processes on the same machine. One installation supports both. Nothing is shared until you start it.

## Install

For the latest stable release, install [**@georgiou/pi-remote** from npm](https://www.npmjs.com/package/@georgiou/pi-remote) in the shell where you use pi:

```sh
pi install npm:@georgiou/pi-remote
```

Restart pi or run `/reload` in an existing session. Use `pi list` in your shell to confirm the installation. No build step, separate hub package or service is needed.

**For development**, use `pi install git:github.com/georgiou/pi-remote` instead. This tracks `main` and can include unreleased changes. You can also [pin a specific release](docs/UPGRADING.md#pin-a-release).

Install only one source. The unscoped `pi-remote` on npm is a different project.

Requires pi 1.10.0 or newer in the 1.x series. The hub uses Unix sockets and requires Node.js 22.19+.

Already using pi-remote? See the [changelog](CHANGELOG.md), [update or uninstall](#update-or-uninstall) or [switch from a manual copy](docs/UPGRADING.md#switch-from-a-manual-copy).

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

**Local pairing trusts your OS account.** Any process with access to the private `remote/join.sock` can register an agent. Each gets a separate in-memory key, not browser access, control over other sessions or hub management. If untrusted processes can access your pi home, use manual pairing instead.

### Check hub status or sign in as a manager

`/web hub status` (or `/web hub`) never asks for a key. Connected agents see the hub's addresses and the number of connected agents. If you haven't joined, it reports whether it found a hub socket without connecting your session.

Only a managing terminal also sees the **network key** and **management key**. The launching terminal already has this access. To manage the background hub from another trusted pi terminal, run `/web hub login` and enter the saved **management key** at the prompt, not on the command line. This works even if the launching terminal has closed.

Login doesn't share your session. It lasts for this pi process, including `/new` and `/reload`, and isn't saved to disk. Run `/web hub status` again to see the credentials.

### Require manual pairing

Set `"hub": { "pairing": "manual" }` in `~/.pi/agent/extensions/pi-remote.json` on the hub and joining agents. With a shared pi home, edit just one file. To change the running hub's policy, use `/web hub stop` then `/web hub start`; `/web hub restart` preserves the current settings.

| Where | What to do |
|---|---|
| First pi terminal | Run `/web hub pair` and copy the new **agent pairing key**. |
| Second pi terminal | Run `/web` and paste the pairing key into the prompt. |
| Browser | Select the new session on the dashboard. Use the sidebar or **☰** to switch agents. |

Use a fresh key for each agent. If pi asks for a **management key**, cancel and run just `/web` to join.

To disconnect an agent and invalidate its key, run `/web hub pairs`, then `/web hub revoke <id>` with the 16-character **pairing ID**, not the dashboard ID. Both commands also work in a dedicated hub terminal. Remove revoked keys from `PI_REMOTE_HUB_PAIRS` before starting a new hub. Revocation doesn't prevent local registration if `join.sock` is enabled.

### Find and switch sessions

The dashboard groups agents by working directory. Expand a project, search by session name, folder or agent ID, or select **Recent** to sort by last activity. Click **☆** to pin an agent at the top in this browser.

- **Keyboard:** Press Ctrl+K (⌘+K on Mac) to search all connected sessions by name, folder or agent ID, regardless of sidebar filters. Use ↑/↓ and Enter to switch or Esc to cancel.
- **Desktop:** Use **☰** to collapse or reopen the sidebar. Select **pi-remote · Sessions** to return to the full dashboard.
- **Mobile:** Tap **☰** to open the session drawer. Tap a session to switch or tap outside to dismiss it.
- **Waiting** shows sessions blocked on a pi dialog. Respond in the terminal, not in the browser. The browser receives only the waiting status, never the dialog title, options or answer.
- **Attention** includes waiting sessions, errors and runs that finished or were aborted in another session while this tab was open. Selecting a session clears its new-result notification. A tool call or an automatic retry doesn't count as a finished run. The list refreshes every five seconds.

A pencil **✎** beside a session marks an unsent draft in this tab. Switching within a tab keeps drafts and reading positions in memory for up to 128 other agents, preferring to discard scroll positions before drafts. Each agent retains drafts for the last 64 sessions. Reloading the page clears them. Only the selected session streams its transcript.

### Disconnect or stop

- `/web stop` or quitting pi disconnects **only that agent**. In the browser, choose **⋯ → Disconnect**.
- `/web hub stop` shuts down the **entire background hub**. Running local agents, including the launching agent, watch for its return and retry at increasing intervals even if they miss the notification. Use `/web stop` on any agent that should stay disconnected.
- Management commands such as `/web hub restart` and `/web hub stop` still require the management key. If you haven't signed in, they prompt for it.

If you prefer a dedicated foreground hub, run `pi --web-hub-server` in a separate terminal. That pi session isn't shared. Use `/web status`, `/web pair` and `/web stop` there. Unlike a background hub, it stops when you quit that terminal's pi process.

## Browser controls

- **↑ Send / Steer:** Click the arrow or press Enter to send. During a run, this steers the agent. Shift+Enter adds a newline.
- **■ Stop:** While the agent is working and the composer is empty, the arrow becomes a stop button. With a draft, press Esc or choose **⋯ → Stop generation** to keep your text and stop the run.
- **Follow-up:** To wait until the current run finishes, use Ctrl+Enter (⌘+Enter on Mac) or **⋯ → Send follow-up**.
- **Context:** Below the message box, pi shows the percentage used and the token count against the context limit. Long sessions load the reading after the transcript, without waiting for a new message. During a run the bar updates as pi saves messages and tool results, not token by token. `?` means pi doesn't have an estimate yet.
- **Usage & cost:** Click the context reading or choose **⋯ → Usage & cost**. This totals recorded input, output and cache tokens on the current branch, including compacted history. Provider-reported charges and pi's estimates are separate. Zero estimates can mean missing pricing. These totals aren't the current context or an account bill.
- **Changes:** Choose **⋯ → Changes** to inspect the latest 100 successful `edit` and `write` operations on this branch, grouped by file. Expand a file for recorded diffs and copy complete patches when available. Counts are per edit, not net changes. Writes don't have a before/after diff. Neither report reads project files or runs Git; use **Refresh** for newer activity.
- **Theme:** Choose **⋯ → Theme** for Dark (default), Light, System or Match pi. Match pi uses the selected session's light/dark appearance and colors, falling back to System when unavailable. The choice is local to this browser and doesn't change the terminal.
- **History:** Scroll up to pause automatic following. The **↓** button highlights when new output arrives. Click it to jump to the latest message and resume following. Use **Load older messages** to read beyond the latest 100 entries. Your messages appear on the right. Hover over a message to see its source when available. Expand tool rows to inspect arguments and results. Images are omitted.
- **Markdown:** Completed replies and displayed extension messages support tables, nested and numbered lists, task lists, strikethrough and labeled code blocks. Raw HTML stays text, images aren't fetched and unusually large or complex messages can fall back to plain text.
- **Copy:** Use the copy button beside a completed reply for its original Markdown without thinking or tools. The button inside a code block copies just the code. Buttons appear on hover or keyboard focus and stay visible on touch screens.
- **Transcript filters:** Open **⋯** and choose **Hide thinking**, **Hide tools**, or both. Hide tools covers calls, previews and results. Selecting both gives you the text-only layout with thin dividers between messages and a **Working…** indicator during a run. This browser remembers each choice. These filters only change the display, not what pi runs, saves or sends to the browser.
- **Session:** Click the title to rename the session. Open **⋯** and choose **New session** or **Fork session** while idle. These actions affect the terminal and every connected tab. Fork restores the selected prompt for editing without sending it.
- **Model:** Click the model name while idle to change the model or thinking level for this session only.
- **Commands:** Type `/` for suggestions and press Tab to complete. `/name`, `/new` and `/fork` are available in the browser. Use the terminal for hub management and sharing changes.

Up to five browser clients can view each agent at once. A disconnected tab retries automatically. Open pi-remote directly, not in an iframe.

Standalone removes the token from the address bar and remembers it for reloads in the current tab. If browser storage is blocked or full, the page still works, but you may need to enter the token again after reloading. Get a fresh link with `/web status` after restarting a standalone server that uses a random token.

### Other pi extensions

Messages that extensions send with `pi.sendMessage({ display: true, … })` appear in the transcript with their type and formatted text. Idle commands can take about a second to appear. Hidden messages, private extension entries and arbitrary result metadata aren't forwarded. **Displayed text and tool arguments are still visible** to anyone with browser access. Terminal-only widgets, custom renderers and prompts stay in pi.

If you use [pi-subagents](https://github.com/nicobailon/pi-subagents) with its v1 fleet API, the current session shows a collapsible **active subagents** row above the composer. Expand it for each child's name, activity, model and token count when available. It disappears when there's no active work. This panel is read-only; it doesn't open child transcripts or expose RPC controls. No extra configuration or integration package is needed.

## Tailscale access

On **Linux and macOS**, keep pi-remote on loopback and use [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) on the host for private HTTPS access. Use **Serve**, not **Funnel**, which makes a service public. You don't need to open the application ports to your LAN.

1. Leave `hub.bind` unset or set it to `"127.0.0.1"`. Start the hub with `/web hub start`. Check `/web hub status` for `127.0.0.1` and the actual port (default `4173`).
2. On the machine running pi, check `tailscale serve status` for existing rules. If HTTPS port `8443` is free, run:

   ```sh
   tailscale serve --https=8443 http://127.0.0.1:4173
   ```

   Substitute your actual local port. On Linux you may need `sudo`; on macOS see [CLI setup](https://tailscale.com/docs/reference/tailscale-cli#macos). Follow any prompt to enable HTTPS.
3. Open the **HTTPS URL printed by Serve** on another device allowed by your tailnet policy. Sign in as **`pi`** with the **network key** from `/web hub status`, not the management key. For a dedicated hub, use `/web status` instead.

**Standalone:** Use `/web standalone` with the default loopback bind and check `/web status` first. Standalone may choose a higher port if the requested one is busy. Forward the actual port and enter the standalone token at the HTTPS page's prompt. Never put credentials in the Serve command.

### Persistent forwarding

The command above stops forwarding on Ctrl+C. For persistent access, choose a dedicated `hub.port` that no other service uses. If changing ports, stop and start the hub and check `/web hub status` before forwarding. For example, for a hub listening on `127.0.0.1:46173`:

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:46173
tailscale serve status
```

**This rule survives reboots and stays active when pi-remote stops.** Another program listening on that port would be exposed to the same tailnet clients. pi-remote never manages Serve rules. To remove just this forwarding rule:

```sh
tailscale serve --bg --https=8443 off
```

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
| `"never"` | Start standalone. |

Use `/web standalone` to bypass discovery regardless of this setting. Running plain `pi` never starts sharing automatically.

### Addresses and credentials

| Setting | Standalone | Hub |
|---|---|---|
| Address | `bind`: IPv4 or IPv6 literal | `hub.bind`: `127.0.0.1` or `::1` only |
| Port | `port`: tries up to 10 higher ports if busy | `hub.port`: uses exactly the configured port |
| Fixed login | `token`: standalone URL token | `hub.token`: browser password for all paired agents |

Omit `bind` for both loopback addresses. Avoid standalone wildcards (`0.0.0.0` and `::`), which can expose the session to your LAN over unencrypted HTTP. The hub never inherits top-level settings. `--web-bind` and `--web-port` override the corresponding settings at launch. A trusted project's `.pi/pi-remote.json` can change **only the standalone port**.

### Apply new settings

- **One agent:** `/web restart` repeats discovery. Use `/web standalone` to restart in standalone mode.
- **Background hub:** `/web hub restart` keeps the current settings. To apply changes, run `/web hub stop` then `/web hub start`. This replaces random credentials and clears interactive pairings. Get the new login with `/web hub status` and reselect sessions on the dashboard.
- **Reconnecting:** Local agents automatically rejoin a new hub at the same socket. They don't start a replacement themselves. For manual pairing, generate fresh keys and run `/web restart` in each agent. Explicit `PI_REMOTE_HUB_PAIR` keys are never replaced automatically.

### Fixed credentials

For fixed credentials, use a different long random secret for each purpose. Generate one at a time in a trusted shell:

```sh
node -p 'require("node:crypto").randomBytes(32).toString("base64url")'
```

Standalone tokens require at least 8 characters. Fixed hub passwords require 8–256 printable ASCII characters without spaces. Never put credentials in project files, chat messages or command arguments.

### Agent access and unattended startup

Agents need access to the same `~/.pi/remote/hub.sock` (`<agent-dir>/remote/hub.sock` with a custom agent directory). Each agent gets its own pairing key, not control over other sessions.

Keep the hub's installation and credentials private. An agent that can replace the worker code could read secrets on restart. Where possible, give agents read-only access to just the `remote/` socket directory.

For unattended operation, supply these variables privately to the indicated processes, not in a shared shell profile:

| Variable | Purpose |
|---|---|
| `PI_REMOTE_HUB_TOKEN` | Browser password for the hub. Overrides `hub.token`. |
| `PI_REMOTE_HUB_ADMIN` | Separate management key for the background hub. Required for background startup without a terminal. |
| `PI_REMOTE_HUB_PAIRS` | Comma-separated keys to preauthorize on the hub. Reuse them across restarts for automatic reconnection. |
| `PI_REMOTE_HUB_PAIR` | One agent's own pairing key. If its hub is missing, the agent won't start a different server. |

Use the generator above for each management and pairing key. Never share the management key with agents that only need to join.

## Troubleshooting

- **Background hub won't start:** Check `node -v`. The launcher checks `PI_REMOTE_NODE`, then looks for `node` on pi's `PATH`, then tries pi's own executable. To select a specific Node installation, run `PI_REMOTE_NODE="$(command -v node)" pi`. If installing under `node_modules`, use a tarball built with `npm pack`, not a copy of the Git source. Node can't run the TypeScript worker directly there.
- **Port already in use:** Stop the other listener or launch with `pi --web --web-port 4174`.
- **Pairing limit:** A hub holds 64 keys. At capacity it reuses slots from disconnected local agents first. Active, newly issued and manual keys are protected. Use `/web hub pairs` and `/web hub revoke <id>` to free unused manual slots.
- **Pairing fails:** Check the pairing policy and socket directory. Local mode needs `join.sock` as well as `hub.sock`. In manual mode, use a fresh agent key. Never remove either socket unless you've verified that no hub is running.
- **Lost the management key:** Use `/web hub status` in the launching terminal or another pi process where you ran `/web hub login`. Otherwise, verify the correct worker process before sending it `SIGTERM` (`extensions/hub-worker.ts` for Git installs, `dist/hub-worker.js` for packed installs). Start a new hub and pair the agents again.

## Update or uninstall

If you used `bind: "tailscale"` or are updating an older hub, [check the upgrade guide](docs/UPGRADING.md) **before updating**.

To update to the latest stable release:

```sh
pi update npm:@georgiou/pi-remote
```

Use `pi list` to check which source you installed. For Git installs, use `git:github.com/georgiou/pi-remote` instead of `npm:@georgiou/pi-remote` for both updates and removal.

### Restart after updating

| Mode | In the pi terminal |
|---|---|
| Standalone | `/web stop`, `/reload`, `/web standalone` |
| Background hub | Run `/reload` in each agent and the managing terminal, then `/web hub restart` in the managing terminal. |
| Dedicated hub | `/web stop`, then relaunch `pi --web-hub-server` and reconnect the agents. |

A background restart keeps the login, management key and pairings in memory. Refresh the browser for UI updates. If a session URL changes, select it again on the dashboard.

### Uninstall

Stop any background hub with `/web hub stop`, then run `pi remove npm:@georgiou/pi-remote` in a shell. Restart pi or run `/reload`.

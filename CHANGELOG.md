# Changelog

## [Unreleased]

## [0.9.0] - 2026-12-27

- Completed replies and displayed extension messages now render Markdown tables, nested lists, tasks, strikethrough and labeled code fences using pi's lexer. HTML stays inert and copy still uses the original Markdown.
- See when pi is waiting for terminal input and distinguish aborted, failed and finished runs. Dialog contents stay in the terminal.
- Open **⋯ → Changes** for recent successful edits and writes on the current branch, with expandable diffs and copyable patches when available.
- Open **⋯ → Usage & cost** or click the context reading to see branch token totals, cache usage, reported charges and estimates.
- Choose Dark, Light, System or Match pi under **⋯ → Theme**.
- **Upgrading a background hub:** Run `/reload` in each agent and the managing terminal, then `/web hub restart` in the managing terminal. The one-time agent upgrade keeps pairings but changes session URLs. Refresh the dashboard and reselect the sessions. [Upgrade guide](https://github.com/georgiou/pi-remote/blob/v0.9.0/docs/UPGRADING.md#upgrading-a-running-hub).

## [0.8.2] - 2026-12-26

- **Documentation only.** The README now recommends `pi install npm:@georgiou/pi-remote` for stable releases and Git for development. The upgrade guide shows how to pin either source. Existing installations need no changes.

## [0.8.1] - 2026-12-26

- Agents now retry after about a second even if they miss the notification that the hub socket was replaced. Previously they could wait five minutes and lose their dashboard URL during a planned restart.
- **Upgrading from direct Tailscale binding:** Stop the old listener **before updating** and [migrate to Tailscale Serve](https://github.com/georgiou/pi-remote/blob/main/docs/UPGRADING.md#migrate-from-direct-tailscale-binding) instead of restarting in place. The `tailscale` bind was removed in v0.8.0.
- **Upgrading a running hub:** Run `/reload` in each agent before `/web hub restart`. This one-time link upgrade keeps pairings but changes session URLs. Select the sessions again on the dashboard.

## [0.8.0] - 2026-12-26

- **Breaking:** Hubs now listen only on loopback. The `tailscale` bind was removed in both modes. If you used it, stop the old listener before updating, remove the retired setting and use [Tailscale Serve](https://github.com/georgiou/pi-remote/blob/main/docs/UPGRADING.md#migrate-from-direct-tailscale-binding) for private remote access.
- `/web hub status` no longer prompts for a key. Connected agents see the addresses and agent count. Use `/web hub login` in another trusted terminal to manage the background hub without sharing that session.
- Standalone login now works when browser storage is blocked. Both modes apply the same protections against caching and framing. Heartbeat timers run only while viewers are connected.
- Use `pi install`, `pi update` and `pi remove` instead of the retired Make installation targets. Git installs remain build-free. The `@georgiou/pi-remote` npm package includes a compiled background worker.

## [0.7.0] - 2026-12-25

- **New hubs default to local pairing.** Processes with access to the private registration socket can join. Set `hub.pairing` to `manual` before starting a hub shared with untrusted processes. A planned restart of a v0.6.0 hub retains manual pairing.
- Browse sessions by project, search and pin them, or switch with Ctrl/⌘+K. Drafts and reading positions stay in the tab. Local agents reconnect automatically. Manual pairings can be listed and revoked individually.
- See displayed extension messages, read-only pi-subagents activity and context usage during runs. Hide thinking and tools independently, jump to new output and copy replies or code blocks.

## [0.6.0] - 2026-12-22

- `/web hub restart` replaces the background worker while keeping credentials and pairings in memory. Workers from v0.5.0 need one stop/start and fresh pairings.
- Added context usage, compact tool rows, user bubbles and a single Send/Steer/Stop button.

## [0.5.0] - 2026-12-21

- Start a background hub from `/web` and join it automatically. The dashboard survives the launching terminal closing.
- Choose how to share on startup with `hub.autoStart`. The default is to ask when no hub is running.

## [0.4.0] - 2026-12-20

- Added an optional authenticated dashboard for multiple pi sessions, with private Unix socket connections and separate agent pairing keys.

## [0.3.0] - 2026-12-19

- Added browser commands, new sessions, forks, model and thinking controls, paged history and live tool previews. Kept connections and drafts across pi session changes.

## [0.2.0] - 2026-08-21

- Added `/web status` to show the login URL on demand instead of keeping it visible in the terminal.

## [0.1.0] - 2026-08-20

- View and control a live pi session from an authenticated browser, including sending, steering, queuing follow-ups and aborting.

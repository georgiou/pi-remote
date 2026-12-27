# Upgrading pi-remote

For a routine update, follow [Update or uninstall](../README.md#update-or-uninstall). Check the exceptions below before restarting a running service. A pi `/reload` alone does **not** update the detached worker or replace an existing HTTP listener.

## Migrate from direct Tailscale binding

v0.8.0 removes the `tailscale` bind for both standalone servers and hubs. Keep pi-remote on loopback and use [Tailscale Serve](../README.md#tailscale-access) for remote HTTPS access.

1. **Stop the old listener before quitting the managing terminal.** Use `/web hub stop` for a background hub or `/web stop` for standalone and dedicated listeners. `/web hub restart` would pass the retired bind to the replacement.
2. Remove any `"tailscale"` value from `bind` and `hub.bind` in `~/.pi/agent/extensions/pi-remote.json`. Don't replace it with a wildcard. Remove `--web-bind tailscale` from launch commands.
3. Update the package. Run `/reload` or relaunch pi if changing flags. Start the hub with `/web hub start` or `pi --web-hub-server`, or use `/web standalone` for one session.
4. Confirm the loopback address and port with `/web hub status` (standalone or dedicated: `/web status`), then configure Serve. A standalone server may have chosen a higher port. For a hub, follow steps 2–3 under [Cold starts](#cold-starts) to reconnect agents.

## Upgrading a running hub

**Upgrading from v0.7.0–v0.8.2 to the version with Changes and Usage & cost:** Run `/reload` in each agent and the managing terminal before `/web hub restart`. This replaces the agent-side listeners so the new dashboard can request reports and see prompt status. Each agent reconnects with its existing pairing key and a new session URL. Refresh the dashboard and select the sessions again. Subsequent compatible reloads keep the new URLs.

As of v0.8.0, `/web hub status` no longer prompts for management access. Use `/web hub login` in another trusted terminal to enter your saved management key. Until you also update the running hub (`/web hub restart` in a managing terminal), a connected non-manager may see only the socket and connection state instead of addresses and an agent count.

**New hubs default to local pairing as of v0.7.0.** Any process with access to `remote/join.sock` can register an agent. If that's not appropriate, [configure manual pairing](../README.md#require-manual-pairing) before a cold start. Browser and management authentication are separate and still required.

- **v0.6.0:** `/reload` and `/web hub restart` preserve the running hub's manual policy, credentials and pairings. To enable local pairing instead, follow the cold-start procedure below and run `/web restart` in the other updated agents.
- **v0.5.0:** The worker doesn't support `/web hub restart`. It can report an authentication error on restart even when `/web hub status` succeeds. Stop and start it once, then use normal restarts for future updates.
- **Older agents:** Run `/reload` in each terminal. If an existing listener still uses old code (for example, displayed extension messages are missing), run `/web stop`, `/reload`, then `/web` to reconnect. Have a fresh manual pairing key ready if needed. Refresh the browser after the hub updates.

## Cold starts

A stop/start, crash or reboot loses random browser and management keys, interactive pairings and session URLs. A planned background restart keeps these credentials **in memory only** and doesn't apply new settings.

1. For a background hub, run `/web hub stop` in the managing terminal, update and `/reload` if needed, then `/web hub start`. For a dedicated hub, stop it with `/web stop` and relaunch `pi --web-hub-server`.
2. Check `/web hub status` (dedicated: `/web status`) for the current login. Save the new background management key privately.
3. Local agents retry automatically. For manual agents, [issue new keys](../README.md#require-manual-pairing) and use `/web restart` to reconnect. If you supply explicit keys, update `PI_REMOTE_HUB_PAIR` and `PI_REMOTE_HUB_PAIRS` together. Select the sessions again on the dashboard.

## Switch from a manual copy

The old `make install` target copied files without registering a package. `pi remove` can't remove a manual copy. If you installed with `pi install` and see the package in `pi list`, use [Update or uninstall](../README.md#update-or-uninstall) instead.

For a manual copy, stop the old listener and any background hub. Move `~/.pi/agent/extensions/pi-remote/` outside the `extensions` directory so pi won't load both copies. Keep `~/.pi/agent/extensions/pi-remote.json` in place. Then follow [Install](../README.md#install).

## Pin a release

To stay on a specific release, choose one source and include the version when installing. For example:

- npm: `pi install npm:@georgiou/pi-remote@0.8.2`
- Git: `pi install git:github.com/georgiou/pi-remote@v0.8.2`

A pinned installation won't advance to newer releases when you update packages.

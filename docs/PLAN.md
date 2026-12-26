# pi-remote roadmap

See the [user guide](../README.md) for current features, [upgrade guide](UPGRADING.md) for migrations, [design](DESIGN.md) for the protocol and [contributor guide](../AGENTS.md) for verification. Release history lives in Git tags.

## Unreleased

- Hubs now listen only on loopback. Use [Tailscale Serve](../README.md#tailscale-access) on Linux or macOS. Existing `tailscale` binds require [migration](UPGRADING.md#migrate-from-direct-tailscale-binding).
- `/web hub status` no longer prompts. Connected agents see addresses and an agent count. Use `/web hub login` to authenticate another managing terminal for the lifetime of that pi process.
- Standalone login works without browser storage. Both modes prevent framing and caching, and idle agents no longer run a heartbeat timer.
- Use pi's package commands instead of `make install` and `make uninstall`. See [switching from a manual copy](UPGRADING.md#switch-from-a-manual-copy).
- `npm pack` now compiles the [detached worker](DESIGN.md#worker-packaging) for `node_modules`. Git installations remain build-free.

## Open work

These are candidates, not release commitments.

- **Access control:** Evaluate read-only browser credentials and on-demand token rotation. Define how existing streams and in-flight requests lose access before adding controls.
- **Extension compatibility:** Investigate documented visualization formats. Render supported data with safe browser primitives, without executing extension markup or requiring a pi-remote API.
- **Images:** Investigate explicit opt-in upload and display with size limits and a privacy review. Keep image stripping as the default.
- **Verification:** Exercise worker replacement after a real Homebrew Node upgrade and check the mobile UI on a real device.
- **Distribution:** Prepare gallery screenshots and decide when to publish to npm.

## Out of scope

- A terminal emulator, saved-session browser or remote execution service. Each agent exposes only its own live session.
- Per-user accounts, a general reverse proxy, or managing network forwarding from pi-remote.
- A separate hub installation, database, install-time build, frontend framework or runtime npm dependencies.
- An extension SDK, browser access to pi's event bus or arbitrary extension-supplied JavaScript, HTML or SVG.

# Working on pi-remote

Read [docs/DESIGN.md](docs/DESIGN.md) and [docs/PLAN.md](docs/PLAN.md) before making changes. Prefer small, focused edits. The [README](README.md) is for users; put version-specific migration instructions in [docs/UPGRADING.md](docs/UPGRADING.md).

## Constraints

- **Zero runtime dependencies.** Use Node builtins and APIs supplied by pi. No separate service, bundler or install-time build. The detached worker and its runtime imports must use erasable TypeScript, explicit `.ts` extensions and `node:*` builtins only. Node runs the source in Git installs and precompiled JavaScript in npm installs, without pi or jiti.
- **Never call a model in tests.** Use synthetic sessions, fake bridges and known registered commands. An unknown slash command can become a prompt. Don't send arbitrary text to real pi or launch real subagent jobs.
- **Isolate tests.** Never write to the user's pi configuration, installed extensions or sessions. Use a fresh working directory and a test-only `--agent-dir`. Keep credentials in that directory, not the project config. Only a trusted project's standalone port may override global settings.
- **Preserve the security boundary.** Default to loopback. Authenticate every data request and every hub route, including localhost. Compare secrets in constant time. Keep browser, management and agent credentials separate. Never persist generated secrets, forward arbitrary destinations or expose management through the browser. Strip images and private extension data from the wire.
- **Keep the protocol in sync.** Every event emitted by the extension or `RemoteServer` must be handled in `web/index.html` (`onMsg`). Update both ends, the tests and [DESIGN §5](docs/DESIGN.md#5-wire-protocol) together.
- **Keep the UI self-contained.** No CDN, framework or external assets. Construct the DOM with safe text nodes, never `innerHTML` on untrusted content. Use native pi APIs and documented extension interfaces, not an extension-specific publishing protocol.

## Code map

| Path | Responsibility |
|---|---|
| `extensions/pi-remote.ts` | `/web`, launch flags, lifecycle, session handoff and event bridge |
| `extensions/config.ts` | Defaults, file parsing, validation, precedence and setting sources |
| `extensions/server.ts` | HTTP, shared response headers, SSE, snapshots and session actions |
| `extensions/hub.ts` | Dashboard, private Unix links, pairing and routing |
| `extensions/background.ts`, `extensions/hub-worker.ts` | Launcher, management, detached worker and restart handoff |
| `extensions/transcript.ts`, `extensions/subagents.ts` | Display projection and optional read-only fleet monitor |
| `extensions/presentation.ts`, `extensions/reports.ts` | Pi-only lexer and theme helpers; current-branch usage and changes |
| `web/index.html` | Single-page browser UI, including the hub dashboard |
| `scripts/build-worker.mjs` | npm `prepack` hook; compile only the worker and its imports |

## Lifecycle rules

- Never start resources in the extension factory. It can run without a session. Attach bridge subscriptions only while serving; `pi.on()` returns a disposer. Detach on stop or replacement.
- `/new`, `/resume`, `/fork` and `/reload` shut down the old instance and run the factory again. `/reload` also clears the module cache. Hand off only the detached listener and optional management capability, never the old `pi` or `ctx`. `/tree` uses `session_tree` instead.
- Guard all `ctx.ui.*` calls with `try/catch` or a helper such as `note()`. Noninteractive modes may lack a usable UI.
- For API questions, check the version in `package.json`. After `npm ci`, the matching pi docs, examples and extension types are under `node_modules/@earendil-works/pi-coding-agent/{docs,examples/extensions,dist/core/extensions}`.

## Verification

Use Node.js 22.19+, npm and tmux. Run `npm ci` from the repository root, then `npx playwright install chromium` once. `make verify` runs all five checks below without model calls. [GitHub Actions](.github/workflows/verify.yml) runs the same target on Linux and macOS. Run `make help` for individual checks; use pi's package commands, not Make, to manage installations.

- **Extensions or tests:** Run `make typecheck` for strict TypeScript, unused locals and parameters, and `make test` for regressions. `npx jiti test/smoke.ts` is mandatory and included in `make test` alongside `test/hub.ts` (real sockets and workers) and `test/repro-midstream-connect.ts` (real browser script in a DOM stub).
- **Packaging:** After `npm ci`, run `npm pack` with scripts enabled. `prepack` rebuilds the ignored `dist/` with the pinned TypeScript compiler. Don't commit generated files or add install hooks. See [worker packaging](docs/DESIGN.md#worker-packaging).
- **Releases:** Record user-facing changes under `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md). See [Releasing](docs/RELEASING.md) for tag checks and candidate builds. Actions may stage but never approve or directly publish npm versions. Verify the public tarball before creating a GitHub Release. `PIR_TARBALL=/path/to/file.tgz make verify` tests an existing artifact instead of repacking it.
- **Lifecycle or protocol:** Run `make check` for extracted browser JavaScript syntax and `make e2e` for the real pi TUI. `test/e2e.ts` packs the extension, installs the tarball offline under a disposable agent's `npm/node_modules/` with install scripts disabled, then tests standalone and background hub restart in a private tmux server. It defaults to a free port and the repository's pi CLI. Override with `make e2e PORT=<free-port> PI=/absolute/path/to/pi`.
- **UI:** Run `make test-browser` for Playwright and Chromium (`test/sidebar.cjs` and `test/presentation.cjs`). For layout changes, inspect desktop and mobile screenshots and check browser errors. Set `PIR_SCREENSHOTS` to a scratch directory to save screenshots. Stop and restart the serving listener after editing the cached HTML.
- **Behavior changes:** Update the README, design and roadmap as applicable. Check `git diff --check` and keep unrelated files out of the change.

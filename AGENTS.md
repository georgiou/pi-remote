# AGENTS.md

Guidance for AI agents (and humans) working in this repository.

## What this is

`pi-remote` is a pi extension package: a live web view + full control (send / steer / follow-up / abort) for the *current* pi session. An in-process Node HTTP+SSE server or a paired hub mirrors the session to a browser. `/web` asks by default when there is no hub. Read `docs/DESIGN.md` for architecture and `docs/PLAN.md` for status/roadmap before making changes.

- pi version in dev: **1.10.0** (global install at `~/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent`; docs under its `docs/`, examples under `examples/extensions/`)
- Node: v22.19+. The extension runs via **jiti** (no build step). The detached worker runs via native Node type stripping, so its transitive imports must use erasable TypeScript and `node:*` only at runtime.

## Hard constraints (do not violate without explicit user approval)

1. **Zero runtime dependencies.** `node:*` builtins only. `jiti` is a devDependency for tests. Do not add npm runtime deps (no `ws`, no `express`) — SSE + `node:http` are deliberate.
2. **Never run pi model calls in tests.** The local LLM engine (llama-server, Qwen3.8-27B) has **only 2 slots**; concurrent/continuous pi prompts queue and look like deadlocks (~14s for trivial prompts under contention). Test without the model:
   - `npx jiti test/smoke.ts` — node-level, fake bridge, real HTTP. **Run this on any change to `extensions/` or `test/`.**
   - `pi -p "/<cmd>" --no-session -e ./extensions/pi-remote.ts` — extension commands are dispatched by `session.prompt()` **before** the LLM, so this exercises real pi with zero model traffic.
   - tmux TUI E2E — wrapped as **`make e2e`** (installs the copy, runs the loop, cleans up). **Tests never write the global config** — `~/.pi/agent/extensions/pi-remote.json` is the user's real settings (an older `make e2e` clobbered + deleted it). Use a per-run scratch dir with a test-only `--agent-dir` for bind/token and a project config for port. Manual pattern (useful for variations like `--session <uuid>` or extra curls):
     ```bash
     D=$(mktemp -d); mkdir -p "$D/.pi" "$D/agent/extensions"
     echo '{"port":45999}' > "$D/.pi/pi-remote.json"
     echo '{"bind":"127.0.0.1","token":"testfixedtoken123","hub":{"autoStart":"never"}}' > "$D/agent/extensions/pi-remote.json"
     tmux new-session -d -s piw -x 200 -y 50 -c "$D" "pi --agent-dir '$D/agent' --offline --approve -e $PWD/extensions/pi-remote.ts"
     sleep 8; tmux send-keys -t piw "/web" Enter; sleep 2
     # poll: ss -tln | grep :45999, curl /api/state with the config token
     tmux send-keys -t piw "/web stop" Enter
     tmux kill-session -t piw; rm -rf "$D"
     ```
   - Why a scratch dir works: project config `<cwd>/.pi/pi-remote.json` is only read when the project is trusted (`ctx.isProjectTrusted()` in `configPaths`; the merge lives in `loadConfig`). A dir whose only project file is `.pi/pi-remote.json` has no trust-requiring resources, so trust resolves true; `--approve` forces it for that run and saves no decision (pi `docs/security.md`).
   - **Visual checks** (UI changes): Playwright + Chromium are available in this sandbox (`require('/home/georgiou/.sandbox/.pi/agent/npm/node_modules/playwright')`, browsers in `~/.cache/ms-playwright/`). With the tmux+config setup above, a small node script can screenshot the page at desktop/mobile viewports, probe the DOM, and capture console errors; then `read` the PNGs and inspect them. The HTML is cached at server start — `/web stop` + `/web` (or a full tmux restart) is needed after editing `web/index.html`. This is the only way to catch pure-CSS/DOM bugs (e.g. the 2026-08-20 overlay `hidden`-override bug, which every protocol-level test missed). Tip: resume a session with `--session <uuid>` to get a non-empty transcript without any model call.
3. **Security defaults are load-bearing.** Loopback-only bind by default; token required on every data route; constant-time compare; images stripped from the wire. Do not weaken any of these.
4. **Wire protocol is a two-sided contract.** Every event emitted by the extension or `RemoteServer` must have a handler in `web/index.html` (`onMsg`), and both sides share the shapes in `docs/DESIGN.md` §5. Update both files and the doc together.

## Repository layout

```
extensions/pi-remote.ts   extension entry: /web command, --web flags, lifecycle, event bridge
extensions/server.ts      RemoteServer class: HTTP+SSE, auth, snapshot, Tailscale detect
extensions/hub.ts         dashboard and authenticated Unix links
extensions/background.ts  detached hub launcher and management client
extensions/hub-worker.ts  independent Node entry point (erasable TS, no jiti)
test/hub.ts               hub and agent lifecycle/security tests
web/index.html            single-page UI (vanilla JS, no CDN, no build step)
test/smoke.ts             smoke tests (jiti) — run with: npx jiti test/smoke.ts
test/repro-midstream-connect.ts  mid-stream-connect regression (real web UI in DOM stub)
docs/DESIGN.md            architecture, wire protocol, API spec
docs/PLAN.md              status + roadmap
```

## pi extension lifecycle gotchas (learned the hard way — see DESIGN.md §6)

- `pi.on()` returns an unsubscribe function. `attach()` registers typed bridge subscriptions while serving; `detach()` removes them on stop or replacement.
- On `/new`, `/resume`, `/fork`, `/reload`: the old instance gets `session_shutdown`, the factory **re-runs**, and the new instance gets `session_start`. `/reload` clears the module cache. Pass only the detached listener and optional hub management capability through the bounded handoff in `extensions/pi-remote.ts`, never the old `pi`/`ctx`. `/tree` uses `session_tree` instead.
- Never start background resources in the factory (it can run in invocations that never start a session).
- `ctx.*` from a previous instance is stale after replacement and may throw — only touch the current instance's `pi`/`ctx`.
- All `ctx.ui.*` calls must be try/caught: in print/json modes `ctx.ui` may be absent (the `note()` helper exists for this).

## Conventions

- Keep `web/index.html` a single self-contained file (no external assets, no framework). The markdown renderer is intentionally minimal and DOM-safe (no `innerHTML` on content) — keep it that way.
- Prefer small, targeted edits; the files are small by design.
- When in doubt about pi APIs, read the installed pi docs/types first:
  `~/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/docs/{extensions,sdk,session-format}.md` and `dist/core/extensions/types.d.ts`.

## Definition of done for a change

1. `npx jiti test/smoke.ts` passes.
2. If the extension lifecycle or wire protocol changed: tmux TUI E2E above (start → verify → stop), and `node --check` on the extracted web JS (`python3 -c` extract + `node --check`, or eyeball it).
3. Docs updated if behavior/protocol changed (README, DESIGN.md §5–6, PLAN.md status).

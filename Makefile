# pi-remote — install, test, verify. Working rules: AGENTS.md.
#
# "install" is a COPY into pi's global extensions dir — auto-discovered via
# the package.json "pi" field, so nothing in settings.json links to this repo.
# (Contrast: `pi install /path` records a live path reference, relative to
# ~/.pi/agent/ — moving the repo breaks it.)

DEST   ?= $(HOME)/.pi/agent/extensions/pi-remote
PORT   ?= 45999
TOKEN  ?= testfixedtoken123
TMUX_S ?= piremote

.DEFAULT_GOAL := help

.PHONY: help test check install uninstall e2e

help: ## Show available targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*## ' $(MAKEFILE_LIST) | sed -E 's/^([a-zA-Z0-9_-]+):.*## /\1 — /'

test: ## Smoke tests (fake bridge, real HTTP; no pi session, no LLM)
	npx jiti test/smoke.ts

check: ## Syntax-check the web JS (extract <script> from index.html + node --check)
	@python3 -c "import re; html=open('web/index.html').read(); open('/tmp/pi-remote-web.js','w').write('\n'.join(re.findall(r'<script>(.*?)</script>', html, re.S)))"
	node --check /tmp/pi-remote-web.js
	@echo "web JS syntax OK"

install: ## Copy the package into $(DEST) (auto-discovered; no settings link)
	rm -rf "$(DEST)"
	mkdir -p "$(DEST)"
	cp package.json README.md "$(DEST)/"
	cp -r extensions web docs "$(DEST)/"
	@echo "installed to $(DEST)"

uninstall: ## Remove the installed copy
	rm -rf "$(DEST)"
	@echo "uninstalled $(DEST)"

# e2e config lives in a per-run scratch dir as a test-only PROJECT config
# (<dir>/.pi/pi-remote.json), with pi started in that dir via `--approve`
# (trusts project files for this run only; saves no decision). Never write
# $(HOME)/.pi/agent/extensions/pi-remote.json here — that file is the user's
# real config and an older e2e clobbered + deleted it.
e2e: install ## TUI E2E, zero LLM: installed pkg → tmux pi → /web → 401/200 → /web status + /web stop from the web (command dispatch)
	@set -e; \
	D=$$(mktemp -d "$${TMPDIR:-/tmp}/pi-remote-e2e-XXXXXX"); \
	mkdir -p "$$D/.pi"; \
	echo '{"port":$(PORT),"bind":"127.0.0.1","token":"$(TOKEN)"}' > "$$D/.pi/pi-remote.json"; \
	echo "e2e scratch dir: $$D (test-only project config; removed on exit)"; \
	cleanup() { tmux kill-session -t $(TMUX_S) 2>/dev/null || true; rm -rf "$$D"; }; \
	trap cleanup EXIT; \
	tmux kill-session -t $(TMUX_S) 2>/dev/null || true; \
	tmux new-session -d -s $(TMUX_S) -x 200 -y 50 -c "$$D" "pi --approve"; \
	sleep 10; \
	tmux send-keys -t $(TMUX_S) "/web" Enter; \
	sleep 3; \
	if ! ss -tln | grep -q ":$(PORT)"; then echo "FAIL: nothing listening on :$(PORT)"; exit 1; fi; \
	code=$$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$(PORT)/api/state); \
	if [ "$$code" != "401" ]; then echo "FAIL: expected 401 without token, got $$code"; exit 1; fi; \
	code=$$(curl -s -o /dev/null -w '%{http_code}' -H "x-pi-remote-token: $(TOKEN)" http://127.0.0.1:$(PORT)/api/state); \
	if [ "$$code" != "200" ]; then echo "FAIL: expected 200 with token, got $$code"; exit 1; fi; \
	echo "auth OK (401 without token / 200 with)"; \
	curl -sN -H "x-pi-remote-token: $(TOKEN)" http://127.0.0.1:$(PORT)/api/stream > "$$D/sse.log" 2>/dev/null & \
	SSEPID=$$!; \
	sleep 1; \
	code=$$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "x-pi-remote-token: $(TOKEN)" -H 'content-type: application/json' -d '{"text":"/web status"}' http://127.0.0.1:$(PORT)/api/message); \
	if [ "$$code" != "202" ]; then echo "FAIL: /web status from web: expected 202, got $$code"; exit 1; fi; \
	sleep 1; \
	kill $$SSEPID 2>/dev/null || true; \
	if ! grep -q '"type":"command"' "$$D/sse.log"; then echo "FAIL: no command echo on SSE"; exit 1; fi; \
	if ! tmux capture-pane -t $(TMUX_S) -p | grep -q "pi-remote: running"; then echo "FAIL: /web status output missing in TUI"; exit 1; fi; \
	echo "web command dispatch OK (/web status ran in TUI + echoed on SSE)"; \
	code=$$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "x-pi-remote-token: $(TOKEN)" -H 'content-type: application/json' -d '{"text":"/web stop"}' http://127.0.0.1:$(PORT)/api/message); \
	if [ "$$code" != "202" ]; then echo "FAIL: /web stop from web: expected 202, got $$code"; exit 1; fi; \
	sleep 2; \
	if ss -tln | grep -q ":$(PORT)"; then echo "FAIL: port still open after /web stop from web"; exit 1; fi; \
	echo "e2e OK"
	sleep 2; \
	if ss -tln | grep -q ":$(PORT)"; then echo "FAIL: port still open after /web stop"; exit 1; fi; \
	echo "e2e OK"

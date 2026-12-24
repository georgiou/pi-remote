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

test: ## Server, hub and web tests (fake bridge, real sockets; no LLM)
	npx jiti test/smoke.ts
	npx jiti test/hub.ts
	npx jiti test/repro-midstream-connect.ts

check: ## Syntax-check the web JS (extract <script> from index.html + node --check)
	@python3 -c "import re; print('\n'.join(re.findall(r'<script>(.*?)</script>', open('web/index.html').read(), re.S)))" | node --check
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

# Isolate both the install and the global test config from the user's agent dir.
e2e: ## TUI E2E, zero LLM: installed pkg → --web → auth → /new → /reload → web commands
	@set -e; \
	D=$$(mktemp -d "$${TMPDIR:-/tmp}/pi-remote-e2e-XXXXXX"); \
	S="$(TMUX_S)-$$$$"; \
	cleanup() { tmux kill-session -t "$$S" 2>/dev/null || true; rm -rf "$$D"; }; \
	trap cleanup EXIT; \
	if ss -H -tln 'sport = :$(PORT)' | grep -q .; then echo "FAIL: port $(PORT) already in use"; exit 1; fi; \
	$(MAKE) --no-print-directory install DEST="$$D/agent/extensions/pi-remote"; \
	mkdir -p "$$D/.pi"; \
	echo '{"port":$(PORT),"bind":"::1","token":"ignored-project-token"}' > "$$D/.pi/pi-remote.json"; \
	echo '{"bind":"127.0.0.1","token":"$(TOKEN)","hub":{"autoStart":"never"}}' > "$$D/agent/extensions/pi-remote.json"; \
	echo 'export default pi => pi.registerCommand("pir-test", { handler() { pi.sendMessage({customType:"hidden",content:"private-data",display:false}); pi.sendMessage({customType:"test-report",content:"checks-passed",details:{key:"private-data"},display:true}); } });' > "$$D/agent/extensions/pir-test.ts"; \
	tmux new-session -d -s "$$S" -x 200 -y 50 -c "$$D" "env -u PI_REMOTE_HUB_PAIR pi --agent-dir '$$D/agent' --offline --approve --web"; \
	sleep 4; \
	if ! ss -H -tln 'sport = :$(PORT)' | grep -q .; then echo "FAIL: nothing listening on :$(PORT)"; exit 1; fi; \
	code=$$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$(PORT)/api/state); \
	if [ "$$code" != "401" ]; then echo "FAIL: expected 401 without token, got $$code"; exit 1; fi; \
	code=$$(curl -s -o /dev/null -w '%{http_code}' -H "x-pi-remote-token: $(TOKEN)" http://127.0.0.1:$(PORT)/api/state); \
	if [ "$$code" != "200" ]; then echo "FAIL: expected 200 with token, got $$code"; exit 1; fi; \
	echo "auth OK (401 without token / 200 with)"; \
	curl -sN -H "x-pi-remote-token: $(TOKEN)" http://127.0.0.1:$(PORT)/api/stream > "$$D/sse.log" 2>/dev/null & \
	SSEPID=$$!; \
	sleep 1; \
	for action in new reload; do \
		tmux send-keys -t "$$S" "/$$action" Enter; \
		sleep 2; \
		grep -q '"type":"session_changed","reason":"'"$$action"'"' "$$D/sse.log" || { echo "FAIL: /$$action lost SSE"; exit 1; }; \
	done; \
	curl -fsS -H "x-pi-remote-token: $(TOKEN)" http://127.0.0.1:$(PORT)/api/state | grep -q '"name":"web"' || { echo 'FAIL: no /web after reload'; exit 1; }; \
	echo 'session handoff OK (/new + /reload on same stream)'; \
	view=$$(curl -fsS -H 'x-pi-remote-token: $(TOKEN)' http://127.0.0.1:$(PORT)/api/state | node -pe 'const s=JSON.parse(require("node:fs").readFileSync(0)); if (!s.commands.some(c=>c.name==="name" && c.source==="builtin")) throw Error("no web /name"); s.viewId'); \
	curl -fsS -H 'x-pi-remote-token: $(TOKEN)' -H "x-pi-remote-view: $$view" -H 'content-type: application/json' -d '{"text":"/name Browser test"}' http://127.0.0.1:$(PORT)/api/message | grep -q '"sessionName":"Browser test"' || { echo 'FAIL: web rename'; exit 1; }; \
	curl --max-time 10 -fsS -H 'x-pi-remote-token: $(TOKEN)' -H "x-pi-remote-view: $$view" -H 'content-type: application/json' -d '{"action":"new","confirmed":true}' http://127.0.0.1:$(PORT)/api/session | grep -q '"ok":true' || { echo 'FAIL: web new session'; exit 1; }; \
	grep -q '"type":"session_name","name":"Browser test"' "$$D/sse.log" && test "$$(grep -c '"type":"session_changed","reason":"new"' "$$D/sse.log")" -eq 2 || { echo 'FAIL: web session actions lost SSE'; exit 1; }; \
	echo 'web rename + new session OK'; \
	curl -fsS -H 'x-pi-remote-token: $(TOKEN)' http://127.0.0.1:$(PORT)/api/state | node -e 'if (!JSON.parse(require("node:fs").readFileSync(0)).commands.some(c=>c.name==="pir-test" && c.source==="extension")) process.exit(1)'; \
	curl -fsS -H 'x-pi-remote-token: $(TOKEN)' -H 'content-type: application/json' -d '{"text":"/pir-test"}' http://127.0.0.1:$(PORT)/api/message | grep -q '"command":true'; \
	sleep 2; \
	test "$$(grep -c '"type":"custom".*"customType":"test-report".*checks-passed' "$$D/sse.log")" -eq 1 && ! grep -q 'private-data' "$$D/sse.log" || { echo 'FAIL: custom message delivery or privacy'; exit 1; }; \
	echo "native extension messages OK (display only, no private details)"; \
	code=$$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "x-pi-remote-token: $(TOKEN)" -H 'content-type: application/json' -d '{"text":"/web status"}' http://127.0.0.1:$(PORT)/api/message); \
	if [ "$$code" != "202" ]; then echo "FAIL: /web status from web: expected 202, got $$code"; exit 1; fi; \
	sleep 1; \
	kill $$SSEPID 2>/dev/null || true; \
	if ! grep -q '"type":"command","text":"/web status"' "$$D/sse.log"; then echo "FAIL: no command echo on SSE"; exit 1; fi; \
	grep -F '"type":"web_status"' "$$D/sse.log" | grep -Fq 'http://localhost:$(PORT)' || { echo 'FAIL: missing status result on SSE'; exit 1; }; \
	if grep -Fq '$(TOKEN)' "$$D/sse.log"; then echo 'FAIL: token in SSE output'; exit 1; fi; \
	if ! tmux capture-pane -t "$$S" -p | grep -q "pi-remote: running"; then echo "FAIL: /web status output missing in TUI"; exit 1; fi; \
	echo "web command dispatch OK (/web status in TUI + token-free result on SSE)"; \
	code=$$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "x-pi-remote-token: $(TOKEN)" -H 'content-type: application/json' -d '{"text":"/web stop"}' http://127.0.0.1:$(PORT)/api/message); \
	if [ "$$code" != "202" ]; then echo "FAIL: /web stop from web: expected 202, got $$code"; exit 1; fi; \
	sleep 2; \
	if ss -H -tln 'sport = :$(PORT)' | grep -q .; then echo "FAIL: port still open after /web stop from web"; exit 1; fi; \
	tmux send-keys -t "$$S" /new Enter; \
	sleep 2; \
	tmux send-keys -t "$$S" '/web status' Enter; \
	sleep 1; \
	tmux capture-pane -t "$$S" -p | grep -q 'pi-remote: not running' || { echo 'FAIL: --web restarted after stop + /new'; exit 1; }; \
	echo "e2e OK"

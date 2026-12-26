# pi-remote — development checks. Use pi install/update/remove to manage the extension.
.DEFAULT_GOAL := help
.PHONY: help verify test check typecheck test-browser e2e

help: ## Show available targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*## ' $(MAKEFILE_LIST) | sed -E 's/^([a-zA-Z0-9_-]+):.*## /\1 — /'

verify: check typecheck test test-browser e2e ## All model-free checks, including Chromium and the pi TUI

typecheck: ## Check the extension and tests, including native TypeScript compatibility
	./node_modules/.bin/tsc --noEmit --strict --noUnusedLocals --noUnusedParameters --skipLibCheck \
		--target es2023 --module esnext --moduleResolution bundler --allowImportingTsExtensions \
		--erasableSyntaxOnly extensions/*.ts test/*.ts

test-browser: ## Desktop and mobile UI (first run: npx playwright install chromium)
	node test/sidebar.cjs

test: ## Release checks, server, hub and web tests (fake bridge, real sockets; no LLM)
	node test/release.mjs
	npx jiti test/smoke.ts
	npx jiti test/hub.ts
	npx jiti test/repro-midstream-connect.ts

check: ## Syntax-check the web JS (extract <script> from index.html + node --check)
	@js=$$(node -e 'for (const [, js] of require("node:fs").readFileSync(0, "utf8").matchAll(/<script>(.*?)<\/script>/gs)) console.log(js)' < web/index.html) && \
		test -n "$$js" && printf '%s\n' "$$js" | node --check
	@echo "web JS syntax OK"

e2e: ## Pack and install offline; test standalone and hub in the pi TUI (requires tmux)
	npx jiti test/e2e.ts

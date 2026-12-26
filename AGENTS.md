# redactthing — Agent Guide

Manifest V3 Chrome extension (vanilla JS/HTML/CSS, zero runtime dependencies) that redacts emails, phone numbers, and custom PII on live web pages.

## Fast Commands (Zero Dependencies — No `npm install` Needed)

- `npm run check` (`node scripts/check.mjs`) — single-process validation (~100ms): JS syntax for all `src/**/*.js`, MV3 `manifest.json` schema & file existence, HTML asset links, PNG IHDR dimensions, plus full 7-test behavioral DOM/Chrome-API suite.
- `npm test` (`node --test --test-isolation=none test/extension.test.mjs`) — unit + DOM + `chrome.storage`/`runtime`/`tabs` tests (~70ms).
- `npm run bench` (`node scripts/bench.mjs [--runs 5] [--script path]`) — in-process 4k-node + 200-batch + 40-mutation DOM benchmark (~400ms, exact match-count parity with Chromium).
- `npm run bench:browser` (`node scripts/bench-chromium.mjs [--runs 5] [--script path]`) — real headless Chromium CDP benchmark using Node built-in `WebSocket` and single-browser tab reuse (~3.4s, no Playwright required).
- `npm run pack` (`node scripts/pack.mjs`) — packages runtime extension files into `dist/redactthing-<version>.zip` (excludes unreferenced `logo.png` / `logo.svg`).

## Repo Map

- `src/manifest.json` — MV3 manifest (`all_frames: true`, `match_about_blank: true`, `run_at: document_idle`)
- `src/foreground.js`, `src/foreground.css` — content script redactor + MutationObserver
- `src/popup/popup.{html,css,js}` — toolbar popup (`Redact Now` message trigger)
- `src/settings/settings.{html,css,js}` — options page (`chrome.storage.sync`)
- `src/service-worker.js`, `src/service-worker-utils.js` — minimal MV3 service worker
- `test/` — automated zero-dependency tests + DOM/Chrome harness (`test/helpers/dom-harness.mjs`)
- `tests/` — **legacy manual Next.js fixture page only** (14-line static HTML). Do NOT `bun install` or `next build` in `tests/` for testing; use `npm run check` / `npm test`.

## Workflow & Safety

- Always work in a repo-local git worktree (never a parent multi-repo worktree).
- Before every commit: run `npm run check` and `gitleaks protect --staged --no-banner --redact`.
- No web deploy target exists (browser extension only; GitHub repo is the product page).
- Unused `src/logo/logo.png`, `src/logo/logo.svg`, and `tests/` remain in git pending explicit user deletion approval.

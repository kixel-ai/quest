# [S] Fix authenticated Chrome dashboard load stall and bootstrap errors

## Goal

Trace a fresh authenticated Chrome navigation to `https://kixel.quest/` to isolate and fix why `/dashboard.js` stalls while `/dashboard.js?days=7` succeeds (filing a targeted `kixel-ai/dotfiles` issue if the stall is purely edge/tunnel configuration), surface an actionable error if dashboard bootstrap stalls or fails, fix the `/live.js` eager-load and rejected-bundle-cache hazards, and verify Overview renders end to end from a fresh load.

## Plan

- ✅ Trace live authenticated Chrome navigation (DevTools network, protocol, cache, and Access headers plus visibility-server and tunnel logs, keeping cookies and tokens out of traces) to isolate Chrome cache/module-fetch vs Cloudflare edge/Access vs `packages/server` (noting `packages/server/dashboards/server.ts` serves `/dashboard.js` and `/dashboard.js?days=7` identically from its in-memory `assets` map keyed by `pathname`), comparing a fresh authenticated profile and cache-disabled vs normal navigation across `/dashboard.js`, `/live.js`, `/display.js`, and `/pipeline.js`; fix any server or UI root cause here, or file a targeted `kixel-ai/dotfiles` issue if purely edge/tunnel configuration.
- ✅ Add a CSP-compatible bootstrap watchdog and error handler in `packages/server/dashboards/ui/index.html` and `packages/server/dashboards/server.ts` (`script-src 'self'` requires a SHA-256 hash if inline) so stalled or failed module loads render actionable retry and re-authentication guidance instead of hanging on `"Loading engineering status…"`, with automated test coverage.
- ✅ Fix the two verified `/live.js` hazards in `packages/server/dashboards/`:
  - Evict rejected `bundle` promises in `packages/server/dashboards/server.ts` (`bundle ??= browser()` currently poisons `/live.js` until process restart) and serve `/live.js` with `text/javascript; charset=utf-8`.
  - Lazy-load the ~835 KB `/live.js` bundle in `packages/server/dashboards/ui/dashboard.js` via `import("/live.js")` only when live hosts are enabled (`D.live.length > 0`) instead of statically importing `{ measurements, mergeFrames, subscribe }` on initial Overview boot.
- Rejected alternatives: pre-bundling or content-hashing dashboard JS upfront before a live trace confirms unversioned module caching is the cause; closing or moving the issue purely to `kixel-ai/dotfiles` without fixing the missing bootstrap error UI and `/live.js` hazards here.
- Verification: prove one fresh authenticated Chrome load of `https://kixel.quest/` renders Overview end to end, confirm a deliberately missing or stalled module renders the bootstrap error fallback instead of hanging, and add automated test coverage in `packages/server/test/`.

## Related

- [kixel-ai/dotfiles#1139](https://github.com/kixel-ai/dotfiles/pull/1139) - downstream draft PR (`builtin-dashboard.md`) waiting on [#2097](https://github.com/kixel-ai/quest/issues/2097)

## Closes

- [#2097](https://github.com/kixel-ai/quest/issues/2097)

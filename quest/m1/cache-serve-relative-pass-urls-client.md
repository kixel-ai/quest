# [XS] Accept and resolve relative pass download URLs in task cache client

## Goal

Relax the task-cache lookup response schema (`packages/protocol/src/task-cache.ts`) and remote download resolver (`packages/cli/src/ci/task-cache-remote.ts`) so `quest test` accepts and resolves relative `/tasks/pass/...` hit URLs against the configured cache server's `server.base` while preserving SSRF, scheme, credential, and same-origin/base-path bounds, preparing fleet clients ahead of switching `quest cache serve` to emit relative URLs.

Non-goals: changing `quest cache serve` to emit relative URLs yet (owned by [cache-serve-relative-pass-urls-server.md](/quest/m1/cache-serve-relative-pass-urls-server.md) once this ships and rolls out to fleet hosts so older CLIs do not break), adding a `--public-url` server flag, or allowing Kixel Quest (`https://kixel.quest`) hits to use relative URLs.

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ two-step rollout to relative pass URLs — first relax the protocol and client to accept and resolve relative `/tasks/pass/...` paths against `server.base`, then switch `quest cache serve` after fleet clients roll out (works with zero server config and supports mixed `http://127.0.0.1` + `https://...` origins on one `cache serve` instance; rejected: `--public-url` only, which breaks mixed local/remote origins, or shipping both).

Implementation:

- **Wire schema (`packages/protocol/src/task-cache.ts:122-133,178`)**:
  - Relax `hit` (`packages/protocol/src/task-cache.ts:122`) so `url` accepts either an absolute `http://` / `https://` URL or a root-relative `/tasks/pass/...` path (rejecting protocol-relative `//...`, `ftp://`, `file://`, bare relative paths like `tasks/pass/...`, and non-`/tasks/pass/` paths).
  - Update the `TaskHit` doc comment (`packages/protocol/src/task-cache.ts:124-127`) to note that self-hosted cache servers may return root-relative `/tasks/pass/...` paths resolved against the configured server base URL.
- **Client download resolution & SSRF bounds (`packages/cli/src/ci/task-cache-remote.ts:334-364`)**:
  - In `download()` (`packages/cli/src/ci/task-cache-remote.ts:334-364`), keep absolute URL handling intact for backward compatibility with existing servers and presigned Kixel Quest `TASK_STORAGE` URLs.
  - When `hit.url` starts with `/tasks/pass/`:
    - Reject it outright when `server.base === ORIGIN` (Kixel Quest hits must remain presigned `TASK_STORAGE` URLs at `object` and never receive bearer credentials).
    - For non-Kixel servers (`server.base !== ORIGIN`), resolve `hit.url` below `server.base` rather than bare `server.url.origin` (e.g., `new URL(hit.url.slice(1), `${server.base}/`)`) so a path-prefixed base URL like `https://cache.example/cache` resolves `/tasks/pass/public/<id>` to `https://cache.example/cache/tasks/pass/public/<id>`.
    - Preserve the strict containment check after URL resolution: require `url.origin === server.url.origin`, `url.href.startsWith(`${server.base}/`)` (and specifically under `${server.base}/tasks/pass/` for relative hits), and empty `username`/`password` so traversal payloads (e.g. `/tasks/pass/../../other` or `//evil.example/tasks/pass/x`) are rejected loudly before any request is sent or any bearer token is attached.
  - Attach `Authorization: Bearer ...` for resolved own-base downloads exactly as for existing absolute own-base URLs.
- **Tests (`packages/cli/test/task-cache.test.ts:89`, `packages/cli/test/test-remote.test.ts:300-328,520,612`)**:
  - Update `packages/cli/test/task-cache.test.ts:89` to assert `parseTaskLookupAnswer` accepts `/tasks/pass/public/<id>` and `/tasks/pass/private/<id>` while rejecting `ftp://...`, `file:///...`, `//evil.example/tasks/pass/x`, `/other/x`, and `tasks/pass/x`.
  - Extend `packages/cli/test/test-remote.test.ts` (around `hostCache` at `:300-328`, Kixel Quest origin rejection at `:520`, and base-path escape rejection at `:612`) to verify:
    - Relative `/tasks/pass/...` hits from a host cache server download cleanly with the server's bearer token for root URLs (`http://127.0.0.1:8123`, `https://cache.example`) and path-prefixed base URLs (`https://cache.example/cache`, `http://[fd7a:115c:a1e0::7]/cache`).
    - Kixel Quest (`https://kixel.quest`) returning a relative `/tasks/pass/...` hit is rejected (`returned a download URL outside its task storage`) with no download request issued.
    - Relative path-traversal escapes (`/tasks/pass/../../other`) are rejected before any download fetch or bearer token transmission.
    - Absolute own-base URLs continue to work unchanged.
  - Run `just check` and `just test`.

## Related

- [kixel-ai/quest#2737](https://github.com/kixel-ai/quest/issues/2737) - closed once Step 2 switches `quest cache serve` to emit relative URLs
- [Emit relative pass download URLs from quest cache serve](/quest/m1/cache-serve-relative-pass-urls-server.md) - Step 2 server switch gated on this client rollout
- [Refuse anonymous public reads in quest cache serve when --read-token-file is set](/quest/m1/cache-serve-require-token-on-read-file.md) - companion `cache serve` HTTPS-proxy hardening (#2680)

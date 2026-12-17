# [S] Fix NixOS wrapped /bin/sh review isolation and dev-shell env cache reliability

## Goal

Local `quest gate` review-isolation and dev-shell env cache tests pass reliably on NixOS hosts with wrapped `/bin/sh`, and production dev-shell env capture (`packages/cli/src/task-cache.ts`) does not silently fall back to uncached `live` mode due to wrapper-injected `TERM`.

## Plan

Auto-kept 2026-12-17 during `/quest-import` for [#2162](https://github.com/kixel-ai/quest/issues/2162) (obvious internal NixOS test and cache-boundary breakage).

Implementation guidance:

- **Verify production capture boundary on NixOS:** reproduce on a NixOS host with wrapped `/bin/sh` (`env -i PATH="$PATH" /bin/sh -c 'env | cut -d= -f1'` injects `TERM`) and check whether `shellEnvironment()` in `packages/cli/src/task-cache.ts` (`nix develop ... --command sh -c`) leaks wrapper-injected `TERM` into `captured`, tripping `isSensitiveOrEphemeralEnv("TERM")` and writing `{ kind: "live" }` so subsequent runs silently bypass the dev-shell env cache.
- **Fix production leak without weakening isolation:** fix any wrapper-injected variable leak at the capture boundary (comparing NixOS wrapped `/bin/sh` against an ordinary Linux `/bin/sh`) without whitelisting `TERM` into cached inputs, without caching genuine hook-exported live/ephemeral variables, and without weakening fork review isolation or cache invalidation controls.
- **Separate fixture determinism from wrapper-boundary coverage:** in `test/review-pr.test.ts` and `test/test.test.ts`, use a deterministic unwrapped shell for fixture stubs whose startup/count assertions require one, while keeping a dedicated wrapper-boundary test verifying no unintended startup marker, no live-only variable persisted in the cache, and exact capture counts.
- **Verification:** confirm all 11 failing tests in `test/review-pr.test.ts` and `test/test.test.ts` pass on both NixOS (wrapped `/bin/sh`) and ordinary Linux/macOS hosts.

## Hosts

- linux - NixOS wrapped `/bin/sh` reproduction and verification
- nix - NixOS dev-shell env capture boundary

## Closes

- [#2162](https://github.com/kixel-ai/quest/issues/2162)

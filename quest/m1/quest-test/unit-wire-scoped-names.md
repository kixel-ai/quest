# [S] Support scoped JS package names on the task-cache wire and Worker

## Goal

Widen the task-cache wire validation in `packages/core` and B2 storage-key encoding in `packages/cache` so scoped JS workspace package names (such as `@moq/lite` and `@kixel-ai/quest-core`) are safely keyed, looked up, and uploaded alongside Cargo crate names without permitting path traversal or bucket-prefix escape.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`):

- ✅ Widen the task-cache wire and `packages/cache` Worker to support scoped JS package names for remote hits across hosts (rejected: keeping JS workspace package caching local-disk-only).

Implementation notes:

- In `packages/core/src/core/task-cache.ts`, widen unit/crate identifier validation (currently `CRATE = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/`, which rejects `@` and `/`) to accept both Cargo crate names and valid npm package names including `@scope/name` while strictly rejecting `..`, leading/trailing/repeated slashes, whitespace, and control characters, keeping the 200-character limit.
- In `packages/cache`, encode unit names unambiguously when constructing B2 object keys (for example percent-encoding `/` or using a collision-free prefix-safe encoding) so `@scope/name` cannot collide with another key or escape its repository/system/task prefix.
- Keep rollout reversible across mixed versions: widen `packages/core` and deploy `packages/cache` first so existing bare Cargo crate lookups continue working unchanged before clients upload scoped JS package names.

Tests: unit tests in `packages/core` and `packages/cache` covering valid bare crate names, valid scoped npm package names (`@moq/lite`, `@kixel-ai/quest-core`), rejected malformed/traversal inputs (`../x`, `@a/b/c`, `@/x`, control characters, >200 chars), and collision-free B2 storage-key generation.

## Related

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - uses the same `/tasks/lookup` and `/tasks/upload` wire and `packages/cache` Worker
- [Diff-scoped JS/TS workspace selection and batched miss execution](/quest/m1/quest-test/js-workspace-selection.md) - uploads and reads scoped JS package passes through this wire

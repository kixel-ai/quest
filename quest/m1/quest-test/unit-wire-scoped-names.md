# [S] Support scoped JS package names on the task-cache wire, reports, and Worker

## Goal

Keep the task-cache wire's `crate` field compatible with active cache clients while widening its validation in `packages/core`, encoding scoped names safely in `packages/cache` B2 storage keys, and encoding scoped unit names as a single reversible path segment in `--report` directories so scoped JS workspace package names (such as `@moq/lite` and `@kixel-ai/quest-core`) work across remote caching and `quest ci post` without interrupting active clients or permitting path traversal or bucket-prefix escape.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`):

- ✅ Widen the task-cache wire and `packages/cache` Worker to support scoped JS package names for remote hits across hosts (rejected: keeping JS workspace package caching local-disk-only).

Implementation notes:

- Keep `crate` as the serialized JSON wire field in `packages/core/src/core/task-cache.ts` and `packages/cache/src/tasks.ts` (using `unit` internally where helpful) so deploying the updated Worker never returns HTTP 400 to active `m0` cache clients sending `crate`. Widen the field's validation (currently `CRATE = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/`, which rejects `@` and `/`) to accept both Cargo crate names and valid npm package names including `@scope/name` while strictly rejecting `..`, leading/trailing/repeated slashes, whitespace, and control characters, keeping the 200-character limit.
- In `packages/cache/src/tasks.ts`, encode the unit name unambiguously when constructing B2 object keys (for example percent-encoding `/` or using a collision-free single-segment encoding that leaves bare Cargo crate keys unchanged) so `@scope/name` cannot collide with another key or escape its repository/system/task prefix, and existing bare crate cache entries stay warm.
- In `--report` directory layout (`packages/cli/src/run.ts` / `test.ts`, `packages/cli/src/ci-post.ts`, and `packages/core`'s `reportDirs`), encode scoped unit names as a reversible single path component (never a nested `@scope/name` directory) so `quest ci post` and archive ingestion keep the flat `<test>/<unit>/` layout.
- Deploy `packages/cache` before CLI clients begin sending scoped JS package names; existing bare Cargo crate lookups and uploads remain uninterrupted throughout rollout.

Tests: unit tests in `packages/core`, `packages/cache`, and `packages/cli` covering valid bare crate names (with unchanged wire field and B2 keys), valid scoped npm package names (`@moq/lite`, `@kixel-ai/quest-core`), rejected malformed/traversal inputs (`../x`, `@a/b/c`, `@/x`, control characters, >200 chars), collision-free B2 storage-key generation, and reversible `--report` single-segment encoding/decoding in `ci-post`.

## Related

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - uses the same `/tasks/lookup` and `/tasks/upload` wire and `packages/cache` Worker
- [Diff-scoped JS/TS workspace selection and batched miss execution](/quest/m1/quest-test/js-workspace-selection.md) - uploads and reads scoped JS package passes through this wire

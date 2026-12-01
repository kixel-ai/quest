# [S] quest/core carries no hosted-repository forge wire

## Goal

`quest/core` stops exporting the forge wire that only a repository Kixel Quest hosts itself needed: the write calls (`open`, `close`, `edit`, `comment`, `resolve`, `hold`, `ready`, `release`, `pick`, their `FORGE_WRITES` list, request and answer parsers, and `ForgeCalls` entries) and the reads only hosted repositories used (`updated` and `writers`).
`ForgeWrites` and `Opening` stay as the types `GitHubWrites` implements, without a wire.
The README's forge section and the `packages/core/src/core/forge.ts` header describe only what remains.

## Plan

[Drop hosted support](https://github.com/kixel-ai/quest/pull/1047) removed every CLI caller of these calls, and the Worker now imports the shared workspace package. Wait for the GitHub-only Worker deployment, and check `packages/web` for imports and handlers before removing the exports.
Pre-production: remove them directly, with no shim.

Tests: the wire round-trip tests for the removed calls go with them; the reads that remain keep theirs.

Decided 2026-12-01 (maintainer, /quest-run): ✅ the GitHub-only Worker is deployed. The [deploy run](https://github.com/kixel-ai/quest/actions/runs/46542164536) ran on public `main` at `8fea777a0a85ee9e702162d7f85e708ce0cc7985`, which has #1047 (`6137d114`) and [#1109](https://github.com/kixel-ai/quest/pull/1109) (the retired forge's refusals and bindings) as ancestors, and Worker version `beb49741-6525-47f4-8643-bd97586daa62` has served production since 2026-12-01 00:07:47Z. At that commit `packages/web` imports none of the write wire: from `forge.ts` it takes only `ForgeCalls`, `FORGE_READS`, and `parseForgeRequest` in `src/reads.ts`, and its `/forge/:call` route refuses every write and `updated`. It still answers `writers`, though (`reads.writers`, for GitHub repositories, from session records), which the waiting decision below settles.

## Waiting

- Maintainer: The deployed Worker still answers the `writers` forge read for GitHub-backed repositories, from the session records it holds, and [Iterate routing reads writers from Kixel Quest](/quest/m0/telemetry/implementer-cutover.md) plans to route iterates on it. So `writers` is not hosted-only, as this quest's Goal assumes. Should this quest keep `writers` in `quest/core`'s wire?
  - Keep `writers` (Recommended) - the Worker serves it today and the implementer cutover needs it; remove only `updated` and the writes
  - Remove `writers` too - the implementer cutover then needs its own read, and the Worker's route goes with it

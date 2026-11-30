# [S] quest/core carries no hosted-repository forge wire

## Goal

`quest/core` stops exporting the forge wire that only a repository Kixel Quest hosts itself needed: the write calls (`open`, `close`, `edit`, `comment`, `resolve`, `hold`, `ready`, `release`, `pick`, their `FORGE_WRITES` list, request and answer parsers, and `ForgeCalls` entries) and the reads only hosted repositories used (`updated` and `writers`).
`ForgeWrites` and `Opening` stay as the types `GitHubWrites` implements, without a wire.
The README's forge section and the `packages/core/src/core/forge.ts` header describe only what remains.

## Plan

[Drop hosted support](https://github.com/kixel-ai/quest/pull/1047) removed every CLI caller of these calls, and kixel.quest's pinned `quest` imports `quest/core`, so the exports wait until its Worker stops serving them.
Check kixel.quest's pinned `quest` (`package.json`) against the exports above before deleting any; delete in this repository only what its source no longer imports.
Pre-production: remove them directly, with no shim.

Tests: the wire round-trip tests for the removed calls go with them; the reads that remain keep theirs.

## Waiting

- Worker rollout: deploy the GitHub-only Worker. Check that it imports none of the retired exports.

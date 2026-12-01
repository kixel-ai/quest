# [S] The sender stops parsing Caused by on the host

## Goal

The record sender stops building breakages from PR bodies' `## Caused by` sections on the host, since Kixel Quest parses them from the indexed body: an upload carries no breakage read from a merged fix's body (`fixBreakages` in `packages/cli/src/usage.ts`, called from `packages/cli/src/send.ts`), while `quest records incident` still posts incidents.
`quest usage` keeps reading the lines through `culprits()` in `packages/cli/src/breakage.ts`, reviewer names included.

## Plan

Decided 2026-11-30 (maintainer, /quest-run): keep this quest, rewritten to what its PR left undone.

Decided in the [epic](/quest/m0/telemetry/README.md): ✅ `Implementer:` lines become posts. Records already carry each session's routing decision (size, entry, arm and cohort, and entries passed over with why), the sender posts an hourly heartbeat, and the guide's format names the reviewer, as `found by reviewer Pullfrog`; [delegated routing](/quest/m0/telemetry/delegated-routing.md) covers sessions `quest agent` does not start, and a record names the repository and branch its session started on, which the session-start hook keeps on the host.

- Drop the body parse only once Kixel Quest derives the same breakages, so no fix's breakage goes unrecorded in between.
- Keep the upload's `breakages` field for incidents; remove what only the body parse used.

Tests: an upload names no breakage a merged fix's body holds; `quest records incident` still posts its incident.

## Waiting

- Kixel Quest: the Worker derives each merged PR's `## Caused by` lines into breakages from the indexed body, reviewer names included, as [finder](/quest/m0/insight/finder.md)'s "Parse the indexed body into breakages" plans. Check that `packages/web/src` writes `breakages` from `causedBy` outside `queue.ts`, and that the Worker serving kixel.quest runs it.

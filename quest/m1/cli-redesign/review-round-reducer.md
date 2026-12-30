# [M] Replace mutable review state with append-only RoundRecord reducer

## Goal

Collapse `quest review`'s 12 interrelated mutable state fields (`sessions`, `tallies`, `history`, `floor`, `pending`, `turns`, `runSeat`, `decisions`, `askFirst`, `acceptedAt`, `continuedFrom`, and per-session fields) into an append-only `RoundRecord[]` log and pure `reduceRounds()` state machine ([the review reducer spike](/docs/spikes/review-reducer-and-state.md) Slice 2), while keeping `hydrate.ts` and [#2930](https://github.com/kixel-ai/quest/pull/2930)'s cross-host security-finding and `postedLevel` invariants intact, and prune the 7 dead legacy `ATTESTED` regex branches and `localReview` in `packages/github`.

Non-goals: retiring `hydrate.ts` or read-time `PullProgress` (dropped because [#2930](https://github.com/kixel-ai/quest/pull/2930) relies on cross-host `openHydrated` to block `--new` from discarding foreign contributor `Security pass:` findings and on `postedLevel` to block `--size` downgrades), adding a `v1` commit-status prefix, or changing review confinement (owned by [review-isolated-snapshot.md](/quest/m1/cli-redesign/review-isolated-snapshot.md)).

## Plan

Decided 2026-12-29 (autonomous `/quest-plan` after 24h PR audit of [#2902](https://github.com/kixel-ai/quest/pull/2902) and [#2930](https://github.com/kixel-ai/quest/pull/2930)):

- ✅ Keep `hydrate.ts` intact (skip `#2902` Slice 1's retirement) AND adopt `#2902` Slice 2's append-only `RoundRecord[]` log + pure `reduceRounds()` reducer with `droppedTurns` on `reset` plus an `externalSettled` record — because state accounting is our #1 escape class (22.7% in `quest/m1/mistake-audit.md`), and turning the core review state machine into a pure, property-tested reducer compounds reliability across every future review rule without sacrificing `#2930`'s cross-host security guarantees (rejected: dropping Slice 2 altogether; weakening `#2930` by retiring `hydrate.ts`).
- ✅ Fold the dead-code cleanup from `#2902` Slice 1 (7 dead legacy `ATTESTED` regexes in `packages/github/src/review-trust.ts:80-84` and `localReview` in `packages/github/src/status.ts:280`) into this quest so no obsolete status parsers or always-true fields linger.

Implementation details:

1. **Append-only `RoundRecord[]` event log & pure reducer (`packages/cli/src/review/reducer.ts`, `state.ts`, `outcomes.ts`, `stall.ts`, `review.ts`, `types.ts`):**
   - Define the 6 discriminated records (`round`, `reset` with `droppedTurns`, `accept`, `stamp`, `posted`, and `externalSettled`) and pure `reduceRounds(records) -> ReducedState` + `reducedStall(state)` (keeping `attemptStall` in `stall.ts` for `quest next`, and keeping `openStore` file locking, `.seats.json` checkpoints, and branch-to-PR continuity in `state.ts`).
   - Preserve the atomic-append guarantee: `reset` + all required seats' `round` records commit in one atomic write only after all required seats finish (so interrupted `--new` or two-seat runs never lose open findings); `accept` commits only after GitHub attests it.
   - Preserve full parity with `hydrate.ts` (`openHydrated`, `unreadable`, `recounted`, `requireAnswers`) and all [#2930](https://github.com/kixel-ai/quest/pull/2930) invariants (`soleSettler` foreign contributor `Security pass:` protection, `--new` refusal with open findings without `QUEST_USER_ASKED=1`, monotonic `floor.level` / `postedLevel`).
   - Pre-production: replace the local review state format directly with zero migration shim (`AGENTS.md`); handle unreadable legacy state files cleanly without crashing or dropping open PR protections.
2. **Prune dead legacy commit-status parsers (`packages/github/src/review-trust.ts`, `status.ts`):**
   - Delete the 7 dead legacy `ATTESTED` patterns (`Risk low|medium|high`, `class`, `risk file`, `passed with no local reviewer`, `carried from`, `unrecorded`, `locked`), and their legacy test cases in `status-review.test.ts` and `hold-protected.test.ts`.
   - Remove `localReview` (`packages/github/src/status.ts:280`), which is always true once `passed with no local reviewer` no longer parses, from its live readers too: the three landing conditions in `packages/core/src/pr-policy.ts:412, 618, 826` (keeping their `state` checks), the schema (`packages/core/src/forge.ts:178`), and the `local-review`/`no-local-review` token in `quest pr status` (`packages/cli/src/pr/status.ts:44`), `docs/pull-requests/status.md`, and `docs/pull-requests/own.md`.

Tests: add property tests over random valid `RoundRecord[]` sequences verifying monotonic `floor.level`, cross-seat `raised` credit, `Security pass:` never entering `history`, `alone: true` multi-seat acceptance refusal, atomic crash-recovery invariants, and `#2930` foreign-finding/downgrade guards; keep all existing `review-*.test.ts` suites green; verify `just check` and `just test`.

## Related

- [Run reviews in isolated remote-free snapshots and retire embeddedGitCredential](/quest/m1/cli-redesign/review-isolated-snapshot.md) - companion `#2902` Slice 3 confinement hardening
- [Stateless RoundRecord reducer and structured PR state spike](/docs/spikes/review-reducer-and-state.md) - event model and scenario parity verification

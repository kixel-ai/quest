# [M] Refuse a Merge tap that cannot land, at the tap

## Goal

On a base without the `quest land` gate, a Merge tap either merges now or is refused at once with the reason (behind its base, conflicting, awaiting an approval), before anything is pushed.
A tap that answers a follow-up decision checks the head can land before it pushes the answers commit.

## Plan

Found by re-reviewing the earlier change under the `v0.30.0` review ladder (Opus `high`); still present on `main` at `cc27a09`.

- A Merge tap that answers a follow-up decision runs only `cards.unqueued` before `#answer` and `#push` (`src/repository.ts`), so a PR behind or conflicting with its base gets its answers commit pushed and a saved intent that `land()` later ends with `behind` or `DIRTY`. The maintainer learns the tap could never merge minutes or hours later.
- The saved-intent loop (`#intents` in `src/repository.ts`, `merge_intents`, its sweep, retry timing, Cancel, and the Merging list in `src/cards.ts`) has needed race fixes since it landed (5492704, e9be2ee, 8f82ff3), and covers a narrow case: an answers push or a required approval on an ungated base.
- Behind-base cards that show Merge and refuse every tap are [Land kixel.quest's own PRs through its queue](/quest/m0/self-queue.md)'s to fix, by gating the base.
- Decided 2026-11-29 (maintainer, pick round on the earlier change): ✅ refuse a Merge tap that cannot land, at the tap (rejected: keep saved intents with a check before pushing answers). Drop saved intents: merge directly when GitHub would merge now; otherwise refuse with the reason. After an answers push, the card returns at the answered head (`card_answers` already carries it) for a second tap.

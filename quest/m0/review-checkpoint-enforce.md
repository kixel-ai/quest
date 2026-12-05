# [S] Enforce local Round-3 review checkpoints and accept attestation

## Goal

`quest review` locally enforces its `next decide` design checkpoint and `--accept` gate without waiting on ClickHouse: whenever a round triggers `next decide` at any round (any seat still holding open blocking findings at Round 3 or a subsequent checkpoint, or an earlier Round 2+ tiebreaker hand-back on `redesign` or a disputed `high`/irreversible-loss finding), `quest review` locks the branch locally and refuses further review rounds and every `--accept` unless `QUEST_USER_ASKED=1` is set. Authorizing a locked checkpoint with `QUEST_USER_ASKED=1` unlocks 2 more rounds before re-locking (for example Rounds 4 and 5 after a Round-3 lock, re-locking at Round 5 before Round 6), while `--accept` always requires `QUEST_USER_ASKED=1`.

Non-goals: cross-host ClickHouse score-progress stall detection and `>= 9/10` verdict-parser enforcement ([cross-host stall detection](/quest/m0/advise-stop.md)); Round 2+ peer cross-checking and advisor tiebreaking ([Round 2+ cross-check and tiebreaker](/quest/m0/review-disagreement-tiebreaker.md)).

## Plan

Decided 2026-12-05 (maintainer, `/quest-plan` after the 5-host audit showed 98/121 Dec 3–5 Round-3 PRs ran Round 4+, including ~10% silent `next decide` bypasses with no maintainer decision):

- **Hard local enforcement now?** ✅ Ship local checkpoint and `--accept` enforcement in `m0` immediately rather than waiting on ClickHouse ingest in [quest/m0/advise-stop.md](/quest/m0/advise-stop.md) (rejected: leaving enforcement blocked on ClickHouse; keeping `next decide` advisory-only).
- **Authorization window?** ✅ Each `QUEST_USER_ASKED=1` authorization on a locked checkpoint unlocks **2 rounds** (so Round 3 locks, authorization allows Rounds 4 and 5, and remaining findings at Round 5 re-lock before Round 6, and so on at Round 7, ...), and every `--accept` requires `QUEST_USER_ASKED=1` (rejected: one-shot 1-round unlock; hard-requiring `Design change:` / `--new` or `/quest-advice` past Round 4).
- **Escape hatches?** ✅ No `--level` or `Design change:` escape hatches clear a checkpoint lock without `QUEST_USER_ASKED=1` (consistent with the 2026-11-28 decision in [quest/m0/advise-stop.md](/quest/m0/advise-stop.md)). Running `quest review --new` on a locked branch also requires `QUEST_USER_ASKED=1`, which starts fresh sessions and resets the local checkpoint window.

This decision authorizes updating `assets/skills/review.md`, `assets/skills/iterate.md`, `assets/skills/advice.md`, `README.md`, and `USER_ASKED`'s doc comment in `packages/cli/src/rules.ts`.

Agent's choices, for the implementer to revisit:

- **Persisted local checkpoint state:** Store the checkpoint gate in the branch's saved review state under `.git/quest/review/` (for example `checkpoint: { lockedAtRound: number | null; unlockedUntilRound: number }`, with `unlockedUntilRound` initialized to `3`). Lock the branch (`lockedAtRound = currentMaxRound`) on **any** `next decide` hand-back at any round: either an ordinary round reaching `currentMaxRound >= unlockedUntilRound` with open blocking findings, or an immediate Round 2+ tiebreaker hand-back (`redesign.needed: true` or a disputed `high`/irreversible-loss finding). Using a single ordinary threshold (`unlockedUntilRound`) ensures that authorizing a Round 2 tiebreaker hand-back (`unlockedUntilRound = 4`) honors both Rounds 3 and 4 for ordinary findings before re-locking at Round 4.
- **Enforcement checks in `packages/cli/src/review.ts`:**
  - Refuse `quest review --accept` unless `env.QUEST_USER_ASKED === "1"`, printing a clear usage error explaining that only the maintainer's explicit acceptance pick authorizes `--accept`.
  - When a branch is locked (`lockedAtRound !== null`), refuse any ordinary `quest review` round or `--new` unless `env.QUEST_USER_ASKED === "1"`. Advance `unlockedUntilRound = lockedAtRound + 2` and clear `lockedAtRound` **only when unlocking a currently locked branch** (so leaving `QUEST_USER_ASKED=1` set on an already-unlocked round never slides the re-lock window forward). On `--new` with `QUEST_USER_ASKED=1`, clear `lockedAtRound` and reset `unlockedUntilRound` to 3.
  - Do not lock a clean round (zero open blocking findings and no unresolved redesign hand-back), and do not count an unchanged-head re-print (`unchanged: true`) as advancing rounds or triggering a refusal.
- **Rules & skill alignment:** Widen `USER_ASKED` in `packages/cli/src/rules.ts` from force-pushes/rebases to also cover maintainer-authorized `--accept` and post-checkpoint `quest review` rounds (and check whether `quest hook` needs to allow `QUEST_USER_ASKED=1` on `quest review` without warning). Document the attestation requirement in `assets/skills/review.md`, `assets/skills/iterate.md`, `assets/skills/advice.md`, and `README.md`.

Tests: Round 3 with open findings locks the branch and prints `next decide`; any earlier `next decide` hand-back (such as a Round 2 tiebreaker redesign or high-dispute lock) locks the branch immediately; a subsequent `quest review` (including with `--level` or `--new`) without `QUEST_USER_ASKED=1` fails and runs no reviewer; `QUEST_USER_ASKED=1` unlocks Rounds 4 and 5 only when locked (leaving `QUEST_USER_ASKED=1` set on Round 5 does not slide the lock past Round 5), and open findings at Round 5 re-lock before Round 6; `QUEST_USER_ASKED=1 quest review --new` resets the lock cleanly; `quest review --accept` without `QUEST_USER_ASKED=1` fails while `QUEST_USER_ASKED=1 quest review --accept` passes; a clean Round 3 (0 open findings) never locks.

## Related

- [Cross-host score-progress stall detection](/quest/m0/advise-stop.md) - extends this local checkpoint across hosts once ClickHouse ingest lands
- [Round 2+ cross-check and tiebreaker](/quest/m0/review-disagreement-tiebreaker.md) - resolves lone-seat Round 2+ disputes before they hit Round 3 and locks immediately on `high` disputes or `redesign` flags

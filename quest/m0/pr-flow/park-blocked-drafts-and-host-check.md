# [M] Add quest pr park, >7d blocked-draft auto-park, and pre-start Hosts check

## Goal

Eliminate chronic multi-week draft PR rot (drafts stalled on human actions, missing hardware, or multi-day external soaks) by enforcing `## Hosts` before `quest start`, adding `quest pr park` to fold blocked WIP back into `quest/` on `main` while preserving commits on a `parked/*` branch and atomically closing the draft via `Supersedes:`, supporting clean `quest start --cleared` resume and `quest start --release` restore, and surfacing >7d blocked drafts in `quest next` for automatic parking.

Non-goals: deleting WIP commits when parking (commits always stay reachable on `parked/<path>`), breaking multi-host `/quest-yolo` routing for host-constrained quests, parking actively worked-on PRs or fresh (<7d) decision waits, or changing `quest gate` host admission.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after an org-wide PR audit found 123 open PRs >7d old, led by drafts blocked on offline hardware, physical/human actions, and multi-day external waits): ✅ add `quest pr park` (push WIP to `parked/<path>`, open and auto-land a quest-only `quest-park/<slug>` PR adding `## Waiting` + parked ref + `Supersedes: #<pr> (head <sha>)` so `quest-land` atomically closes the draft and removes its `quest/*` claim branch), auto-park >7d blocked drafts from `quest next`, and enforce `## Hosts` in `quest start` (rejected: surfacing >7d drafts as `ask_human` before parking; flagging without `quest pr park`; leaving blocked drafts open).

Implementation:

- **Pre-start `## Hosts` enforcement (`packages/cli/src/commands/quest.ts`, `packages/cli/src/pr/next.ts`, `packages/cli/assets/skills/run.md`)**:
  - In `quest start` (`packages/cli/src/commands/quest.ts:449-468`), evaluate the quest's `hosts(doc)` (plus ancestor epic `## Hosts`) against the current host's OS (`process.platform`), arch (`process.arch`), and Nix availability (`which nix`). Refuse with exit 3 naming the mismatched host constraint unless `--force` is passed.
  - In plain `quest next` (without `--hosts`), **keep the action as `dispatch_start`** so multi-host `/quest-yolo` (`packages/cli/assets/skills/yolo.md:6,9`) can still match `hosts` against linked remotes before [coordinator-fleet-scheduling.md](/quest/m0/coordinator-fleet-scheduling.md) lands; attach a `localHostMismatch: string | null` marker on `dispatch_start` so single-host `/quest-run` skips mismatched quests without touching `/quest-yolo`.
- **`quest pr park <pr>` (`packages/cli/src/commands/pr.ts`, new `packages/cli/src/pr/park.ts`, `packages/cli/src/pr/start.ts`, `packages/cli/src/commands/quest.ts`)**:
  - Require base write access and an open draft PR on a same-repo `quest/<path>` branch (refuse non-drafts, PRs held by another session, or PRs without a base quest unless `--quest <path>` is specified).
  - Verify the base branch can complete `Supersedes:` cleanup: either it has a `quest-land` watcher (own queue via `quest land` required check, or GitHub `merge_queue` watched by `quest-land`) OR it is an ungated base where `land()` merges immediately (in which case `quest pr park` performs the same SHA-checked draft close + `quest/*` branch deletion right after the immediate merge); refuse with exit 3 on bases that use plain async GitHub auto-merge with no watcher so claims are never leaked.
  - Capture the draft PR's exact 40-char head SHA and push it to `origin/parked/<quest-path-without-.md>` (preserving all WIP commits outside the `quest/*` claim namespace; keep `quest/<path>` intact until the park PR lands so no concurrent session sees the quest as unclaimed before `## Waiting` lands on `main`).
  - Create a clean branch `quest-park/<slug>` off fetched `origin/<defaultBranch>` that edits **only** the base quest file: merges the draft PR's remaining `## Waiting` / `## Scheduled` items and remaining scope into the quest doc, and records a structured `Parked: parked/<path-without-.md> @ <40-char sha>` line in `## Plan`.
  - Run `quest check --base origin/<defaultBranch>`, open the `quest-park/<slug>` PR with `Supersedes: #<draft-pr> (head <40-char sha>)` in its body, and mark it ready via `quest ready` (which auto-enqueues qualifying `quest-park/*` PRs per [auto-land-clean-and-plan-prs.md](/quest/m0/pr-flow/auto-land-clean-and-plan-prs.md) unless opted out via `[repo] auto_merge = false` or `OWN_MERGE`, in which case it stays ready with `quest/<path>` preserved until landed; [supersedes-auto-close.md](/quest/m0/pr-flow/supersedes-auto-close.md) closes the draft and deletes `quest/<path>` only if the draft head still matches `<40-char sha>`).
  - **Resume & release (`packages/cli/src/pr/start.ts`, `packages/cli/src/commands/quest.ts`)**:
    - Update `quest start` / `quest start --cleared` to detect `origin/parked/<quest-path-without-.md>`: when present, seed the new `quest/<path>` claim branch from that parked commit (creating one empty claim commit on top of it carrying the parked SHA in its commit trailer, or recording the resumed SHA) and delete `origin/parked/<path>` only once the claim PR is created.
    - Update `releaseQuest()` / `emptyClaim()` (`packages/cli/src/pr/start.ts:453-498`) so `quest start --release` recognizes an untouched resumed claim (no commits beyond the recorded parked SHA + empty claim commit), **restores `origin/parked/<path>` at that recorded SHA** first, and then deletes `quest/<path>` and closes the draft PR — so capacity-limit rollbacks (`run.md:26`) never wedge or lose parked WIP.
- **>7d blocked-draft auto-park in `quest next` (`packages/cli/src/pr/next.ts`, `packages/cli/assets/skills/run.md`)**:
  - For an open, unheld writer draft PR on a same-repo `quest/*` branch whose `idleSince` is older than 7 days (`now - Date.parse(idleSince) > 7 * 86_400_000`) and whose waits consist of `Maintainer (action)`, `Maintainer (PC)`, `outside_wait`, or `Scheduled` items (skipping drafts with `stale(waits)` evidence that an outside wait cleared, which still dispatch `/quest-iterate`), emit `dispatch_iterate` with reason `stale_blocked_draft` directing `/quest-run` to run `quest pr park <pr>`.
  - Update `packages/cli/assets/skills/run.md`, `packages/cli/assets/AGENTS.md`, and `docs/pull-requests.md` with the `quest pr park` and `localHostMismatch` behavior.
- **Tests**:
  - Add unit tests in `packages/cli/test/` covering: `quest start` `## Hosts` refusal and `--force` override; `quest next` keeping `dispatch_start` with `localHostMismatch` (never hiding from `/quest-yolo`); `quest pr park` pushing `parked/*`, opening `quest-park/*` with `Supersedes: #N (head <sha>)`, refusing unwatched async auto-merge bases, and cleaning up on immediate ungated merge; `quest start --cleared` resuming from `parked/*` and `quest start --release` restoring `parked/*` on an untouched resumed claim while refusing once new commits exist; and `quest next` emitting `stale_blocked_draft` only after 7 idle days on non-cleared human-action/outside waits.

## Required

- [Auto-close superseded PRs in quest-land via Supersedes](/quest/m0/pr-flow/supersedes-auto-close.md) - atomically closes the parked draft PR and removes its `quest/*` claim branch when the `quest-park/*` PR lands
- [Auto-merge Waiting-gated add-only plan PRs and auto-enqueue clean reviewed PRs](/quest/m0/pr-flow/auto-land-clean-and-plan-prs.md) - defines `quest-park/*` auto-landing eligibility without code review

## Related

- [Add fleet host probing, reviewer readiness, and routeCommand to quest next](/quest/m0/coordinator-fleet-scheduling.md) - multi-host `## Hosts` routing via `quest next --hosts`
- [Consolidate PR lifecycle under quest pr with session-bound holds](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md) - `quest pr` command hierarchy and `quest start --abort`

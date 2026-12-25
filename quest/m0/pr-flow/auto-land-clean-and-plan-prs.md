# [M] Auto-merge Waiting-gated add-only plan PRs and auto-enqueue clean reviewed PRs

## Goal

Stop planning waves and clean reviewed PRs from piling up when no coordinator loop is active by allowing add-only `quest-plan/*` and `quest-import/*` PRs whose unsettled choices live in quest `## Waiting` items (and same-repo `quest-park/*` PRs) to auto-merge, and having `quest ready` immediately enqueue qualifying clean, review-attested, non-protected, quest-tracked writer PRs from the CLI under an explicit `cli_auto_enqueue` policy without bypassing `Ask first` gates or granting `quest-land` new implicit-landing authority.

Non-goals: adding WIP caps in `quest next` (explicitly rejected), auto-enqueuing from the `quest-land` daemon without a CLI call, auto-enqueuing directly from `quest review` before `/quest-review`'s final local checks and hold release, auto-merging planning PRs that modify or delete existing settled quests or add unpicked ungated ready quests, or bypassing a repository's `[repo] auto_merge = false` opt-out in `quest.toml`.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after an org-wide PR audit found 29 open `quest-plan/*`/`quest-import/*` PRs stalled on human picks and 11+ clean review-passed PRs sitting idle across repos with no active coordinator):
- ✅ Auto-merge add-only `quest-plan/*` and `quest-import/*` PRs once `quest review` passes when every added quest is either explicitly picked (`Maintainer:`/`Triage:` in PR `## Decisions`) or gated by a `Maintainer:` `## Waiting` item inside the quest file itself; PRs editing/deleting existing quests or adding unpicked ungated ready quests still ask (rejected: capping at 1 open planning PR per repo; auto-merging unpicked ready quests; dropping planning-PR changes).
- ✅ Auto-enqueue clean, zero-decision, non-protected, quest-tracked writer PRs CLI-side on `quest ready` (at the end of `/quest-review`, with `--no-land` opt-out) under a dedicated `cli_auto_enqueue` policy rather than adding daemon-side implicit landing in `quest-land` (rejected: daemon-side auto-enqueue in `land-watch.ts`; cross-repo drain only).
- ✅ No WIP cap in `quest next` (rejected: hard cap `>=8` / `>=3`; soft cap `>=3`).

Implementation:

- **Machine-readable auto-merge opt-out (`packages/core/src/manifest.ts`, `quest.toml`, `packages/cli/assets/AGENTS.md`)**:
  - Add optional `auto_merge: boolean` under `[repo]` in `quest.toml` (default `true`; fail closed on malformed `quest.toml`). Read it from the base branch's `quest.toml` so both `quest next` and `quest ready` enforce opt-outs mechanically instead of scraping `CONTRIBUTING.md` prose.
  - Update `packages/cli/assets/AGENTS.md` to name `[repo] auto_merge = false` in `quest.toml` as the opt-out mechanism.
  - **Downstream rollout (`moq-dev/moq`)**: verified `moq-dev/moq/CONTRIBUTING.md` currently opts out of auto-merge in prose; file a follow-up issue in `moq-dev/moq` immediately on merge to add `auto_merge = false` under `[repo]` in `quest.toml` before its next `quest` upgrade (and check any other opted-out repos).
- **Review attestation of `Ask first` gates (`packages/cli/src/review/`, `packages/github/src/review-trust.ts`, `packages/core/src/reviews.ts`)**:
  - Extend `quest review`'s verdict and commit-status / review record to explicitly attest whether any of the four semantic `Ask first` gates fired (`plan_override`, `pivot`, `trust_boundary`, `irreversible` — matching `packages/cli/src/pr/next.ts:528-532` and `packages/cli/assets/AGENTS.md:136`).
  - Fail closed for unattended enqueue whenever that attestation is missing (legacy review records) or non-empty, so `cli_auto_enqueue` never bypasses `Ask first` gates for destructive migrations, trust-boundary widenings, plan overrides, or pivots.
- **Add-only `quest-plan/*`, `quest-import/*`, and `quest-park/*` classification (`packages/github`, `packages/cli/src/pr/next.ts`, `packages/core`)**:
  - Expose per-file GitHub diff status (`added`, `modified`, `removed`, `renamed`) in PR file sweeps (`PullFiles`) alongside paths.
  - **Add-only planning PRs**: when a same-repo `quest-plan/*` or `quest-import/*` PR has every changed path under `${prefix}quest/` with status `added` (zero edits, renames, or deletions of existing files), a passing `quest review` with zero open findings/PR-level `## Waiting`/`AFK (unsure)`/unsettled `## Review` decisions, and every added sized quest (or epic with a sized README) either has an explicit `Maintainer:`/`Triage:` pick in PR `## Decisions` or carries a `Maintainer:` `## Waiting` item in the quest file itself, classify it as `merge_candidate` without `plan_choices`. Any planning PR editing/deleting an existing quest or adding an unpicked ungated ready quest keeps `ask_human` / `plan_choices`.
  - **Same-repo `quest-park/*` PRs**: classify a same-repo writer PR on `quest-park/*` as `merge_candidate` (and eligible for `cli_auto_enqueue`) **without requiring `quest review`** when it passes `quest check --base`, modifies **only** a single existing quest file under `${prefix}quest/` to add/update `## Waiting` or `## Scheduled` plus a `parked/<path>` ref, carries `Supersedes: #<draft-pr> (head <sha>)` referencing a same-repo draft on `quest/<path>`, and has zero `PROTECTED` paths or PR-level `## Waiting`.
- **CLI auto-enqueue in `quest ready` (`packages/cli/src/commands/pr.ts`, `packages/cli/src/pr/hold.ts`, `packages/cli/src/pr/next.ts`)**:
  - Define a distinct `cli_auto_enqueue` eligibility check (separate from coordinator `auto_land` so `quest merge --auto` keeps its existing contract for settled `.github/` edits, bug fixes, and Dependabot PRs; mirrored in [pr-policy-evaluator.md](/quest/m1/cli-redesign/pr-policy-evaluator.md)):
    1. Not running from the checkout or head being landed: reuse `runsFromCheckout(root(), out.entry) || runsFromHead(head.sha, out.entry)` (`packages/cli/src/commands/pr.ts:287-288`); when true, skip auto-enqueue and print the `OWN_MERGE` notice instead of landing the repo's own unreviewed CLI code.
    2. Base write access and base `quest.toml` does not set `[repo] auto_merge = false`.
    3. PR is open, mergeable, not already queued/armed, and not held by another session (the caller's own hold is released first by `quest ready`).
    4. Branch is either a quest-tracked `quest/*` branch (with existing base quest), a qualifying add-only `quest-plan/*`/`quest-import/*` PR, or a qualifying same-repo `quest-park/*` PR — never `release-plz-*` or untracked PRs.
    5. Zero failing checks (do **not** reject pending required checks, since `land()` already arms auto-merge or enqueues pinned to `head` while checks run; however, on an ungated base with no required checks and no merge queue where checks are still pending, skip immediate merge rather than merging untested).
    6. Except for qualifying `quest-park/*` PRs: passing `quest review` attested on the exact head SHA with explicit clean `ask_first` attestation, zero open findings, zero unsettled `decisions`, zero PR-level `## Waiting`, zero `AFK (unsure)`, valid `## Caused by`, and zero unresolved required threads.
    7. Mechanically exclude `PROTECTED` paths (`packages/core/src/paths.ts:20`), `CODEOWNERS`, `quest.toml`, breaking titles (`!:` / `!(scope):`), and destructive SQL statements (`DROP TABLE`, `DROP COLUMN`, `TRUNCATE`) in added migration diffs.
  - Wire `--no-land` onto `quest ready` (`packages/cli/src/commands/pr.ts`) and make `quest ready` idempotent on an already-ready PR (so `/quest-review` step 5 always runs `quest ready` after full local checks, `## Review` updates, and hold release — avoiding premature landing or self-hold refusal inside `quest review`). After readying and releasing the hold, evaluate `cli_auto_enqueue`; if eligible, invoke `land()` (`packages/cli/src/pr/hold.ts:259`) with the pinned head SHA and print the receipt; if ineligible, print a one-line skip reason and exit 0.
- **Skills & docs (`packages/cli/assets/AGENTS.md`, `packages/cli/assets/skills/{plan,import,review,merge,run}.md`, `docs/pull-requests.md`)**:
  - Document `[repo] auto_merge = false`, add-only `## Waiting`-gated planning auto-merge, `quest-park/*` landing, and `quest ready` CLI auto-enqueue (`--no-land` opt-out).
- **Tests**:
  - Add unit tests in `packages/cli/test/next.test.ts` covering add-only planning PRs (`## Waiting` vs explicit `Maintainer:`/`Triage:` picks vs unpicked ready quests vs modified/deleted existing quests) and same-repo `quest-park/*` PRs.
  - Add unit tests in `packages/cli/test/` covering `cli_auto_enqueue` (clean quest PR enqueues even with pending required checks, `runsFromCheckout`/`runsFromHead` skips with `OWN_MERGE`, missing or triggered `ask_first` attestation skips, `CODEOWNERS`/`quest.toml`/`PROTECTED`/destructive migration/`!` title skips, `[repo] auto_merge = false` skips, ungated base with pending non-required check skips, `--no-land` skips, and `quest ready` works idempotently on already-ready PRs and exits 0 when ineligible).

## Related

- [Unify PR landability evaluation into one pure policy in core](/quest/m1/cli-redesign/pr-policy-evaluator.md) - unifies `cli_auto_enqueue` alongside `auto_land` in `evaluatePr(facts, mode)`
- [Consolidate PR lifecycle under quest pr with session-bound holds](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md) - moves `quest ready` / `quest merge` to `quest pr ready` / `quest pr land`
- [Retire quest implementer, relax question hooks, and guard CLI/doc and issue drift](/quest/m1/cli-hooks-drift-and-orphan-guards.md) - sibling mechanical `merge-pick` prompt cleanup

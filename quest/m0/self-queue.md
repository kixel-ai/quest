# [M] Land kixel.quest's own PRs through its queue

## Goal

the Worker's `main` lands through Kixel Quest's own queue: `quest merge` and a merge card pick a reviewed head that is only behind main, and the queue builds it squashed onto the current main and lands that, so no PR merges main, reruns its checks, or renumbers a migration because another PR landed first.
An admin can still merge a fix past the queue when a deploy broke it.

## Plan

Planned 2026-11-24 (agent, `/quest-plan`, maintainer away; every choice below is the agent's, for review).
A `/quest-run` on this repository spent most of a night merging main into each picked PR, checking its review record, rerunning `check`, and renumbering migrations (the earlier change, the earlier change, the earlier change, the earlier change, the earlier change, the earlier change, the earlier change): each landing put every other pick behind again.
The maintainer approved landing a head that is only behind by testing it merged onto the current base, as GitHub's merge queue does.

Why it refused: `main`'s rulesets have no merge queue and no `quest land` check (they required only `check`, which the earlier change retires, leaving the `.githooks/pre-push` the earlier change commits to run `just ci` until this queue is live), so `quest merge` takes its ungated path. There GitHub's auto-merge lands the head with no build of the merged tree, so `quest merge` refuses a head that does not contain main ([kixel-ai/quest#253](https://github.com/kixel-ai/quest/pull/253)).
The queue already does what is missing: it squashes picks onto the current base on `quest-queue/main/candidate`, and `.github/workflows/check.yml` already builds those pushes. It serves a base whose rulesets require `quest land` beside another check and let the kixel-quest App (installed on every kixel-ai repository) bypass each ruleset that refuses a direct push. No repository's rulesets let the App bypass them today, so this one is the queue's first.

Decisions:

- ✅ Kixel Quest's own queue (rejected: GitHub's merge queue, which a private repository on GitHub Team cannot have; moq-bot's `quest land watch` queue, which builds one PR at a time and retires as repositories move here; `quest merge` merging main into the head and rerunning `check` itself, which keeps one run per pick per landing; GitHub's "require branches to be up to date", the same cost).
- ✅ The rulesets come from `repo-settings`, as every kixel-ai repository's do (rejected: editing this repository's rulesets by hand, which `repo-settings check` reports as drift). See Waiting.
- ✅ When a deploy that succeeded breaks the queue, an admin merges the fix past it through the rulesets' existing admin bypass; say so in the README (rejected: keeping this repository off its own queue because it hosts it; a second gate as fallback). A failed deploy leaves the old Worker serving, as `migrations/AGENTS.md` already requires.
- ✅ Migration numbers need no rule or check: wrangler applies and records migrations by file name, so two PRs that each add a `0025_*.sql` deploy and test fine, as main's `0025_overview.sql` will beside open #114's `0025_raw.sql`, #128's `0025_merge_cards.sql`, and #133's `0025_closed_merges.sql`. #130's renumber (`3ff26a11f`) was voluntary. Add one line to `migrations/AGENTS.md`: a number another migration shares is fine, so keep a migration's name once written (rejected: a check that a PR's migrations sort after its base's, which brings back a merge and rerun per landing; timestamp names, which prevent collisions that do no harm). One hazard is accepted as rare: tests apply every migration by name on a fresh D1, while production applies a landing's new ones after those already applied, so two concurrent migrations that do not commute pass `check` and then either fail the deploy, loudly, with the old Worker still serving, or both apply and leave production's data different from the tested order's, silently; both outcomes are accepted, since each migration is reviewed against main's schema and a non-commuting pair in flight at once is rare.
- ✅ m0 (rejected: m1): m0's Goal lands PRs through this queue, and the refusal cost a night of agent time.

Once the queue gates main, delete `.githooks/pre-push` and `check.yml`'s `pull_request` trigger for `quest-bump` (which keeps `quest land watch`'s bumps landing while pull requests run no other CI), since the queue runs `just ci` on each candidate and `repo-settings check` reports a hook that duplicates it.

Validate on this repository once the rulesets apply: two picks behind main land in one candidate with no base merge, and main's tip is the tested candidate; a pick that breaks `check` in the candidate is dropped with the check named; the landing's deploy runs, and the queue serves the next pick under the new Worker.
Fix in this quest's PR what that first production run finds.

## Waiting

- Host configuration: `repo-settings` gives the Worker a ruleset requiring `quest land` and `check` with the kixel-quest App as an `always` bypass actor, since every repository lands through the kixel.quest merge queue (maintainer, 2026-11-27); the queue reads `check` only on its candidate, since pull requests run none, and once it is live this repository deletes its `.githooks/pre-push`. To plan there with `/quest-plan`, from this quest's planning PR. Check that `repo-settings check` passes and that `gh api repos/the Worker/rules/branches/main` lists `quest land`.

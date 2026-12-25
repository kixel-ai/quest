# Raise the decision, merge, and review bar

Status: Partly superseded

Superseded by:

- [Retire the review courtroom, `quest advise`, and the Neon reviewer](2026-12-24-retire-review-courtroom.md)

## Record

Amended 2026-11-28 (maintainer, `/quest-plan` raising the bar): ✅ Raise the
decision and review bar across `quest` and `kixel.quest`: delete `afk merge`
and stop `/quest-afk` from taking unilateral decisions or merges (amended 2026-12-08: interactive `/quest-run` auto-merges clean write-access PRs outside its `Ask first` exclusions—which keep standalone `quest-plan/*` and (amended 2026-12-10) all `quest-import/*` PRs prompted, while minor `Agent:` choices on normal PRs stay in PR `## Decisions` without blocking auto-merge—and `/quest-afk` queues all prompts while continuing those auto-merges for a `/quest-run` the user started; amended 2026-12-13 in [kixel-ai/quest#1996](https://github.com/kixel-ai/quest/pull/1996): `/quest-afk` defaults to making decisions automatically across `/quest-run`, `/quest-yolo`, and `/quest-import`, recording each in the PR's `## Decisions`, auto-merging confident reversible `AFK:` PRs within the `Merge picks` rules, resolving a review `next decide` lock (once until the user's next unlock) by applying the ruling or a `--new` redesign under a one-shot `QUEST_AFK_UNLOCK=1`, and holding PRs with `AFK (unsure)` entries ready (refused by `quest merge --land`) for the new `/quest-back` skill to relitigate, while keeping `--accept`, PR closes, doubtful issue closes, external comments, untrusted contributor PRs, releases, teammates' stale claims, and human-only actions as hard gates (rejected: auto-merging uncertain AFK PRs and reverting later; holding every AFK-decided PR; AFK setting `QUEST_USER_ASKED=1` or running `--accept`; prose-only merge holds)); amended 2026-12-18 (maintainer, direct request): narrow `Ask first` to irreversible/high-blast-radius changes (releases, destructive prod data/schema changes, trust-boundary widenings like `CODEOWNERS`/weaker merge gates/workflow write permissions or secrets), dramatic direction changes (overriding a settled plan/goal, major API/wire/architecture pivots, untracked feature/API PRs), non-bot external PRs, and hard stops (spend caps, advisor `drop`, disputed `Security pass:`, Round 5+ locks, open `## Waiting`/`AFK (unsure)`/findings); auto-merge clean write-access and reviewed `security-pass exempt` bot PRs, routine `.github/`/`AGENTS.md`/`SKILL.md` edits, settled `quest-plan/*`/`quest-import/*` PRs (keepers picked per Settle with no open/`Agent:`/`AFK (unsure)` decisions), non-empty already-settled `decisions pending` statuses on writer PRs, and validation caveats; and drop the fixed 2-round standing-pick repair/requeue cap, stopping only when the same failure repeats twice without new understanding, `spend ... exceeded` hits, or a repair hits `Ask first` or a review lock; amended 2026-12-20 (maintainer, direct request): remove PR spend caps, `Spend approved:` overrides, and the `spend ... exceeded` hard stop from Quest in favor of `kixel.quest` visibility and automated `/api/health` anomaly alerts (`spendAnomaly`, `escapeRate`, `runawaySessions`; `modelThroughput` left with the turn timings it read, amended 2026-12-25 on an advisor ruling in [PR #2497](https://github.com/kixel-ai/quest/pull/2497))); block
consequential choices in `## Waiting` and surface all minor local choices
inline at merge pick with no numeric caps (landed; amended 2026-12-06 to keep minor choices in PR `## Decisions` and show a summary and review results at the pick);
make writers adversarial in review and replace the fixed round-3 cap with
cross-session score-progress (a round with no open findings passes at any score,
while a seat with open findings and `score <= prev` stalls, as settled 2026-12-10 in
[cross-host review stalls](https://github.com/kixel-ai/quest/pull/2057); amended
2026-12-21 so a PR's third run with open findings also calls the advisor), dropping the second-seat ablation (deleted 2026-12-10);
make `quest advise` strictly manual and offer `/quest-advice` in decision/pick
prompts (landed); and consolidate all new
calibration wire shapes into one schema PR ([kixel-ai/quest#1006](https://github.com/kixel-ai/quest/pull/1006))
so Kixel Quest pins once before ingesting structured decision/agreement telemetry
(unasked decisions, dispute rulings, now ClickHouse `v_dispute_rulings`).

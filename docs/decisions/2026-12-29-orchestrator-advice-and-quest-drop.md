# Settle orchestrator decisions with advice, and hold quest drops for a person

Status: Current

Supersedes:

- [Raise the decision, merge, and review bar](2026-11-28-decision-and-review-bar.md)

## Record

Decided 2026-12-29 (maintainer, transcript audit and [PR #2948](https://github.com/kixel-ai/quest/pull/2948)): ✅ Put the best long-term direction above all else in the shipped context and review rules. Where a base sets `[repo] decisions = "orchestrator"`, its coordinator settles consequential choices with `quest models <size> --role advice` (never Codex/Astra) and records them as `Orchestrator:` instead of asking.

The maintainer still decides irreversible operations (releases, destructive production data or schema changes), trust boundaries, agent rules and skills, external contributors, rejected plans, dropped quests, abandoned PRs, and any plan that may not be the best long-term direction. `irreversible` and `destructive_migration` therefore hold on orchestrator bases too, which they did not before.

✅ Enforce the quest part mechanically as `quest_drop`, in `quest next`, `quest pr ready`, `quest pr land`, `quest-land`, and `quest review accept --orchestrator`, on every base. [Dropped quests](/docs/pull-requests/own.md#dropped-quests) gives the rule. It narrows the 2026-12-18 clause that auto-merged clean writer PRs, so no agent drops a quest unasked. It judges paths alone, so it fails closed: a claim that only deletes its quest counts as abandoned, even when the work turned out to be done already, and costs one pick.

✅ Keep `kixel-ai/quest` on `decisions = "maintainer"` until the files that define these gates are themselves `agent_rules`, since an orchestrator could otherwise loosen its own limits unasked. This prerequisite is met by this quest, which protects the extracted gate and hook policy modules and mechanically holds `[repo] decisions` edits. PR #3001 can therefore switch `kixel-ai/quest` to `decisions = "orchestrator"` once it lands.

Rejected: enabling orchestrator decisions here at once; exempting every `quest/*` claim from `quest_drop`, since abandoning a claim reuses its open PR; letting any added quest excuse every drop beside it; leaving drops to prose rules alone.

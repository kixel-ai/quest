# [M] Experiments read themselves out as inbox prompts

## Goal

When an A/B arm or a shadow-seat comparison reaches the sample it needs, or shows a significant difference sooner, the Worker puts one decision prompt in the maintainer's inbox with the tally, the routing chart, and a recommendation: keep, switch, or end the arm.
The answer is recorded with its tally, and a change to `quest`'s shipped routing is opened as a quest in kixel-ai/quest.
A model newer than one the routing pins, or a fall-through rate that has outgrown its arm, prompts the same way.
XL arms are too rare to wait for their sample, so each XL arm's counts go in the [daily digest](/quest/m1/digest.md) and on the routing view as they accrue, as the routing evidence reported them.

## Plan

Decided in the [epic](/quest/m0/insight/README.md): ✅ mechanical inbox prompts (rejected: a recurring agent quest; the view only). This replaces kixel-ai/quest's hand-run [routing evidence](https://github.com/kixel-ai/quest/blob/main/quest/m0/routing-evidence/README.md) readout (next due 2026-12-01) and [model check](https://github.com/kixel-ai/quest/blob/main/quest/m1/model-check.md), whose tallies and charts this replaces. The model check also runs `just review-sandbox` with the installed CLIs each milestone and bumps stale model ids; those stay in kixel-ai/quest, so the model check is trimmed to them rather than deleted.

- Carry their rules: a writer arm decides on first-round findings at 0.25 per PR, except the arms the [routing view](/quest/m0/insight/routing-view.md) names as deciding on 7-day escapes (decided 2026-11-28), whose prompts wait for each PR's 7 days and carry kixel-ai/quest's sample sizes: about 900 PRs per arm for the second-seat ablation and 685 for the M writer A/B; a shadow pair on findings only one seat raised; report each Fable arm's fall-throughs, and recommend running a quarter of L on Fable once they exceed a fifth of its quests.
- Each prompt reads only stored numbers and links the routing view, so the prompt and the page always agree.
- The [level escalation A/B](https://github.com/kixel-ai/quest/blob/main/quest/m0/rung-escalation-ab.md) prompts by its own rule, as the routing view names it, never on first-round findings or escapes alone, and its chart shows the same.
- The 25% first-model skips are no arm and prompt nothing of their own; the per-model cells they fill read out like any other, as the [routing view](/quest/m0/insight/routing-view.md) decided on 2026-11-28.
- Detect newer models from each harness's model list as the hosts report it, never from a hand-kept table.
- An unanswered prompt is not re-sent; the digest counts it as waiting. Its tally and recommendation are recomputed whenever its arms' counted escapes change, such as an open fix closing unreplaced, so it never disagrees with the routing view. A refresh reapplies the sample and significance criteria, withdrawing a prompt that no longer qualifies until it does again, and each answer carries the prompt revision its page showed, checked atomically when it is recorded, so an answer to a superseded tally is refused and the current one shown.

Tests: with seeded rows, an arm that reaches its sample sends one prompt and not a second; a significant early difference sends one sooner; answering opens the quest in kixel-ai/quest with the tally; a cell below its sample sends nothing; and a counted fix closing unreplaced updates an unanswered prompt's tally, or withdraws it when it no longer qualifies; an answer from a superseded revision is refused.

## Required

- [Routing view](/quest/m0/insight/routing-view.md) - the numbers and charts each prompt carries

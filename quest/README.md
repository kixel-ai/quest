# Quests

## Goal

Make Quest the public binary through which any repository and user plan and
coordinate work through versioned Markdown, posting every session's
telemetry to kixel.quest.

Non-goals: storage, dashboards, and the merge queue, which
kixel-ai/kixel.quest owns; repository- or user-level model settings.

## Plan

Decided 2026-11-23 (maintainer, `/quest-run`): "please stop doing evals",
"we don't want to waste tokens on throw-away reviews/code". ✅ Delete
`quest eval` and every quest step that runs it (rejected: keep the command
and drop only the quests' eval steps; drop only `AGENTS.md`'s eval rule).
Reviewer routing is judged from real PRs instead: `quest usage`'s per-reviewer
findings, share fixed, and cost, and the `## Caused by` escapes it lists
against each culprit's reviewers. Amended 2026-11-28 (maintainer, `/quest-plan`
raising the bar): the `advise-replay.md` exception is deleted; instead, manual
[post-hoc frontier PR audits](/quest/m0/audit-pr.md) rate real merged PRs'
plans, decisions, and findings 0–10 as live production metrics (not synthetic
evals).

Decided 2026-11-22 (maintainer, `/quest-plan` in
[kixel-ai/kixel.quest#104](https://github.com/kixel-ai/kixel.quest/pull/104)),
reversing both decisions below on where tooling lives: ✅ "`quest` is public.
… quest is the public binary that contributors and maintainers run that
posts metrics to kixel.quest, which is a public website and dashboard. We're
focusing on metrics first but the idea is to move spawning/workers/etc to
kixel.quest eventually" (rejected: a `kixel-quest` binary; a generic Quest
with no kixel.quest references). `records`, `eval`, `agent`, `worktree`,
`gate`, and model routing stay here, and [telemetry](/quest/m0/telemetry/README.md)
plans the posts. ✅ "Leave quest public and don't make it too extensible.
Like we should just ship the allowed models per effort level; don't fuck
around with letting repos configure any special settings": Quest ships one
order of models and efforts per quest size and nobody configures it. Claude,
Codex, then Gemini write; Codex, Gemini, then Claude review; "T-shirt size
determines model/effort, while risk determines number of reviewers"
(rejected: a user ranking within shipped lists, which deletes
`quest/m1/model-config.md`; lists per reasoning effort; Claude-only
writers). Amended 2026-11-23 (maintainer, `/quest-run` on
[kixel-ai/quest#831](https://github.com/kixel-ai/quest/pull/831#issuecomment-7111249892)):
reviewers draw from cross-vendor rungs each round instead of a fixed order.
Superseded 2026-11-25 (maintainer, on the audit of 2026-11-24's sessions,
which spent 62% on review and its rework): the risk tier seats no reviewer
when low, Sol when medium, and Sol and Opus when high, each at its size's
effort; Opus writes every size above XS, S's Sonnet arm aside while the
writer A/B runs; and no rung, shadow, or vendor
quorum runs. A high head waits for both: while either cannot run, its round
fails as an outage (rejected: review with the one left). Excepted 2026-11-28
(maintainer, `/quest-plan`): half of level `M`–`L` PRs run Sol alone while the
[second-seat ablation](/quest/m0/second-seat-ablation.md) measures what the
second seat buys (parked later on 2026-11-28 while raising the review bar:
"never lower rungs").
Narrowed 2026-11-25 (maintainer, closing
[kixel-ai/quest#898](https://github.com/kixel-ai/quest/pull/898) and
[kixel-ai/quest#891](https://github.com/kixel-ai/quest/pull/891)): ✅ "keep it
simple. Claude writes, codex+claude reviews" (rejected: Codex, then Gemini, as
fallback writers; Gemini as an opt-in reviewer). Quest runs no Antigravity.
Amended 2026-11-26 (maintainer, `/quest-plan`): ✅ Routine writes stay on Claude
and routine reviews stay on Codex+Claude, while read-only `quest advise`
runs (`gemini-4-neon` via `agy` → `gpt-6.2-astra` via
`codex` → `claude-fable-5-2` via `claude`) for stuck agents, and
the routine advisor A/B ([kixel-ai/quest#934](https://github.com/kixel-ai/quest/pull/934)) runs Claude `--advisor` writer
A/B arms across `XS`–`XL` (rejected: `opencode` for Neon; T3-only advisor;
skipping routine `--advisor` arms).
Amended 2026-11-27 (maintainer, `/quest-plan`): ✅ Replace the `0/1/2` flat
risk-tier seating with one 7-rung `(size + risk)` reviewer ladder
(`XS=1`…`XL=5`, `low=-1`, `medium=0`, `high=+1` → rungs `0`–`6`) so every
`low` PR gets Sol (dropping `passed with no local reviewer`), `sol("low")` is
retired, and rungs `5`–`6` (`L high`, `XL med`, `XL high`) add `gemini-4-neon`
via `agy` as a 3rd reviewer reusing `quest advise`'s
read-only `agy` runner (rejected: a 15-cell 2D matrix; clamping `low`/`high`
seats; keeping `low` unreviewed; 2 reviewers max without Neon). Replaced 2026-11-28 (maintainer, `/quest-run`) by review levels `XXS`–`XXL` with cross-vendor fallthrough and a 25% first-model skip, in [kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999); posting their [levels](/quest/m0/review-third-seat.md) remains.
Amended 2026-11-28 (maintainer, `/quest-plan` raising the bar): ✅ Raise the
decision and review bar across `quest` and `kixel.quest`: delete `afk merge`
and stop `/quest-afk` from taking unilateral decisions or merges; block
consequential choices in `## Waiting` and surface all minor local choices
inline at merge pick with no numeric caps (landed);
make writers adversarial in review and replace the fixed round-3 cap with
cross-session score-progress (judged strictly by review score, never findings
count: `>= 9/10` requires zero open `high`/`medium` findings in the verdict
parser, and one lowest-effort review round on the nit fixes completes review,
leaving the PR ready for `/quest-merge`, while any seat below `9/10` with `score <= prev` or keeping a
refuted finding open stalls) and unresolved-dispute stalling
that steps up `+1` level (ceiling `XXL`, never lowering a PR's level mid-PR,
parking [second-seat ablation](/quest/m0/second-seat-ablation.md))
([stall detection and level step-up](/quest/m0/advise-stop.md), [level escalation A/B](/quest/m0/rung-escalation-ab.md));
make `quest advise` strictly manual and offer `/quest-advise` in decision/pick
prompts ([manual quest advise](/quest/m0/advise.md)); and consolidate all new
calibration wire shapes into one schema PR ([kixel-ai/quest#1006](https://github.com/kixel-ai/quest/pull/1006))
so Kixel Quest pins once before ingesting structured decision/agreement telemetry
([decision telemetry](/quest/m0/telemetry/decisions.md)) and manual post-hoc 0–10
frontier PR audits ([audit-pr](/quest/m0/audit-pr.md), plus a 14-day
[historical Astra ranking and backfill](/quest/m0/audit-pr-backfill.md)).
Amended 2026-11-28 (maintainer, `/quest-run`), replacing the 7-rung ladder
above, the 2026-11-25 rule that a head fails as an outage while either of
its seats cannot run, and the 2026-11-25 and 2026-11-26 writer and advisor
orders: ✅ A PR's
review level is its size, one step down for low risk, one up for high risk,
and one up for a stall, at most `XXL`; `XXS` and `XXL` only come from those
steps. A stall after that step, or any stall at `XXL`, hands the PR back to
the maintainer with `/quest-advise` offered, until the level-escalation A/B
shows climbing further pays. Neon and Fable run at the same effort, every Codex model one step
higher, and Neon and Fable never at low. Codex leads reviews (Grok first at `XXS`) and audits, Neon
then Fable advice, and Claude writing; every ladder's fallbacks are a plain
priority order, with models from a vendor the level already seats last on the
list rather than behind a condition. Each ladder fills
its seats from the models that can run, records each skip, and fails as an
outage only when fewer can run than the level has seats, except that a
writer at its usage limit waits; 25% of PRs skip each ladder's first model, drawn once per PR
from a hash only to give the other models samples, and readouts attribute each result to the model and effort that ran, so no arm field goes on the wire. Review levels, as seats then fallbacks in order: `XXS` Grok
`grok-4.7` `medium`, then Sol `medium`, then Opus `medium` (Grok's small
yearly allowance falling through to Sol at its usage limit); `XS` Sol `high`, then Opus `medium`; `S` Sol
`xhigh`, then Opus `high`; `M` Sol `xhigh` + Opus `medium`, then Neon
`medium`; `L` Sol `xhigh` + Opus `high`, then Neon `high`; `XL` Astra `high` +
Opus `high` + Neon `medium`, then Sol `xhigh`, then Fable
`medium`; and `XXL`, the ceiling, Astra `xhigh` + Fable
`high` + Neon `high`, then Sol `xhigh`, then Opus `xhigh`
([review levels](/quest/m0/review-third-seat.md)); advice runs Neon, then
Fable, then Astra ([manual quest advise](/quest/m0/advise.md)); audits run
Astra `high`, then Neon, then Fable ([audit-pr](/quest/m0/audit-pr.md)); and
Opus or Sonnet writes, with Sol only where Claude can't run or the skip picks
it ([kixel-ai/quest#1012](https://github.com/kixel-ai/quest/pull/1012)) (rejected: the 0–6 rung
numbering; stepping up on every stall until `XXL`; fallbacks gated on which
vendors are missing; Grok at `XS` or as an `XS` writer; waiting on usage limits
for reviews, advice, and audits; Sol-first or Claude-only writers; a
separate `ADVICE.md` config; a skip-arm wire field).

Decided 2026-11-21 (maintainer, `/quest-plan` in
[kixel-ai/kixel.quest#85](https://github.com/kixel-ai/kixel.quest/pull/85)),
reversing the 2026-11-13 decision below: kixel-ai/quest stays a clean,
generic public tool, keeping the quest-tree contract, the GitHub PR
workflow, a forge read client at a configurable URL, and harness-agnostic
skills with no kixel.quest references (rejected: GitHub-only with no
configurable forge URL; stripping the GitHub PR commands). `records`,
breakage, `eval`, risk tiers and guardrails, `agent`, `worktree`, `gate`,
model routing, and `land` move to kixel.quest, and review pairing, model
rankings, and local hooks to dotfiles.

Amended 2026-11-22 (maintainer, in the session that planned
[kixel-ai/quest#826](https://github.com/kixel-ai/quest/pull/826)): model
routing splits rather than moving out. ✅ For each quest size, Quest lists
the writer and reviewer models it accepts, each at a minimum effort, and
the user's config ranks and picks among them, Quest refusing a model off
the list (rejected: lists per reasoning effort, with sizes mapped in
config, which lets a weak model take an XL quest; moving routing out
entirely). The size tables in `src/cli/models.ts` and the writer A/B arms
become the maintainer's config.

Decided 2026-11-13 (user, /quest-plan, unprompted, while planning
[the benchmark](/quest/m0/benchmark/README.md)): "I'm fine dropping quest
as a generic solution for now. The binary needs to runnable by
contributors, but it's a non-goal to have them use their own (non-fork)
repos". The Goal read "a reusable way to plan and coordinate repository
work... with a reversible adoption path" until then. m1's public-release
quests predate this, so [this tree's first `tree` audit](/quest/m1/audit-tree.md)
checks them first.

`m0` is adoption on moq-dev's and kixel-ai's own repositories, `m1` the public release,
and `m2` later work. Add later horizons when concrete work warrants them,
keeping milestone numbers stable as earlier milestones complete.

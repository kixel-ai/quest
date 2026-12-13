# Quest

## Goal

Quest is a public CLI for planning and coordinating repository work through
versioned Markdown. The same workspace contains the self-hosted `kixel.quest`
ClickHouse visibility and metrics server (quests, milestones, cost, model/review
quality, escaped bugs, CI health, and host/quota telemetry) and a tiny stateless
Cloudflare Worker for shared Backblaze B2 build caches (`nix.kixel.quest`, `mbx`,
`tasks`). GitHub remains the forge, T3Code + skills run agents, and the merge
queue runs on the self-hosted CI/land host via `quest land`.

## Plan

Decided 2026-11-23 (maintainer, `/quest-run`): "please stop doing evals",
"we don't want to waste tokens on throw-away reviews/code". ✅ Delete
`quest eval` and every quest step that runs it (rejected: keep the command
and drop only the quests' eval steps; drop only `AGENTS.md`'s eval rule).
Reviewer routing is judged from real PRs instead: `quest usage`'s per-reviewer
findings, share fixed, and cost, and the `## Caused by` escapes it lists
against each culprit's reviewers. On 2026-11-29 the maintainer dropped the broad PR audit and historical backfill. Future audits will be scoped from the review metrics.

Decided 2026-11-22 (maintainer, `/quest-plan` in
the earlier change),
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
Codex, then Gemini write; Codex, Gemini, then Claude review; "T-shirt size determines model/effort, while risk determines number of reviewers" (amended 2026-12-10 below: risk tiers deleted)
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
fails as an outage (rejected: review with the one left). The 2026-11-28
second-seat ablation on level `M`–`L` was parked the same day while raising the
review bar ("never lower rungs"), superseded by two cross-family seats on
2026-12-05, and deleted 2026-12-10 when `## Parked` was removed.
Narrowed 2026-11-25 (maintainer, closing
[kixel-ai/quest#898](https://github.com/kixel-ai/quest/pull/898) and
[kixel-ai/quest#891](https://github.com/kixel-ai/quest/pull/891)): ✅ "keep it
simple. Claude writes, codex+claude reviews" (rejected: Codex, then Gemini, as
fallback writers; Gemini as an opt-in reviewer). Quest runs no Antigravity (superseded by the 2026-11-26, 2026-12-06, and 2026-12-07 amendments below).
Amended 2026-12-06 (maintainer, [kixel-ai/quest#1458](https://github.com/kixel-ai/quest/pull/1458)): ✅ `/quest-run` delegates read-only untagged-issue triage and `quest-import/*` planning PRs to `gemini-4-neon` (high; superseded 2026-12-10 by [separate-quest-import-loop.md](/quest/m1/separate-quest-import-loop.md): `/quest-run` no longer triages or lists issues) via T3 `delegate_task` on Antigravity (falling back to inline triage / `quest models <size>`); routine quest starts, iterates, and reviews remain on `quest models <size>` and Codex+Claude. Extended 2026-12-06 (maintainer, [kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526)): ✅ Add model roles (`code`, `review`, `advice`) and optional `## Role` on quests; `## Audit` quests default to `advice` (`Neon -> Fable -> Astra`, via `delegate_task` or `quest agent --harness agy`; superseded 2026-12-10: shipped audits deleted), `quest models --role advice` drives triage/import and `advice` quests, and the 25% first-model skips on `WRITERS` and `ADVICE` are removed (keeping `m-writer-effort` and `reviewShift`).
Amended 2026-11-26 (maintainer, `/quest-plan`): ✅ Routine writes stay on Claude
and routine reviews stay on Codex+Claude, while read-only `quest advise`
runs (`gemini-4-neon` via `agy` → `gpt-6.2-astra` via
`codex` → `claude-fable-5-2` via `claude`) for stuck agents, and
the routine advisor A/B ([kixel-ai/quest#934](https://github.com/kixel-ai/quest/pull/934)) runs Claude `--advisor` writer
A/B arms across `XS`–`XL` (rejected: `opencode` for Neon; T3-only advisor;
skipping routine `--advisor` arms). Ended 2026-11-29 (maintainer): dropped the
`advisor-2026-11` writer A/B and `quest agent --advisor` (unsupported by T3
`delegate_task` and Claude native subagents, and worse on cost/hand-backs/review
sessions across 169 PRs in six repos), preferring T3 `delegate_task` for
background worktree workers.
Amended 2026-11-27 (maintainer, `/quest-plan`): ✅ Replace the `0/1/2` flat
risk-tier seating with one 7-rung `(size + risk)` reviewer ladder
(`XS=1`…`XL=5`, `low=-1`, `medium=0`, `high=+1` → rungs `0`–`6`) so every
`low` PR gets Sol (dropping `passed with no local reviewer`), `sol("low")` is
retired, and rungs `5`–`6` (`L high`, `XL med`, `XL high`) add `gemini-4-neon`
via `agy` as a 3rd reviewer reusing `quest advise`'s
read-only `agy` runner (rejected: a 15-cell 2D matrix; clamping `low`/`high`
seats; keeping `low` unreviewed; 2 reviewers max without Neon). Replaced 2026-11-28 (maintainer, `/quest-run`) by review levels `XXS`–`XXL` with cross-vendor fallthrough and a 25% first-model skip, in [kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999).
Amended 2026-11-28 (maintainer, `/quest-plan` raising the bar): ✅ Raise the
decision and review bar across `quest` and `kixel.quest`: delete `afk merge`
and stop `/quest-afk` from taking unilateral decisions or merges (amended 2026-12-08: interactive `/quest-run` auto-merges clean write-access PRs outside its `Ask first` exclusions—which keep standalone `quest-plan/*` and (amended 2026-12-10) all `quest-import/*` PRs prompted, while minor `Agent:` choices on normal PRs stay in PR `## Decisions` without blocking auto-merge—and `/quest-afk` queues all prompts while continuing those auto-merges for a `/quest-run` the user started); block
consequential choices in `## Waiting` and surface all minor local choices
inline at merge pick with no numeric caps (landed; amended 2026-12-06 to keep minor choices in PR `## Decisions` and show a summary and review results at the pick);
make writers adversarial in review and replace the fixed round-3 cap with
cross-session score-progress (judged strictly by review score, never findings
count: `>= 9/10` requires zero open `high`/`medium` findings in the verdict
parser, and one lowest-effort review round on the nit fixes completes review,
leaving the PR ready for `/quest-merge`, while any seat below `9/10` with `score <= prev` stalls; amended 2026-12-10 in [review-cross-host-stalls.md](/quest/m1/review-cross-host-stalls.md) to drop the nit-fix round and keep 0-open-finding rounds passing regardless of score, splitting dispute/body/notes posting into [post-review-disputes.md](/quest/m0/telemetry/post-review-disputes.md)), dropping the second-seat ablation (deleted 2026-12-10);
make `quest advise` strictly manual and offer `/quest-advice` in decision/pick
prompts (landed); and consolidate all new
calibration wire shapes into one schema PR ([kixel-ai/quest#1006](https://github.com/kixel-ai/quest/pull/1006))
so Kixel Quest pins once before ingesting structured decision/agreement telemetry
(unasked decisions, [dispute rulings](/quest/m0/telemetry/dispute-rulings.md)).
Amended 2026-11-28 (maintainer, `/quest-run`), replacing the 7-rung ladder
above, the 2026-11-25 rule that a head fails as an outage while either of
its seats cannot run, and the 2026-11-25 and 2026-11-26 writer and advisor
orders: ✅ A PR's
review level is its size, one step down for low risk, one up for high risk (amended 2026-12-10 below: risk-tier shifting deleted),
and one up for a stall (amended 2026-12-05: stall step-up removed; `±1` rung exploration reaches `XXS` and `XXL`), at most `XXL`. A stall after that step, or any stall at `XXL`, hands the PR back to
the maintainer with `/quest-advice` offered, until the level-escalation A/B
shows climbing further pays (amended 2026-12-05: replaced by Round 2+ cross-check/tiebreaker and A/B deleted). Neon and Fable run at the same effort, every Codex model one step
higher, and Neon and Fable never at low. Codex leads reviews, Neon
then Fable advice, and Claude writing; every ladder's fallbacks are a plain
priority order, with models from a vendor the level already seats last on the
list rather than behind a condition. Each ladder fills
its seats from the models that can run, records each skip, and fails as an
outage only when fewer can run than the level has seats, except that a
writer at its usage limit waits (amended 2026-12-03: a writer at its usage limit hands its quest or PR to the next writer, and an armed PR counts in its arm whoever continues it, [kixel-ai/quest#1310](https://github.com/kixel-ai/quest/pull/1310)); 25% of PRs skip each ladder's first model (amended 2026-12-05: replaced on `REVIEWS` by symmetric `25% -1 / 25% +1 / 50% nominal` rung exploration; amended 2026-12-06: removed on `WRITERS` and `ADVICE`, [kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526)), drawn once per PR
from a hash only to give the other models samples, and readouts attribute each result to the model and effort that ran, so no arm field goes on the wire. Review levels, as seats then fallbacks in order (amended 2026-12-05 below: 2 cross-family seats on every level `XXS`–`XXL` with zero fallback): `XXS` Sol `medium`, then
Opus `medium` (amended 2026-12-03: Grok dropped from the ladder and its reviewer removed); `XS` Sol `high`, then Opus `medium`; `S` Sol
`xhigh`, then Opus `high`; `M` Sol `xhigh` + Opus `medium`; `L` Sol `xhigh` + Opus `high`; `XL` Astra `high` +
Opus `xhigh`; and `XXL`, the ceiling, Astra `xhigh` + Opus `xhigh` (amended 2026-12-03: Neon and Fable dropped
from every review level and no level from `M` up falls back, keeping Neon's usage for the maintainer, since Neon raised few valid findings the
other seats missed and Fable fewer than Opus at several times the cost; amended 2026-12-04: Sol's third seat dropped from `XL` and `XXL`, capping every level at two seats, and Round 2+ runs in fresh scoped CLI sessions);
advice runs Neon, then
Fable, then Astra (amended 2026-12-11 below: Astra 6.3 ahead of Fable; landed in `packages/cli/src/models.ts`); and
Opus or Sonnet writes, with Sol only where Claude can't run or the skip picks
it ([kixel-ai/quest#1012](https://github.com/kixel-ai/quest/pull/1012); amended 2026-12-07 below to pilot Neon high ahead of Sol on `L` and `XL`) (rejected: the 0–6 rung
numbering; stepping up on every stall until `XXL`; fallbacks gated on which
vendors are missing; Grok at `XS` or as an `XS` writer; waiting on usage limits
for reviews, advice, and audits; Sol-first or Claude-only writers; a
separate `ADVICE.md` config; a skip-arm wire field).
Amended 2026-12-05 (maintainer, `/quest-plan` after the 5-host review and advisor audit; supersedes "never lower rungs" on reviews now that every rung runs two cross-family seats): ✅ Hard-require 2 cross-family review seats (1 Codex + 1 Claude, zero fallback, never mixing Opus+Fable or Sol+Astra, no Neon on reviews) on every level `XXS`–`XXL` (`XXS`: Sol `medium` + Opus `low`; `XS`: Sol `medium` + Opus `medium`; `S`: Sol `high` + Opus `medium`; `M`–`XXL` unchanged) and replace the `REVIEWS` first-model skip with deterministic per-PR `25% -1 / 25% +1 / 50% nominal` rung exploration ([two cross-family seats](https://github.com/kixel-ai/quest/pull/1441)); enforce local checkpoints (any `next decide` hand-back at any round) and `--accept` immediately with `QUEST_USER_ASKED=1` (2-round unlock per authorization on a locked branch, re-locking at Rounds 5, 7, ...); and replace `+1` level step-up arbitration (deleting `quest/m1/rung-escalation-ab.md`) with a Round 2+ anonymized peer cross-check and scoped `Neon -> Fable` tiebreaker (no `Astra`, `high` on `L`–`XXL`, `medium` on `XXS`–`M`, exit 3 outage if neither can run) when seats refute each other, auto-dismissing `medium` non-irreversible findings via same-upload `"refuted"` outcomes while handing `high`, irreversible-loss, and `redesign` flags back to the maintainer under a locked checkpoint ([Round 2+ cross-check and tiebreaker](https://github.com/kixel-ai/quest/pull/1499)) (rejected: keeping `XXS`–`S` or `XXS`–`XS` at 1 seat; seating Sonnet `high`; Round-1 cross-check; Astra on tiebreaker; leaving disputes open without outage; keeping `+1` level step-up and `rung-escalation-ab.md`).
Amended 2026-12-07 (maintainer, after the review-stats audit): ✅ Sol xhigh replaces Astra as the Codex seat on `XL`, and the `XXS` and `XXL` levels are deleted, so review levels are the sizes `XS`..`XL` and the tier and `±1` draw clamp to them (`XL`: Sol xhigh + Opus xhigh; `XS` low-risk PRs review at `XS`, Opus medium). On PRs the `±1` draw sent from nominal `L` up to `XL` or from nominal `XL` down to `L` (2026-12-06 to 12-07, 52 Sol and 32 Astra PRs), Sol xhigh's findings were fixed 1.92 times per PR to Astra high's 1.69, with 0.65 high-severity findings per PR to 0.53, at about 60% of Astra's cost per PR. Escapes were not yet judgeable. Advice keeps Astra as its last fallback (rejected: keeping Astra xhigh on `XXL`; `XXL` identical to `XL`; Sol on advice).
Amended 2026-12-07 (maintainer, [kixel-ai/quest#1650](https://github.com/kixel-ai/quest/pull/1650)): ✅ Pilot Antigravity `gemini-4-neon` high as the backup code writer on `L` and `XL` (`Opus -> Neon high -> Sol xhigh`) with separate deterministic 75/25 A/B cohorts (`l-neon-writer` on `L`, `xl-neon-writer` on `XL`) alongside `m-writer-effort` on `M`; watch shared Antigravity quota with advice and tiebreakers during the pilot (rejected: `XL`-only enrollment, where low volume would starve samples).
Amended 2026-12-09 (maintainer, [kixel-ai/quest#1715](https://github.com/kixel-ai/quest/pull/1715)): ✅ Run the anonymized peer cross-check and scoped `Neon -> Fable` tiebreaker from Round 1, superseding the 2026-12-05 rejection of a Round-1 cross-check, so a disputed finding is ruled in the round that raises it instead of costing the writer a fix-or-refute round first (rejected: keeping Round 1 independent).
Amended 2026-12-09 (maintainer, [kixel-ai/quest#1718](https://github.com/kixel-ai/quest/pull/1718)): ✅ Run pre-start `quest advise --quest <path>` on ready `code` quests in a deterministic 75/25 A/B (`advise: true` in `quest unblocked --json`: 75% of `L`/`XL`, 25% of `M`, 0% of `XS`/`S` and `advice` quests; hashed independently via `plan-advice:<path>`), weaken settled maintainer decisions across `quest advise`, tiebreaker, and `assets/CONTEXT.md` so Neon and agents freely challenge and relitigate them when codebase reality clashes or a meaningfully simpler long-term alternative exists, ship recurring `brainstorm` as a built-in `## Audit` (routes to `advice` = Neon; amended 2026-12-10 below: shipped audits deleted), and default to two-bucket 75/25 A/Bs across Quest experiments (documented in `AGENTS.md`). Backed by a 15-PR `moq-dev/moq` M+ replay eval catching 9/10 painful PRs (including exact mid-PR `quest advise` picks, maintainer reversals, and post-merge escapes) at $1.22 avg on M / $3.62 on L vs $758+ spent on those 10 PRs (rejected: 100% M+ without a control bucket; putting Neon back on routine code review; forcing recursive `quest review` PR loops on non-fork plan refinements).
Amended 2026-12-10 (maintainer, `/quest-import` triage): ✅ Delete `RISK.md`, Haiku's `low`/`medium`/`high` risk classification, `--override <tier>`, and risk-tier review-level shifting ([kixel-ai/quest#1823](https://github.com/kixel-ai/quest/pull/1823), superseding `risk-classifier-value-readout.md` and `posted-override.md`), routing review levels directly from PR `Size` + diff-size escalation while keeping hardcoded `.github/workflows/` and `.github/actions/` protected-path landing/carry/fixer guards and external-contributor security passes; and delete shipped `quest audit`, `## Audit`, `## Skipped audits`, `assets/audits/*`, and generated `## Audit` stubs (delete-shipped-audits.md, superseding `#1781` and the 2026-12-09 built-in `## Audit` brainstorm stub), with downstream repositories removing their obsolete `## Audit` quests explicitly via `quest rm` on upgrade.
Amended 2026-12-11 (maintainer, [kixel-ai/quest#1869](https://github.com/kixel-ai/quest/pull/1869)): ✅ Advice runs `gemini-4-neon` → `gpt-6.3-astra` → `claude-fable-5-2` at unchanged efforts, superseding the 2026-12-07 "Advice keeps Astra as its last fallback"; the tiebreaker stays `Neon -> Fable`, whose Astra rejection measured `gpt-6.2-astra`.
Amended 2026-12-12 (maintainer, [kixel-ai/quest#1908](https://github.com/kixel-ai/quest/pull/1908)): ✅ Recalibrate `WRITERS` and `REVIEWS` for $200/mo subscription costs (`Claude Ultra` 66.07× Opus/Sonnet, `ChatGPT Pro 20x` 45.94× GPT-6.3 Astra vs 19.42× GPT-6.2 Sol, `Google AI Ultra 20x` 48.04× Neon), superseding the 2026-12-07 API-list-price Sol pick: replace `gpt-6.2-sol` with `gpt-6.3-astra` across all `WRITERS` Codex fallbacks (`XS`/`S`: `medium`, `M`/`L`: `high`, `XL`: `xhigh`) and every `REVIEWS` level (`XS`: Astra `low` + Opus `medium`; `S`: Astra `medium` + Opus `medium`; `M`: Astra `medium` + Opus `high`; `L`: Astra `high` + Opus `high`; `XL`: Astra `xhigh` + Opus `xhigh`), directly without a Sol control (`reviewShift` ±1 rung exploration evaluates adjacent Astra efforts; lifetime ClickHouse `ui_reviewers` on XL showed `gpt-6.2-astra high` at 3.96 vs 2.36 fixed/PR and 16.8% vs 39.5% refuted against `gpt-6.2-sol xhigh`, and GPT-6.3 Astra gets 3× GPT-6.2 Astra's quota). Track $200/mo subscription-effective spend in ClickHouse (`v_subscription_multipliers`, `ui_spend`, `ui_models`, `ui_reviewers`) and Grafana alongside API list prices (rejected: keeping Sol as a review control cohort; switching XS primary writer off Sonnet `high`, which had 0/24 7-day escapes in ClickHouse).
Amended 2026-12-12 (maintainer, [kixel-ai/quest#1874](https://github.com/kixel-ai/quest/pull/1874)): ✅ The tiebreaker runs the advice ladder (`gemini-4-neon` → `gpt-6.3-astra` → `claude-fable-5-2`, so `M` rules at `high`), superseding the 2026-12-05 "no `Astra`" and the 2026-12-11 "tiebreaker stays `Neon -> Fable`"; code writers keep Claude → Astra 6.3 on `XS`–`M`, promote `gpt-6.3-astra` ahead of Opus on `L` (`high`) and `XL` (`xhigh`), and add `gemini-4-neon` last on every size (`medium` on `XS`/`S`, `high` on `M`–`XL`), superseding the 2026-12-07 and `#1908` `L`/`XL` writer orders; `l-neon-writer` and `xl-neon-writer` become `l-backup-writer` and `xl-backup-writer` splitting 75/25 between the first writer (Astra 6.3) and the second (Opus 5.5); no size writes with Fable.
Amended 2026-12-12 (maintainer): ✅ End `m-writer-effort` (Opus `medium` saved only ~$0.024/session sub-effective while trending worse on findings and 7-day escapes), drop `l-backup-writer` and `xl-backup-writer` so `L` (`gpt-6.3-astra high` → `claude-opus-5-5 xhigh` → `gemini-4-neon high`) and `XL` (`gpt-6.3-astra xhigh` → `claude-opus-5-5 xhigh` → `gemini-4-neon high`) run 100% Astra-first, and start `m-backup-writer` splitting `M` (`claude-opus-5-5 high` → `gpt-6.3-astra medium` → `gemini-4-neon high`) 75/25 between Opus `high` and Astra `medium`.
Amended 2026-12-12 (maintainer, `/quest-run`): ✅ Flip `m-backup-writer` to 25/75 so 75% of `M` code quests start on `gpt-6.3-astra medium` (Codex quota is plentiful); arm B is drawn as `hash < shareB`, so every quest already in arm B stays there and recorded PRs keep their arms (rejected: a new cohort name, which would orphan the arm records iterates already resolve).
Amended 2026-12-13 (maintainer): ✅ Raise `M` pre-start `quest advise --quest <path>` share in `PLAN_ADVICE_SHARE` from 25% (`64/256`) to 75% (`192/256`, matching `L`/`XL`, keeping a 25% control arm through the 2026-12-24 readout in [plan-advice-readout.md](/quest/m1/plan-advice-readout.md)). Backed by a 3.3-day ClickHouse A/B audit (262 `M` / 103 `L`+`XL` PRs since `#1718`, validated against a 722-PR pre-`#1718` placebo and `(size × repo)` fixed effects): total spend was cost-neutral (`-$0.44` API / `+$0.007` `$200/mo` sub-effective pooled ITT; `M` `-$0.76` API / `+$0.000` sub) as upfront advice (`~$2.04` API/call) was offset by lower post-review tiebreaker (`-$0.58`, `p = 0.013`), iterate, and review spend, alongside lower Round-1 findings (`-1.55`, `p = 0.002`), Round-1 fixed bugs on `M` (`1.55` vs `2.15`), and mid-PR maintainer checkpoints (`-15.8pp`, `z = -2.72`) (rejected: 50/50 split on `M`, which trades away immediate benefit and diverges from the 75/25 default).

The maintainer settled the workspace layout and internal deployment on 2026-11-29 (amended 2026-12-01 below): the CLI and shared core live in `packages/cli` and `packages/core`, the ClickHouse visibility server moves to `packages/server`, and the stateless B2 cache Worker moves to `packages/cache` (retiring `packages/web` after cutover). Both server and cache Worker import the same `packages/core` as the CLI. Public Nix flake consumers keep their current input and outputs.

- **2026-12-01 visibility and ClickHouse reset (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)).** Supersedes the 2026-11-10 and 2026-11-29 decisions to run an operator inbox, merge queue, GitHub mirror/`gh` proxy, alert hub, short links, and `m1` T3Code-replacement agent scheduler on Cloudflare D1/Durable Objects:
  - **Visibility and metrics only:** ✅ `kixel.quest` is a read-only visibility and metrics layer (quests, milestones, cost, model/review quality, escaped bugs and follow-ups, CI health, host/quota telemetry); T3Code + skills keep running agents, GitHub keeps PR UI/mutations, and `m1` agent-orchestrator / inbox / `/forge` / `gh` proxy / alert-hub / short-links quests are deleted (rejected: cutting scope while staying on Cloudflare D1/DO; parking superseded quests).
  - ✅ **ClickHouse and the Quest dashboard.** Store telemetry and versioned quest and PR observations in ClickHouse. Serve the first-party dashboard in `packages/server` behind Cloudflare Tunnel and Access, validating each application JWT. Keep `quest query` for standalone reads. Preserve independent authentication on `/webhooks/github`, `/ingest/*`, `/api/query`, `/mbx/*` and `/tasks/*`. The [visibility epic](/quest/m0/visibility/README.md) supersedes the Grafana switch in [#1665](https://github.com/kixel-ai/quest/pull/1665).
  - **Push-first ingest, static tokens, and R2 backfill:** ✅ Static bearer tokens (via secrets manager) for CLI/host ingest and `quest query`, GitHub Actions OIDC for CI pushes, payload-only GitHub webhooks for PR lifecycle (0 API calls) plus `main`-push-only `quest/` tree fetches (one sparse git fetch or single archive/GraphQL query, zero 15-min per-repo reconcile cron, startup/hourly failed-delivery redelivery via `GET /app/hook/deliveries`), one-time R2 `kixel-quest-raw` backfill into ClickHouse (then scheduled ClickHouse backups to B2), and transcripts kept local on hosts (rejected: keeping `quest login` OAuth; starting without backfill; uploading transcripts to B2; CI-pushed quest trees). Amended 2026-12-08 (maintainer, `/quest-run`, [kixel-ai/quest#1688](https://github.com/kixel-ai/quest/issues/1688)): ✅ a host that opts in uploads its new sessions' transcripts to ClickHouse, one row a line ([transcript upload](/quest/m1/transcript-upload.md)); without the opt-in they stay local (rejected: keeping every transcript local).
  - **Stateless Cloudflare B2 cache Worker:** ✅ Isolate `nix.kixel.quest`, `kixel.quest/mbx/*`, and `kixel.quest/tasks/*` into `packages/cache` with zero D1/DO bindings, read-only static org bearer tokens for private reads, and OIDC plus `TASKS_RUNNER_TOKEN_SHA256` for CI/runner writes, preserving Cloudflare Bandwidth Alliance zero egress from Backblaze B2 and keeping existing downstream URLs unbroken (rejected: keeping D1 + `quest login` in the cache Worker).
  - **Merge queue on self-hosted CI/land host:** ✅ Keep the merge queue on the self-hosted NixOS host via the `quest land` daemon, emitting queue/merge events to `kixel.quest` for visibility (rejected: GitHub native merge queue everywhere; keeping a separate CF Worker queue).
- **Unified Nix-backed CI and shared Backblaze B2 caches.** Decided 2026-11-26 (maintainer, `/quest-plan`, see [shared Nix cache](/quest/m2/nix-cache.md) and [CI epic](/quest/m0/ci/README.md)), amended 2026-12-01 and 2026-12-04: ✅ opting into Kixel Quest requires Nix (`flake.nix`) and a root `quest.toml` for CI and lifecycle stages, keeping `justfile` for interactive local dev menus (rejected: task specs inside `flake.nix`; dropping `justfile`). ✅ `quest fmt` defaults to fast `treefmt` on `$PATH` via `quest.lib` (overridable by `[fmt]`). ✅ Stack three Backblaze B2 cache layers behind the stateless Cloudflare cache Worker (Bandwidth Alliance zero egress) with strict public/private isolation: `nix.kixel.quest`, shared `mbx` Rust cache, and content-addressed task/test skipping with Cargo crate closure hashing. ✅ Every repository uses `main` (dev playground, fast `gate` merge queue) + `stable` (thorough `release-gate` merge queue), landing through the `quest land` merge queue with zero PR CI; a passing warm coalesced nightly on `main` refreshes one open `main -> stable` Promotion PR (manual maintainer merge), libraries run stock `release-plz` on `stable` (amended 2026-12-04, see [the shared contract](/quest/m0/ci/release-check-target.md): every repository publishes from `stable` every 6 hours, breaking bumps included, with no Release PR or bump-only fast path, and the Promotion PR previews each next version), and an automated low-risk `stable -> main` merge-commit PR syncs version bumps and `CHANGELOG.md` back. Amended 2026-12-04 (maintainer, `/quest-import` of [kixel-ai/quest#1391](https://github.com/kixel-ai/quest/issues/1391)): ✅ delete `quest/m0/ci/m0-gate.md` and drop `quest check --release` so neither milestones nor flaky/red-suite quests block releases into `stable`, using pure `comparePaths` sort order everywhere with no special-casing of `m0` (rejected: keeping `m0-gate.md` with `quest rm` / `planAudits` guards; keeping only skip-annotation checks in `m0-gate.md`).
- **Milestones.** ✅ `m0` delivers the ClickHouse visibility layer, stateless B2 cache Worker, telemetry, and unified Nix/CI contract; `m1` runs polish; `m2` scales dashboards and full-nightly merge queues. Amended 2026-12-01 (maintainer, `/quest-plan`, see [m0 epics move](/quest/m0/m0-blocks-releases.md)) and 2026-12-02 (maintainer, `/quest-run` on [kixel-ai/quest#1176](https://github.com/kixel-ai/quest/pull/1176#issuecomment-7331857552)): ✅ `m0` keeps only real breakage and `m1` leads with visibility, metrics, and CI ahead of its audits (rejected: also keeping the `stable` rollout chain; also keeping the visibility epic). Amended 2026-12-04 (maintainer, `/quest-import` of [kixel-ai/quest#1391](https://github.com/kixel-ai/quest/issues/1391)): ✅ milestones do not gate releases and `m0` has no special status beyond sorting first in `m0`/`m1`/`m2` trees. Amended 2026-12-06 (maintainer, `/quest-plan`): ✅ keep [visibility](/quest/m0/visibility/README.md) in `m0` until `kixel.quest` cuts over to `packages/server` and retires the broken legacy Worker, moving unclaimed `host-metrics/` to `m1`. Amended 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul and backlog audit): ✅ keep [ci](/quest/m0/ci/README.md) and immediate CI, merge-queue, cache, and gate velocity quests in `m0` alongside urgent breakage and `visibility/`, allow measurement- or spike-gated velocity bets (such as `m1/daemon.md`, `m1/tia/`, `m1/gate-slot-pool.md`, and `m2/vango-inner-loop.md`) in later milestones, move `insight/` and `cache-savings-digest/` to `m1` (with `telemetry/` following once its open claims drain), and drop `m2/README.md`'s blanket `Required` on `m1` so `m2` quests gate on their actual prerequisites.

Kept from 2026-11-08: hosts are trusted, with no sandbox per job and one build cache per host; Claude Code and Codex run through `quest agent` (amended 2026-12-10 in [delete-worktree-and-agent.md](/quest/m1/slim-quest/delete-worktree-and-agent.md): delete `quest agent` and run agents through T3 `delegate_task` and native harness subagents); subscription logins are used as an accepted risk to the account; and spend caps live in each provider's console.

Prior art to read before designing:

- [bors](https://github.com/rust-lang/bors): test the merge result on a staging branch, then fast-forward the base to it (`quest land`'s merge queue).

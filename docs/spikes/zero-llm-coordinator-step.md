# Zero-LLM mechanical coordinator step (`quest next --apply`) and CLI consolidation spike

Evaluated 2026-12-28 on `kixel-ai/quest` (`origin/main` at `e4ebb0a14`), building directly on the gaps recorded in [the T3 workflow orchestrator spike](t3-workflow-orchestrator.md) (missing coordinator spend baseline, `quest pr land` replay safety, and empty vs non-empty `judge` handling). Throwaway prototype and safety tests were executed outside the repository in scratch files; no production code or skills were modified.

**Recommendation: adopt `quest next --apply` and targeted read-command consolidation.** Real ClickHouse telemetry establishes a verified **$2,409.94/week** peak coordinator spend (last 7 days: 103 sessions, 7.52B tokens, 2.23% of total fleet spend) and **$1,477/week** across the last four full weeks. Replaying 11 recent `/quest-run` and `/quest-yolo` coordinator sessions (502 rounds, 4,693 turns) shows **42.8% of rounds require zero judgment** (30.1% mechanical-only, 12.7% dispatch-only). Subtracting the one retained `quest next --apply` call per round, an in-loop LLM coordinator eliminates **459–725 mechanical turns** (**0.9–1.4 turns/round**, **~14–22s/round** at the 15.4s mean turn latency) and **15.7% of in-round tokens** (up to **~20%** if a non-LLM wrapper also absorbs mechanical-only rounds), saving **~$230–$300/week** against the 4-week average (**~$380–$480/week** at last week's peak). The primary win is eliminating prose-drift failures by construction: 242 forbidden read-command re-derivations, 168 coordinator `quest pr land` calls omitting `--auto` (separate from 83 valid user picks carrying `QUEST_USER_ASKED=1`), 11 fallback dispatches missing `--passed`, 13 `/quest-yolo` rounds skipping `quest admit --try`, 19 dispatches missing `quest records route`, and 105 manual `quest models` lookups.

## 1. Transcript replay benchmarks & spend baseline

### Verified coordinator spend baseline (`v_priced_sessions`, ClickHouse)

Queried via `quest query` on 2026-12-28, replacing the unverified `$2.3K/week` plan estimate from [the T3 workflow orchestrator spike](t3-workflow-orchestrator.md):

| Window (last 7 days by role) | Sessions | Total USD | Avg USD | Total tokens | Hours |
| --- | ---: | ---: | ---: | ---: | ---: |
| `implementing` | 3,190 | $51,843.91 | $16.25 | 58.09B | 4,581.1 |
| `reviewing` | 24,965 | $27,996.54 | $1.12 | 23.29B | 1,015.0 |
| `iterating` | 1,533 | $14,793.63 | $9.65 | 13.43B | 1,508.7 |
| `planning` | 940 | $4,905.46 | $5.22 | 11.96B | 926.6 |
| `interactive` | 1,119 | $4,110.56 | $3.67 | 6.77B | 835.6 |
| **`coordinating`** | **103** | **$2,409.94** | **$23.40** | **7.52B** | **1,008.0** |
| `advising` | 2,777 | $1,682.24 | $0.61 | 2.03B | 62.9 |
| `merging` | 7 | $93.70 | $13.39 | 0.14B | 41.7 |

Four-week `coordinating` trend (`toStartOfWeek(start)`):

| Week starting | Sessions | Total USD | Complete USD | Incomplete sessions |
| --- | ---: | ---: | ---: | ---: |
| 2026-12-27 (partial, 1.7d) | 29 | $441.27 | $441.27 | 0 |
| 2026-12-20 | 91 | $2,205.21 | $2,191.51 | 5 |
| 2026-12-13 | 37 | $979.86 | $974.94 | 2 |
| 2026-12-06 | 99 | $1,477.22 | $1,109.00 | 12 |
| 2026-11-29 | 50 | $1,247.31 | $978.02 | 8 |

Average across the four full weeks (Nov 29–Dec 20): **$1,477.40/week** ($1,313.37 complete). Model mix for `coordinating` (last 7 days): `agy/gemini-4-neon` $1,382.41 (89 parts, 5.06B tokens), `claude/claude-opus-5-6` $964.86 (40 parts, 2.40B tokens), `codex/gpt-6.3-astra` $24.40, older Claude Opus $27.93.

### Replay of 11 recent `/quest-run` and `/quest-yolo` sessions

Eleven genuine coordinator sessions (filtered to sessions that executed `quest records route --role coordinating` and >=3 `quest next` rounds across Antigravity and Claude Code, spanning 7 repositories) were segmented into rounds starting at each `quest next` call:

| Session | Harness | Repo | Rounds | 0-LLM | Dispatch-only | Judgment | Round turns | Mech turns (%) | Mech tok % | Dispatches | Admits | Auto-lands | Re-derives |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `758aa3fe` | agy | moq | 84 | 23 | 8 | 53 | 1,047 | 138 (13.2%) | 11.9% | 159 | 111 | 18 | 80 |
| `f80de333` | agy | rattle2 | 69 | 24 | 8 | 37 | 378 | 117 (31.0%) | 29.1% | 60 | 55 | 17 | 1 |
| `416087a1` | agy | bench | 21 | 1 | 3 | 17 | 183 | 45 (24.6%) | 23.0% | 9 | 6 | 2 | 0 |
| `e0adf207` | agy | dotfiles | 27 | 6 | 2 | 19 | 151 | 27 (17.9%) | 19.1% | 18 | 14 | 1 | 0 |
| `ef9ed366` | agy | studio | 23 | 10 | 6 | 7 | 113 | 39 (34.5%) | 37.7% | 12 | 12 | 2 | 6 |
| `f92a27f1` | agy | dotfiles | 12 | 2 | 2 | 8 | 57 | 19 (33.3%) | 31.6% | 7 | 7 | 2 | 1 |
| `dd8dd3b8` | claude | studio | 72 | 30 | 11 | 31 | 1,098 | 160 (14.6%) | 14.7% | 71 | 60 | 8 | 89 |
| `d3013875` | agy | rattle2 | 104 | 21 | 15 | 68 | 1,034 | 317 (30.7%) | 31.7% | 166 | 84 | 22 | 45 |
| `a73d08dd` | agy | terraform-provider-kixel | 12 | 4 | 3 | 5 | 89 | 31 (34.8%) | 36.3% | 17 | 10 | 3 | 5 |
| `22e12986` | agy | studio | 72 | 28 | 6 | 38 | 522 | 64 (12.3%) | 12.5% | 54 | 37 | 10 | 15 |
| `06afeffa` | agy | hang.live | 6 | 2 | 0 | 4 | 21 | 4 (19.0%) | 20.9% | 2 | 2 | 0 | 0 |
| **Total** | | | **502** | **151 (30.1%)** | **64 (12.7%)** | **287 (57.2%)** | **4,693** | **961 (20.5%)** | **20.3%** | **575** | **398** | **85** | **242** |

Key findings from the replay:

- **Eliminated LLM turns and rounds:** Out of 502 rounds, **151 (30.1%)** are mechanical-only rounds (ff-pull, `quest next`, `quest pr land --auto`, `quest admit --try`, `quest loop --save`, `quest wait`) requiring **0 LLM turns** only if driven by an external non-LLM wrapper, or shrinking to the single `quest next --apply` turn in an LLM coordinator loop. Another **64 (12.7%)** are dispatch-only rounds shrinking to one `quest next --apply` call plus one dispatch turn. Across all 4,693 in-round turns (3,392 tool-call turns + 1,301 text-only wait/status turns), **961 turns** (1.91/round) are pure mechanical turns: **236** are standalone `quest next` turns (retained as `quest next --apply`; the other 266 `quest next` calls were batched with non-mechanical tools) and **725** are removable non-`next` mechanical turns (separate `ff-pull`, `quest pr land --auto`, `quest admit --try`, `quest loop --save`, `quest pr status`, `quest models`).
- **Token, cost, and wall-clock savings (accounting for retained `quest next --apply` calls):**
  - **In-loop LLM coordinator:** Retaining one `quest next --apply` call per round leaves **459–725 removable mechanical turns** (459 as the strict `961 - 502` lower bound; 725 counting the actual non-`next` pure mechanical turns = **0.9–1.4 turns/round**). At the measured **15.4s mean (15.0s median, 23.0s p90)** per mechanical turn, that saves **~14–22s/round**. Removing the 725 non-`next` mechanical turns directly eliminates **191.5M / 1.218B in-round tokens (15.7%)**, while the 236 standalone `quest next` turns account for the remaining 4.6% (56.3M).
  - **External non-LLM wrapper (future T3 workflow):** Absorbing the 151 mechanical-only rounds and their associated glue turns reaches **~20%** of in-round tokens.
  - **Dollar impact:** 15.7–20% of the **4-full-week average ($1,477/week)** is **~$230–$300/week**; against the **last-7-day peak ($2,410/week)** it is **~$380–$480/week**. Because coordinating is 2.23% of total fleet spend, the stronger justification for adopting `quest next --apply` is mechanical reliability and round latency rather than cost alone.
- **Historical prose-drift & rule-compliance mistakes measured:**
  - **Re-deriving state (`quest pr status`, etc.):** **242 calls** across 84 rounds (`quest pr status` 232x, `quest unblocked` 6x, `quest pr list` 3x, `quest waiting` 1x) despite `run.md` explicitly forbidding them.
  - **Wrong host order & skipped admission:** **1 direct instance** of probing `local` before `azure-*` in the same admission command, plus **13 `/quest-yolo` rounds** dispatching without running `quest admit --try` at all. (Cross-turn host-order deviations against `fleet.ranked` could not be exhaustively counted because `quest next` stdout is truncated in compact Antigravity transcripts.)
  - **Missing `--passed` and `routeCommand`:** **11 dispatches** citing fallback, rate-limited, or skipped models without `--passed` in `routeCommand`, plus **19 dispatches** omitting `quest records route` entirely.
  - **Missed `quest pr park`:** **0 confirmed misses** in this 11-session sample (`stale_blocked_draft` appeared 6 times in transcript text and `quest pr park` ran 8 times).
  - **Omitted `--auto` on coordinator landings:** Of 251 `quest pr land` calls without `--auto`, **83** carried `QUEST_USER_ASKED=1` (valid user picks per `merge.md`, which `--apply` must not touch) and **168** carried neither `--auto` nor `QUEST_USER_ASKED=1` (coordinator landings omitting `--auto`, risking bypass of `--auto` gates; `--apply` always passes `--auto`).
  - **Manual review routing:** **105 manual `quest models` calls** inside coordinator rounds — primarily because `fleet.ranked[i].routeCommand` in `packages/cli/src/pr/fleet.ts` is currently `null` for `dispatch_review`.

## 2. Safety & partial-failure semantics

A throwaway TypeScript prototype (`runMechanicalStep`) was written against the real `NextAction` type (`packages/cli/src/pr/next/action.ts`) and exercised across 9 failure/safety scenarios (`9 pass, 28 expect()`), alongside code inspection of `packages/github/src/client.ts`, `packages/cli/src/pr/hold.ts`, `packages/core/src/pr-policy.ts`, and `packages/cli/src/commands/pr/park.ts`, plus a live read-only `quest next --json` run on this repo (12 items: 1 `dispatch_iterate` with non-empty `judge`, 2 `dispatch_start` with non-empty `judge`, 5 `wait` empty, 4 `wait` non-empty — confirming real repos routinely have non-empty `judge` items on `dispatch_*` actions).

| Scenario | Verified behavior |
| --- | --- |
| **Non-empty `judge` on any action** | Hard invariant: `item.judge.length > 0` skips all mutations (`land`, `park`, `admit`) and passes the item verbatim into `remaining[]`. Tested across `merge_candidate`, `dispatch_iterate` (`stale_blocked_draft`), `dispatch_start`, and `dispatch_review`. |
| **`caused_by` and `landing_stopped` iterates** | Excluded from automatic `dispatches[]` even when `judge` is empty: `triage()` in `packages/core/src/pr-policy.ts` emits `dispatch_iterate` with empty `judge` for malformed `## Caused by` (which Merge picks resolves by editing the PR body without pushing) and `landing_stopped`. Both pass through to `remaining[]` for Merge picks handling. |
| **In-flight worker deduplication** | `quest next` keeps listing an item until its worker runs `quest pr hold` or `quest start`. `--apply` reads `.git/quest/loop.json` (`delegates[]`) and skips admitting/emitting any PR or quest already in `delegates` (`deferred[]` with `already_in_flight_in_loop`); the coordinator saves newly dispatched threads via `quest loop --save` before the next round. |
| **`quest pr land --auto` crash-and-retry idempotency** | While the PR is still open (queued or armed), `packages/github/src/client.ts` (`land()`, lines 1071–1140) and `packages/cli/src/pr/hold.ts` (`pick()`, lines 865–895) return `{ head, outcome: "queued" | "armed" }` idempotently on matching `headRefOid`. **Important:** if the PR merged immediately before the crash, `land()` in `packages/cli/src/pr/hold.ts` runs `permit(snapshot)` (lines 533, 794) *before* reaching `pick()` or client `land()`, and throws a `not_open` `Refusal` (`"is merged; a push now would bring its branch back"`). No duplicate merge occurs, and `--apply` must either reread PR state or recognize a `not_open` refusal whose merged head matches `head` as `already_merged` rather than emitting an error. |
| **`quest pr park` replay, refusal, and exit-0 `not landed`** | `quest pr park` is explicitly idempotent (*"Run it again on the same draft to finish a run that stopped"*). On exit 3 (refused), `--apply` downgrades the item to `ask_human` in `remaining[]`. On exit 0, `--apply` must parse the printed outcome line: `not landed: <why>` (see `packages/cli/src/commands/pr/park.ts`) leaves the draft and claim branch open and must be surfaced in `remaining[]` rather than recorded as a completed park in `applied[]`. |
| **`Ask first`, `agent_rules`, breaking titles, and contributor PRs** | Never bypassed: `quest next` classifies `Ask first` / `agent_rules` / contributor unpicked PRs as `ask_human` or attaches `judge` gates, and `quest pr land --auto` independently re-enforces `quest:awaiting-pick`, `agent_rules`, `Ask first`, `decisions_pending`, breaking titles, and contributor security passes on the exact head SHA. |
| **`quest loop` ownership conflict** | Checked before ff-pull or any mutation; exits 3 immediately with zero side effects. |
| **Dirty default-branch checkout** | Blocks ff-pull and fails loud (exit 1, `stage: "ff_pull", code: "dirty"`) before running `quest next` or mutating forge state. |
| **Partial failure across N lands** | If PR A's `quest pr land --auto` refuses while PR B succeeds, PR B is recorded in `applied[]`, PR A is returned in both `errors[]` and `remaining[]`, and the command exits 1 (fail-loud, never masking partial failure). |
| **SSH `quest admit --try` error vs `busy`** | Exit 3 (`busy`) advances to the next host in `fleet.ranked` placement order. Any other exit code (e.g., SSH exit 255 or exit 1) records an explicit error in `errors[]` and sets exit code 1 rather than silently treating an unreachable host as busy. |
| **Subtle edge case: `quest admit --try` crash leak** | Unlike `land` and `park`, `quest admit --try` claims a 5-minute host reservation slot (`pending + 1`). If `quest next --apply` crashes after admitting 3 hosts and before the coordinator LLM receives stdout, those slots stay reserved for up to 5 minutes. This is bounded, self-expiring, and cannot cause duplicate merges or claims, but the implementation should document the 5-minute TTL on crash-retry. |

## 3. CLI & skill consolidation plan

### `quest next --apply` vs `quest step`

| Criterion | `quest next --apply` (Recommended) | `quest step` |
| --- | --- | --- |
| Command count | Flat (55 leaf commands; no new top-level name) | +1 top-level command (56) |
| Agent confusion risk | Low: one coordinator command (`quest next`), read-only by default, `--apply` to execute zero-judgment steps | Higher: LLMs must remember when to call `quest next` vs `quest step` (same confusion that caused 232 `quest pr status` re-derivations) |
| External `/quest-run` compatibility | 100% backwards-compatible: `quest next` remains strictly read-only without `--apply`; `--apply` defaults to `--hosts local` so single-host `/quest-run` still probes local capacity, reviewers, and quota to pick the first runnable `models[i]` with `--passed` | Backwards-compatible, but splits docs and muscle memory across two commands |
| Schema cleanliness | Uses `outputs.set("next --apply", ...)` (same pattern as `admit --probe`/`admit --rank` and `next --back`) | Slightly cleaner single-schema command |

**Recommendation: add `--apply` to `quest next`** (conflicting with `--back` and `[pr...]`, defaulting to `--hosts local` when `--hosts` is omitted, with optional `--no-ff` for worktrees not on the default branch). Also populate `routeCommand` for `dispatch_review` in `packages/cli/src/pr/fleet.ts` so `quest next --apply` eliminates the 105 manual `quest models` calls observed in coordinator transcripts.

### Read-command consolidation audit

Quest currently exposes **55 leaf commands** (34 top-level, 27 subcommands across `pr`, `records`, `wait`, `cache`, `ci`, `review`). Auditing the overlapping read commands (excluding model-backed commands like `quest triage`):

| Command | Current callers | Verdict | Rationale |
| --- | --- | --- | --- |
| `quest pr status <pr...>` | `/quest-iterate`, `/quest-import`, contributor security-pass checks, humans | **Keep** | Essential single-PR deep dive for workers and humans; coordinator misuse (232x) disappears once `quest next --apply` owns the loop. |
| `quest pr list` | `AGENTS.md` Creation duplicate search, humans | **Keep** | `quest next --json` only emits `overlaps` for existing quests' own files on `dispatch_start`; `quest pr list` prints every changed path of every open PR, which Creation needs when planning new quests. Keep the command and enforce "never re-derive in loops" via `quest next --apply`. |
| `quest unblocked` | Humans, offline tree inspection, `docs/getting-started.md` | **Keep** | Fast local-only quest-tree read requiring no GitHub API token; distinct from live `quest next`. |
| `quest waiting` | Humans, `README.md:109`, `docs/quest-log.md` (1x in 502 coordinator rounds) | **Fold into `quest next` (or `quest unblocked --waiting`)** | `quest waiting` reads both base quest waits and open draft PRs from GitHub, with `--maintainer`, `--no-pc`, `--limit`, and `--check` flags. A follow-up must explicitly decide whether to carry those flags and draft-PR reads onto `quest next --waiting` (or keep `quest unblocked --waiting` strictly offline and drop draft-PR reads) and update `README.md` line 109 and `docs/quest-log.md`. |

This preserves every non-overlapping read capability (`quest unblocked` for offline tree, `quest next` / `quest next --apply` for live coordination, `quest pr list` for open-PR file overlap search during planning, and `quest pr status` / `view` for single-PR inspection) while removing the redundant `quest waiting` entry point once its flags are accounted for.

### Draft minimal skill diff (for a separate approved PR after CLI ships)

Not applied in this spike. Once `quest next --apply` ships, `packages/cli/assets/skills/run.md` and `yolo.md` collapse mechanical prose while preserving ownership, fork-PR, background-review, non-delegation, and `caused_by`/`landing_stopped` Merge picks rules:

```diff
--- a/packages/cli/assets/skills/run.md
+++ b/packages/cli/assets/skills/run.md
-Each round, fast-forward a clean default branch (reloading changed rules or skills), run `quest next --json` (`--afk` under `/quest-afk`), and work its actions in order, never re-deriving them from `quest pr list`, `quest pr status`, or `quest waiting`. Own every writer PR it lists, whoever opened it. Settle each `judge` question before acting. Without write access, advance only your own fork PRs. Dispatch code reviews and checks in the background, and never delegate `/quest-merge` or PR watching.
-
-- **`merge_candidate`**: auto-merge per Merge picks.
-- **`dispatch_iterate`**: `/quest-iterate`, unasked, on `models[0]`. On `stale_blocked_draft`, run `quest pr park <pr>` instead, treating a refusal as `ask_human`. On `caused_by` and `landing_stopped`, follow Merge picks.
+Each round, run `quest next --apply --json` (`--afk` under `/quest-afk`; with `--hosts` under `/quest-yolo`, defaulting to `--hosts local`), never re-deriving state from `quest pr list`, `quest pr status`, or `quest waiting`. It fast-forwards a clean default branch (reloading changed rules or skills if `ff_pull` updated), auto-lands clean `merge_candidate`s, parks `stale_blocked_draft`s, skips targets already in `quest loop`'s `delegates`, and claims host slots for clean dispatches. Own every writer PR it lists, whoever opened it. Without write access, advance only your own fork PRs. Dispatch code reviews and checks in the background, and never delegate `/quest-merge` or PR watching.
+
+- **`dispatches[]`**: dispatch each pre-admitted entry verbatim on its `host` with its `routeCommand`, and record each launched thread via `quest loop --save` before the next round.
+- **`remaining[]`**: settle each `judge` question before acting; on `caused_by` and `landing_stopped` `dispatch_iterate` items, follow Merge picks; surface any `errors[]` loudly.
```

And in `packages/cli/assets/skills/yolo.md`, the **Pick** bullet (`quest admit --try` loops, exit-3 failover, restart-from-top, and `quest models <size> --route` for reviews) deletes cleanly because `quest next --apply --hosts <host,...> --json` enforces placement order and `--passed` mechanically.

## 4. Verdict & follow-up plan

**Verdict: ADOPT.**

Recommended 3-PR `/quest-plan` split (each independently landable and reviewable):

1. **`quest next --apply` + `dispatch_review` `routeCommand` (`[M]`):** Implement `quest next --apply` (loop ownership check + `delegates[]` in-flight dedup, clean ff-pull, `judge.length === 0` partition, excluding `caused_by`/`landing_stopped` from `dispatches[]`, `land --auto` with `not_open` merged-head replay handling, `park` with exit-3 refusal and exit-0 `not landed` handling, default `--hosts local` + placement-order `admit --try` over local/SSH, fail-loud partial-failure exit codes, and `quest schema next --apply`), plus `routeCommand` generation for `dispatch_review` in `packages/cli/src/pr/fleet.ts`, with unit + property tests covering every safety invariant in Section 2.
2. **CLI read-command consolidation (`[S]`):** Decide the disposition of `quest waiting`'s draft-PR read and flags (`--maintainer`, `--no-pc`, `--limit`, `--check`), fold it into `quest next` or `quest unblocked --waiting`, and update `README.md` (line 109), `docs/pull-requests/next.md`, and `docs/quest-log.md`.
3. **Coordinator skill simplification (`[S]`, maintainer-approved):** Apply the minimal `run.md` / `yolo.md` diff after PR 1 ships and passes dogfooding across live `/quest-yolo` runs.

## Validation

- ClickHouse `quest query` against `v_priced_sessions` verified the 7-day peak ($2,409.94) and 4-full-week average ($1,477.40/week) coordinator spend baselines.
- Replay script analyzed 11 recent Antigravity and Claude Code coordinating transcripts (502 rounds, 4,693 turns) to measure mechanical-only rounds (30.1%), dispatch-only rounds (12.7%), removable non-`next` mechanical turns (725, 15.7% of tokens; 459 strict lower bound), turn latency (15.4s mean), and all four Plan 1(d) historical mistake categories plus non-`--auto` landing split (83 user picks vs 168 coordinator picks).
- Throwaway TypeScript prototype and 9-case `bun test` safety suite (28 assertions, all passing) exercised non-empty `judge`, loop ownership conflict, dirty checkout ff-pull, partial land failure, `not_open` merged-head replay handling, SSH `admit --try` error vs busy failover, `stale_blocked_draft` exit-0 `not landed`, `caused_by`/`landing_stopped` exclusion, and `quest loop` in-flight delegate deduplication.
- Live `quest next --json` on this repository confirmed non-empty `judge` gates on real `dispatch_start` and `dispatch_iterate` actions.

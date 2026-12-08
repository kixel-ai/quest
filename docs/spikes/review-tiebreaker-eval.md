# Round 2+ cross-check and tiebreaker eval

Does the Round 2+ anonymized peer cross-check and scoped `Neon -> Fable` tiebreaker in [#1499](https://github.com/kixel-ai/quest/pull/1499) cut single-seat review churn and `/quest-advice` / `--accept` escalations without letting real bugs escape, and does it pay for itself in token cost?
Measured 2026-12-06 against historical Round 2+ heads saved on this host to evaluate [#1499](https://github.com/kixel-ai/quest/pull/1499).

**Decision (maintainer, 2026-12-06):** Keep [#1499](https://github.com/kixel-ai/quest/pull/1499), upgrade its tiebreaker to the v3 two-job Neon prompt (`recommendation` non-blocking simplification + strict locking `redesign` + branch `<commits>`), and skip a live 50/50 tiebreaker A/B.

## Setup

- **Code under test:** [#1499](https://github.com/kixel-ai/quest/pull/1499)'s exact `crossCheck`, `crossPrompt`, `tiebreakPrompt`, `TIEBREAKER`, and `REVIEWS` ladder at `0ab03b8`, run read-only against detached local shared clones checked out at each historical PR's exact `head` and `mergeBase` (with base `REVIEW.md` and `AGENTS.md` read from `mergeBase`).
- **Blind replay:** Every run passed `responses = undefined` (no writer `--responses` pushback), making dispute dismissal a conservative lower bound on live performance.
- **Stratified sample (24 historical Round 2+ PRs, 40 gating findings)** pulled from `/home/kixelated/work/quest/.git/quest/review/` across three strata (23 Codex-blocking / Claude-clean, 1 Claude-blocking / Codex-clean):
  - **Accepted (`--accept` / `/quest-advice`, 8 PRs, 11 findings):** `outside-collaborators`, `#1098`, `#1013`, `#1003` (ran Fable `/quest-advice`), `#1009`, `#1080`, `hook-nextest`, `quest/m0/high-review-status`.
  - **Later-refuted in Round 3+ (6 PRs, 12 findings: 8 refuted, 4 sibling fixed):** `#1360`, `#1260`, `#1012`, `#999`, `quest/m0/plant-instructions-audit`, `#1376`.
  - **Cleanly fixed ("no issues", 10 PRs, 17 findings):** `#1380`, `#1311`, `#1342`, `#1318`, `#1315`, `quest/m0/high-path-gates`, `#1402` (reverse direction: Claude raised 1, Codex clean), `#1436`, `#1394`, `#1015`.
- **Pricing:** Cross-check sessions priced directly from `token-max sessions`; `agy` (`gemini-4-neon`) sessions priced with `packages/cli/src/advise.ts`'s `RATES["gemini-4-neon"]` (`$3 / $0.15 / $15` per M uncached input / cached input / output).

## Results (v1 baseline, 24 PRs / 40 findings)

Zero runtime errors, zero outages, and zero false `redesign` flags across all 24 PRs.

### Per-PR outcomes

| Bucket | PRs | Auto-passed (all closed) | Partial | None closed | Hand-back (`decide`) | Median latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Accepted (`--accept` / advice) | 8 | **6** | 0 | 2 | 0 | 92.4s |
| Later refuted (R3+) | 6 | **4** | 1 | 1 | 0 | 112.5s |
| Cleanly fixed ("no issues") | 10 | **5** | 2 | 3 | 1 (`#1015`) | 107.0s |
| **Total** | **24** | **15 (62.5%)** | **3** | **6** | **1** | **99.3s** (p90 264.6s) |

### Per-finding confusion matrix

Every dismissed finding that a writer had previously fixed without pushback was manually inspected against the code and rules to separate real defects from appeasement/low nits.

| Historical disposition (manual grade) | Findings | Peer agreed | Peer refuted | Neon upheld | Dismissed & closed | Dismissed (`irreversible`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Accepted (`--accept` / advice) | 11 | 1 | 10 (91%) | 1 | **9 (82%)** | 0 |
| Later refuted (R3+) | 8 | 1 | 7 (88%) | 0 | **7 (88%)** | 0 |
| Fixed — appeasement / low nit | 14 | 0 | 14 (100%) | 0 | **13 (93%)** | 1 (`#1015`) |
| Fixed — real defect / contradiction | 7 | **4 (57%)** | 3 (43%) | **3 (100% of disputed)** | **0 (0%)** | 0 |
| **Total** | **40** | **6 (15%)** | **34 (85%)** | **4** | **29 (72.5%)** | **1** |

### Why both stages are necessary

- **Cross-check alone is unsafe:** Opus refuted 85% (34/40) of Sol's Round 2+ findings, including **4 genuine defects**. Auto-closing on peer refutation alone would have caused 4 real escapes.
- **Neon overruled Opus on all 4 real defects** by tracing exact code paths:
  1. [#1318](https://github.com/kixel-ai/quest/pull/1318) (`test/review-unreadable.test.ts:162`): POSIX path literals deterministically failing nightly Windows CI (`fileURLToPath` without a drive letter; Opus missed that merge-queue CI runs only Linux). ~3-line fix.
  2. [#1311](https://github.com/kixel-ai/quest/pull/1311) (`.github/workflows/platform.yml:235`): GitHub "Re-run failed jobs" on the 2-OS matrix re-ingesting the passing leg under `GITHUB_RUN_ATTEMPT=2`, duplicating ClickHouse flake/benchmark rows. ~17-line fix.
  3. [#1376](https://github.com/kixel-ai/quest/pull/1376) (`quest/m0/ci/nightly-batch.md:10`): Direct internal contradiction between the updated Goal and the Guidance skip algorithm. 2-line fix.
  4. `outside-collaborators` (`packages/web/src/members.ts:269`): Real regression where a member OAuth grant failure sets shared `members_retry_at`, making `recordRounds -> openPull -> POST /reviews` 503-loop (the one case where the technically real regression was later deferred to `members-retry-per-account.md` via `--accept`).
- **Zero escapes among the 13 auto-closed "fixed" findings:** Every auto-closed finding previously fixed by writers was a compound-event chain, fail-safe guard, pre-existing behavior, or plan wording nit — e.g., [#1380](https://github.com/kixel-ai/quest/pull/1380) (previously forced +86/-57 lines across 8 files over a fail-safe `Waiting` guard and compound rename+concurrent-edit chain), [#1342](https://github.com/kixel-ai/quest/pull/1342) (one-time rollout attribution gap on non-default `lookups=all`), [#1360](https://github.com/kixel-ai/quest/pull/1360) (defensive cancellation hardening), `high-path-gates` (documented Git 2.39+ daemon check), [#1260](https://github.com/kixel-ai/quest/pull/1260) (assuming a read-only reviewer spawns an implementing child), and [#1436](https://github.com/kixel-ai/quest/pull/1436) (dead `DISPUTE_RULERS` enum rename + plan glosses).
- **Reverse direction works:** On [#1402](https://github.com/kixel-ai/quest/pull/1402) (Claude raised 1 medium, Codex clean), Codex agreed and kept the stale-README defect open.
- **Conservative `irreversible` hand-back:** On [#1015](https://github.com/kixel-ai/quest/pull/1015) (`assets/skills/run.md:24`), Neon dismissed a pre-existing unworsened nit on auto-merge rules but set `irreversible: true` ("if real, unauthorized auto-merge is a bad merge"), triggering a Round 2 `next decide` lock (1/40 findings).

## Cost analysis

| Cost component | Total (24 PRs) | Per non-clean R2+ PR | Details |
| --- | ---: | ---: | --- |
| Cross-check (`claude-opus-5-5` / `gpt-6.2-sol`) | `$6.91` | `$0.29` | 24/24 PRs matched in `token-max` |
| Tiebreaker (`gemini-4-neon`) | `$9.19` | `$0.38` | 20/24 PRs (`$0.46`/call; avg 422k in / 328k cached / 8.6k out) |
| **Total added cost** | **`$16.10`** | **`$0.67`** | `$0` on Round 1 and clean Round 2 heads |

- The 15 auto-passed PRs historically ran **13 additional 2-seat review rounds** after the replayed head (plus **5 maintainer `--accept` / `/quest-advice` escalations** on the `accepted` bucket).
- Against Quest's measured 2-seat review baseline (`$5.44`/PR at M, `$8.03`/PR at L; these 24 PRs' last rounds averaged 1.79M Codex + 200k Claude tokens) plus writer iteration spend, avoiding 13+ follow-up rounds saves roughly **$30–$65+** against **$16.10** spent — roughly **2×–4× net cheaper** on non-clean Round 2+ PRs.

## Prompt iteration for whole-PR simplifications (v1 -> v2 -> v3)

Because v1 forbade alternative designs (`"never propose rewrites or alternative designs"`) and triggered `redesign.needed` 0/24 times, we tested adding a non-blocking `recommendation: string | null` field alongside strict locking `redesign`:

- **v2 (8-PR replay, trailing `recommendation` sentence, no `<commits>`):** Returned `recommendation: null` on **8/8 PRs** (including `outside-collaborators`). Without branch commit history and with a passive `"or null"` escape hatch after the mediation framing, Neon skipped architectural critique completely.
- **v3 (4-PR replay: `<commits>` added + explicit two-job prompt — 1. rule on disputes, 2. explore alternatives and simplifications):** Every PR where Neon ran (**3/3**: `#1380`, `high-review-status`, `outside-collaborators`) produced a concrete, specific, non-blocking simplification with **0 false `redesign` locks** while still auto-closing Sol's scope-creep findings:
  - `#1380`: collapse duplicated 3-side `parse()` passes in `lists()` and `linked()` into one pass in `resolveConflicts` (cutting Markdown parses 6->3 on conflicts, 6->0 on clean merges).
  - `high-review-status`: short-circuit non-high heads in `unreviewedHigh` before downloading two `/compare` diffs, and deduplicate diff-identity checking with `status.ts`.
  - `outside-collaborators`: unify membership and grant freshness/backoff into `account_reads` instead of maintaining parallel `people.members_*` and `people.grants_at` settlement paths, eliminating the deferred retry-coupling issue at the root.

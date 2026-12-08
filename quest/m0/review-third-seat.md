# [M] Post review levels, and read out each seat and reviewing model

## Goal

Kixel Quest receives, with every `quest review` run, the level it reviewed at. `quest usage` then reads the posted runs back to report each seat's unique valid findings, each level's results by the model and effort that reviewed, and the `XL` panel's cost and quality every 30 PRs reviewed at `XL`, so the maintainer recalibrates the ceiling from evidence.

Non-goals: the advice ladder, landed with manual `quest advise`; the writer ladder; Round 2+ tiebreaking and cross-host stall detection ([cross-host stall detection](/quest/m0/advise-stop-sender.md)).

## Plan

Decided 2026-11-28 (maintainer, `/quest-run` on [kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999), replacing the 7-rung ladder of 2026-11-27 and 2026-11-28):

- Levels? ✅ A PR's review level is its size (`XS`..`XL`), one step down for low risk, one up for high risk, and one up on a first stall (superseded 2026-12-05: stall step-up removed; `±1` rung exploration now reaches `XXS` and `XXL`, see [two cross-family seats](https://github.com/kixel-ai/quest/pull/1441)), at most `XXL` ([kixel-ai/quest#1009](https://github.com/kixel-ai/quest/pull/1009#issuecomment-7246837307)); no quest or PR is sized `XXS` or `XXL` (rejected: the `0`–`6` `(size + risk)` rung numbering).
- Effort equivalence? ✅ Neon and Fable run at the same effort and every Codex model one step higher (Fable medium ≈ Astra high); Neon and Fable never run at low.
- Vendor preference? ✅ Codex first for reviews, Neon then Fable for advice, Claude (Opus) for writing.
- Fallbacks? ✅ A plain priority order, not conditions: a level fills its seats left to right from the models that can run, with a vendor's second model last on the list, so at `XL` with Claude at its usage limit Sol fills Opus's seat ([2026-11-28](https://github.com/kixel-ai/quest/pull/999#issuecomment-7247240651); rejected: the literal "only without Neon" and "only without Codex" conditions, and seating one model per vendor before any second). Superseded for `M` and up by the 2026-12-03 amendment below, where those levels have no fallback.
- Availability? ✅ Each ladder fills its seats left to right from the models that can run, falling through on not installed, logged out, or usage limit, recording the skip in the report and telemetry, and failing as an outage only when fewer can run than the level has seats; a writer at its usage limit waits instead (rejected: waiting on usage limits for reviews, advice, and audits; amended 2026-12-03: a writer at its usage limit hands its quest or PR to the next writer, and an armed PR counts in its arm whoever continues it, [kixel-ai/quest#1310](https://github.com/kixel-ai/quest/pull/1310)).
- Exploration? ✅ On every ladder, 25% of PRs skip the first model (amended 2026-12-05: replaced on `REVIEWS` by `±1` rung exploration; amended 2026-12-06: removed on `WRITERS` and `ADVICE`, [kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526)), decided once per PR from a hash so its arm holds across rounds, while the level and which models can run still decide who reviews (rejected: reviews, advice, and audits only; reviews only). No arm or skip field goes on the wire: each posted round names the model and effort that ran, and readouts attribute its results to that reviewer, not to the one its arm would have seated, so the skip only generates samples for the other models ([2026-11-28](https://github.com/kixel-ai/quest/pull/1014#issuecomment-7248801040); [kixel-ai/quest#1009](https://github.com/kixel-ai/quest/pull/1009#issuecomment-7246837307), [kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999#issuecomment-7247640505); rejected: `explored` and `skipped` on `ReviewRun`).
- Review ladder (seats; models; fallbacks, in order)? ✅ (Neon's and Fable's seats below were dropped 2026-12-03, as amended at the end)
  - `XXS`: 1; Sol medium; Opus medium
  - `XS`: 1; Sol high; Opus medium
  - `S`: 1; Sol xhigh; Opus high
  - `M`: 2; Sol xhigh + Opus medium; Neon medium
  - `L`: 2; Sol xhigh + Opus high; Neon high
  - `XL`: 3; Astra high + Opus high + Neon medium; Sol xhigh, then Fable medium
  - `XXL` (the ceiling; stall step-up note superseded 2026-12-05): 3; Astra xhigh + Fable high + Neon high; Sol xhigh, then Opus xhigh
  - (rejected: Sol and Astra both seated at `XL`; Sol at `XL` with Astra first appearing at `XXL`; Astra ahead of Sol on `M`–`L`; no Neon on any level)
  - Amended 2026-12-03 (maintainer): Codex and Claude only, keeping Neon's usage for the maintainer. On heads two or more seats reviewed since 2026-11-30, Neon raised 0.30 valid findings per PR that no other seat raised, against Sol's 1.76, Astra's 1.46, and Opus's 1.07, and returned none on 69% of them; on three-seat heads Fable raised 0.44 to Opus's 0.60 at several times the cost, while Sol beside Astra raised 1.62, so the third seat stays as a second Codex seat. `M`: Sol xhigh + Opus medium; `L`: Sol xhigh + Opus high; `XL`: Astra high + Opus xhigh + Sol xhigh; `XXL`: Astra xhigh + Opus xhigh + Sol xhigh; no level from `M` up falls back. Neon and Fable still advise.
  - Amended 2026-12-04 (maintainer): Cap `XL` and `XXL` at two seats (one Codex + one Claude), dropping Sol's third seat, and run Round 2+ in fresh scoped CLI sessions rather than resuming prior-round transcripts. Across 79 shared PRs where both Astra and Sol ran, 61.3% of Sol's findings overlapped with Astra and Sol added only 5 unique `high` findings against 132 unique `medium` findings (77 in Round 2+) and 16 sole Round 2+ blocker rounds; meanwhile resumed later-round transcripts grew 3.6x-3.8x in token spend per round by Round 7-8. `XL`: Astra high + Opus xhigh; `XXL`: Astra xhigh + Opus xhigh. Keep `third` in parsers and historical telemetry only.
  - Amended 2026-12-05 (maintainer, `/quest-plan`, see [two cross-family seats](https://github.com/kixel-ai/quest/pull/1441)): Seat two cross-family reviewers (1 Codex + 1 Claude, zero fallback, never mixing Opus+Fable or Sol+Astra, no Neon on reviews) on every level `XXS`–`XXL` (`XXS`: Sol medium + Opus low; `XS`: Sol medium + Opus medium; `S`: Sol high + Opus medium; `M`–`XXL` unchanged) and replace the first-model skip on `REVIEWS` with deterministic per-PR `25% -1 / 25% +1 / 50% nominal` rung exploration (clamped to `XXS`..`XXL`). No arm field goes on the wire because each posted round already names its `level`, `model`, and `effort`.
  - Amended 2026-12-07 (maintainer, after the review-stats audit): ✅ Sol xhigh replaces Astra as the Codex seat on `XL`, and the `XXS` and `XXL` levels are deleted, so review levels are the sizes `XS`..`XL` and the tier and `±1` draw clamp to them (`XL`: Sol xhigh + Opus xhigh; `XS` low-risk PRs review at `XS`, Opus medium). On PRs the `±1` draw sent from nominal `L` up to `XL` or from nominal `XL` down to `L` (2026-12-06 to 12-07, 52 Sol and 32 Astra PRs), Sol xhigh's findings were fixed 1.92 times per PR to Astra high's 1.69, with 0.65 high-severity findings per PR to 0.53, at about 60% of Astra's cost per PR. Escapes were not yet judgeable. Advice keeps Astra as its last fallback (rejected: keeping Astra xhigh on `XXL`; `XXL` identical to `XL`; Sol on advice).

Standing from 2026-11-28: a PR's level never lowers mid-PR; unique valid findings are tracked per seat; the ceiling is recalibrated every N PRs.

[kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999) landed the levels, the review ladder in `REVIEWS`, and the level floor, held per PR, in `packages/cli/src/models.ts` and `packages/cli/src/review.ts`; [kixel-ai/quest#1441](https://github.com/kixel-ai/quest/pull/1441) replaced its fallthrough and first-model exploration arm with two seats on every level and a `±1` rung draw (`reviewShift`), which the report and `--json` print as `explored`. What remains:

- `packages/cli/src/review-record.ts`: send `level`, which `ReviewRun` has carried since [kixel-ai/quest#1006](https://github.com/kixel-ai/quest/pull/1006), from `Reviewed` once kixel.quest stores it; its strict parser rejects a run carrying it until then.
- `packages/cli/src/usage.ts`, on [usage reviews](/quest/m0/telemetry/usage-reviews.md)' reader of posted runs:
  - each seat's unique valid findings: findings on a multi-seat head that no other seat raised and that a later round fixed rather than refuted. Agent's recommendation: two seats raised the same finding when they name the same file and their lines lie within 3 of each other.
  - per level, by the model and effort that actually reviewed each seat: first-round findings, fix rate, 7-day escapes, and cost. Count every run, one a fallthrough seated, one a `--harness`, `--model`, or `--effort` override named, and one by an older release alike, since each posted round names the model and effort that ran; recompute no arm and leave no run out, as the 25% skip only gives the level's other models samples ([maintainer, 2026-11-28](https://github.com/kixel-ai/quest/pull/1014#issuecomment-7248801040)).
  - Agent's recommendation: every 30 PRs reviewed at `XL`, which are too rare for a daily readout, print each `XL` seat's cost, unique valid findings, and escapes, for the maintainer to keep or change the panel.

Tests: a posted run carries what `Reviewed` holds; `quest usage` counts a finding two seats raised as unique to neither, and reports each level's results by the model and effort that reviewed, a fallthrough's and an override's included.

## Waiting

- ClickHouse ingest rollout: before enabling the sender, verify against `POST /ingest/reviews` (with `QUEST_INGEST_TOKEN`) and `POST /api/query` (with `QUEST_QUERY_TOKEN`) in [push-first ingest](https://github.com/kixel-ai/quest/pull/1258) that a review run carrying `level` is stored and read back cleanly.

## Required

- [Usage reviews](/quest/m0/telemetry/usage-reviews.md) - reads a PR's posted review runs into `quest usage`

## Related

- [Cross-host score-progress stall detection](/quest/m0/advise-stop-sender.md) - persists scores, levels, and tiebreaker disputes across hosts
- [Model check](/quest/m1/model-check.md) - tracks findings, fix rate, spend, and escapes

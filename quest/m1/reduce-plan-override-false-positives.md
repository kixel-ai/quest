# [S] Reduce false-positive plan_override askFirst triggers

## Goal

Tighten `plan_override` prompt criteria and explicit no-quest framing in `packages/protocol/src/constants.ts` and `packages/cli/src/review/prompt.ts`—backed by an audit of the 136/710 `plan_override` corpus—so add-only quest-planning PRs and non-quested polish PRs stop false-tripping `plan_override` while preserving fail-closed enforcement for genuine overrides of settled quests, Goals, or recorded decisions.

Non-goals: repo-local `REVIEW.md` overrides, untrusted branch-name or PR-title deterministic exemptions in `pr-policy.ts`, removing `plan_override`, changing the wire `askFirst` schema across deployed boundaries (`server-skew`), weakening fail-closed `askFirst === null` blocking, or editing `packages/cli/assets/REVIEW.md`.

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` `#3026`): ✅ create a standalone `[S]` quest (explicitly deferred out of `/quest/m1/slim-skills-guide-and-review-dedup.md`) that audits the ClickHouse corpus and sharpens `ASK_FIRST.plan_override` and no-quest prompt framing without changing the wire schema or deterministic gates (rejected: repo-local `REVIEW.md` overrides; untrusted branch/title deterministic exemptions in `pr-policy.ts`; removing `plan_override`; wire `askFirst` schema changes across deployed boundaries).

- **Audit the 136/710 `plan_override` corpus first:**
  - Sample the 136 `plan_override` runs in ClickHouse (`quest query` over `v_review_rounds`) to classify false positives vs. true positives (add-only quest-planning PRs vs. edits to settled quests vs. non-quested UI/code polish vs. genuine overrides) and ground the refined wording in observed triggers.
  - Never exempt PRs by untrusted branch name (`quest-plan/*`) or PR title (`docs(quest)`).
- **Add explicit no-quest framing (`packages/cli/src/review/prompt.ts:128-133`):**
  - Update `questParts()` so when `questOf()` returns `null`, the prompt explicitly states that no base quest is attached to this branch (instead of silently omitting `<quest>`), and clarifies that untracked-feature gating is enforced outside `plan_override`.
- **Refine `plan_override` wording (`packages/protocol/src/constants.ts:26`, `packages/cli/src/review/prompt.ts:39-44`):**
  - Tighten `ASK_FIRST.plan_override` and `GATES` so `plan_override` fires only when the diff contradicts or drops part of an existing settled quest `Goal`/`Plan` or a recorded maintainer decision (`docs/decisions/`, base quest, or verified write-access comment) without a covering decision—not merely because no quest is attached or because new quest plans are being added.
- **Preserve wire contract, fail-closed gates, and `REVIEW.md`:**
  - Keep `askFirst: AskFirst[]` unchanged on the wire (`packages/protocol`, `packages/server`, GitHub review status).
  - Keep `packages/core/src/pr-policy.ts`, `packages/land/src/land-gates.ts`, and `packages/cli/src/review/verdict.ts` fail-closed (`askFirst === null` continues to block; `#2831`/`#2833`/`#2869` gates untouched).
  - Avoid editing `packages/cli/assets/REVIEW.md`.
- **Verification:**
  - Add unit tests covering prompt rendering with and without `<quest>` and the updated `plan_override` wording.
  - Run `just gate`.

## Closes

- [#3026](https://github.com/kixel-ai/quest/issues/3026)

## Related

- [Slim composed skills, delete hook-enforced guide prose, and deduplicate REVIEW.md](/quest/m1/slim-skills-guide-and-review-dedup.md) - complementary `REVIEW.md`/`prompt.ts` deduplication tracked separately

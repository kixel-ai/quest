# [S] Fix parseCost fenced-code false positives, STAND_IN cache thrashing, and routine.ts TooComplex crashes

## Goal

Fix three verified regressions from `#3105`'s Markdown complexity bound so legitimate PR bodies with fenced code/logs are never locked as `TooComplex`, hostile PR bodies do not thrash `parseCost()` ~40× across readers, and a single unreadable quest file cannot abort `quest next` or `headGates()`.

Non-goals: weakening `PARSE_BUDGET` or disabling `TooComplex` protection on hostile non-fenced Markdown.

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ fix all three `#3105` defects together in one `[S]` `m0` quest.

- **Track top-level fenced code blocks safely in `parseCost()` (`packages/core/src/doc.ts:562-615`):**
  - Apply the linear `O(n)` fence discount **only** where the scanner provably matches `micromark`: top-level fenced code blocks (no open list item, blockquote, or HTML block—e.g. a blank-line/document boundary with no active container prefix), valid opening fence (`` ``` `` / `~~~`, length `>= 3`, up to 3 leading spaces, and for backtick fences an info string containing **no** backticks), and closing fence matching the same char with length `>= opening` and **only** trailing whitespace.
  - Whenever a fence marker appears inside a list item, blockquote, HTML block, or carries an invalid info string, do **not** open a discounted fence—charge full `block.marks ** 2` cost so hostile Markdown like `- a\n  \`\`\`\n<60 KB unindented nesting>` can never slip past `PARSE_BUDGET`.
  - Add regression tests in `packages/core/test/parse-cost.test.ts` proving a top-level 400-line fenced JSON block (32 KB) and 600-line fenced log block stay well under `PARSE_BUDGET`, AND add list-nested fences, HTML-block fences, backtick-in-info-string fences, and non-whitespace closing lines to `NESTED` and the instrumented `fast-check` alphabet to prove `markdown()` remains bounded on every adversarial form.
- **Pre-parse `STAND_IN` once (`packages/core/src/pr-body.ts:52-88`):**
  - Pre-parse `STAND_IN` into a module-level constant `STAND_IN_TREE` instead of routing `STAND_IN` through `parsed()`, which currently evicts the unreadable `body` from the 1-entry `last` cache on every call (causing 7 sequential reader calls in `packages/server/src/shared/webhook.ts:79-82,108` to re-run `parseCost(body)` and re-parse `STAND_IN` every time).
  - Add a unit test verifying repeated reader calls (`handedBack`, `afkUnsure`, `models`, `causedBy`, `listsReview`) on an unreadable body hit the cache and run `parseCost()` once.
- **Catch `TooComplex` in `packages/cli/src/pr/routine.ts:127,154,157,196`:**
  - Catch `TooComplex` when parsing PR-head quest files in `settledQuest()`, `parked()`, and `holding()`, failing closed to non-routine / `"not_exempt"` so one complex quest file in an open PR never crashes `gather.ts:242`'s `Promise.all` or `landing-gates.ts:218`'s `exempt()`/`headGates()`.
  - Add regression tests covering a `TooComplex` quest file during `quest next` gather and `exempt()`.
- **Verification:**
  - Run `just gate`.

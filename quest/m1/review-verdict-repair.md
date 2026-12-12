# [S] Repair malformed reviewer verdicts with one schema-only follow-up turn

## Goal

When `verdict()` rejects a reviewer seat's reply in `reviewWith()`—whether because a proxied `model_provider` ignores `--output-schema` and returns wrong field names (such as `number`/`status` instead of `finding`/`disposition` in `earlier`) or because any reviewer violates `verdict()`'s semantic invariants (such as missing `carries` or misnumbered `earlier` entries)—send at most one schema-only repair turn in the same CLI session before failing, and fail explicitly without saving round state if the repaired reply still fails `verdict()`.

Non-goals: silently translating or coercing mismatched field names (such as `status` → `disposition`), adding startup probes to guess proxy capabilities, adding retries beyond one repair turn, or changing `ask()`'s existing cross-model failover for cross-checks and tiebreakers.

## Plan

Decided 2026-12-12 (maintainer, `/quest-import` of [kixel-ai/quest#1907](https://github.com/kixel-ai/quest/issues/1907)): ✅ add one schema-only repair turn in the same session quoting the validation error and JSON schema on `verdict()` failure, then fail explicitly if it still fails (rejected: startup provider refusal; closing as proxy-only).

Implementation design (`packages/cli/src/review.ts`, `test/review-accept.test.ts`):

1. **Validate inside `reviewWith()`'s `try` block and run at most one repair turn (`packages/cli/src/review.ts:5139-5200`):**
   - Move `verdict(reply, earlier.length, first)` inside the `try` block after `session` is established (works for both first-session `!same` rounds after `reviewer.resume(..., prompts.report)` and later-round `same` rounds after `reviewer.ask(...)`, since both `codex` and `claude` support `reviewer.resume(context, session, prompt)`).
   - Keep `context` unchanged on the repair turn (preserving `--add-dir` / `readable` prompt-cache alignment and the same `head`, `base`, `seat`, `earlier`, and `first` values) and record the repair turn's usage via `step(..., "findings")` so no `Usage["turn"]` wire change is needed and `finally` still queues telemetry for the session even if repair fails.
   - If `verdict()` throws on the first reply, call `step(reviewer.resume(context, session, repairPrompt), "findings")` once and re-run `verdict()` on the repaired reply. If the repair turn throws or its reply still fails `verdict()`, let the error propagate without saving round state, marking the seat complete, or mutating carried-finding identity (preserving [kixel-ai/quest#1318](https://github.com/kixel-ai/quest/pull/1318) and [kixel-ai/quest#1253](https://github.com/kixel-ai/quest/pull/1253) so the range stays eligible for retry).
2. **Schema-only repair prompt (`packages/cli/src/review.ts`):**
   - Quote the field-level `verdict()` error message (not a dump of the raw malformed reply, which is already in the resumed session) and embed the exact `replySchema` JSON (`JSON.stringify(replySchema)`).
   - When `earlier.length > 0`, remind the reviewer of the exact `earlier` finding numbers (`first`..`first + earlier.length - 1`) and that each `open` entry in `earlier` must pair with an above-`low` finding carrying that number in `carries`.
   - Instruct the reviewer to read no files, run no commands, and only reformat its already-completed review into JSON matching the schema without re-reviewing.
3. **Verification (`test/review-accept.test.ts`):**
   - Malformed reply (`earlier` using `{"number", "status", "reason"}`, or non-JSON prose) followed by a valid repair turn succeeds, saves the round once, and records combined turn usage on the same session (covering both `!same` and `same` paths).
   - Malformed reply followed by a second malformed reply runs at most one repair turn, exits non-zero with the validation error, saves no round state, and leaves the head eligible for retry (update existing single-reply failure assertions in `test/review-accept.test.ts:103-122` if needed to assert the bounded retry count).
   - Malformed reply followed by a syntactically valid JSON repair that omits/misnumbers an `earlier` finding or drops `carries` on an `open` finding still fails explicitly without saving round state.
   - `just check` and `just test` pass.

## Closes

- [#1907](https://github.com/kixel-ai/quest/issues/1907)

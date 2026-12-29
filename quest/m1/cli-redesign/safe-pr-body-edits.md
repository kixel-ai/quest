# [M] Protect PR governance sections in quest pr edit and validate PR bodies at write time

## Goal

Close raw PR-body overwrite bypasses by routing `quest pr edit --body` through `patchBody` optimistic concurrency, refusing edits or PR creations that corrupt or strip governance sections (`## Waiting`, `## Decisions`, `## Review`, `## Models` `Size:`, malformed `## Caused by` / `## Waiting`, `Implementer:` lines), adding section-scoped `--section` editing, and blocking raw `gh pr edit --body` / `--body-file` in `quest hook`.

Non-goals: changing how `quest pr decide`, `quest pr caused-by`, `quest pr hold --checkpoint`, or `quest pr ready` mutate their own sections, or restricting `gh pr edit` flags that do not modify the PR body (such as `--title`, `--base`, or `--add-label`).

## Plan

Decided 2026-12-28 (afk, `/quest-afk`):

- ✅ **Route `quest pr edit --body` through `patchBody()` with conflict detection and governance-preservation validation in `packages/core/src/pr-body.ts`.** Today `quest pr edit --body` (`packages/cli/src/commands/pr/edit.ts` -> `packages/cli/src/pr/writes.ts:75-87`) sends a blind raw `PATCH /pulls/<n>`, silently clobbering concurrent `quest pr decide`, `quest pr caused-by`, or `quest pr hold --checkpoint` writes. Worse, deleting `## Waiting` via `quest pr edit` lets a subsequent `quest pr ready` (`packages/cli/src/pr/hold.ts:404-418`) skip adding `quest:awaiting-pick` and auto-merge the PR unpicked; raw edits can also drop `AFK (unsure):`, `Orchestrator:`/`Agent:`/`AFK:` decisions, or `## Caused by` lines, forge `- Maintainer:` entries, delete cited `## Review` locations, lower or drop `## Models` `Size:`, or inject `Implementer:` lines. Because `patchBody()` only preserves concurrent edits when the callback is a relative patch (a constant full-body replacement callback would still clobber a concurrent edit on retry), full-body replacements also check that no concurrent edit changed `before` (and refuse dropping any existing `## Decisions` entry or `## Caused by` line), while `--section` replacements transform only the targeted section cleanly inside `patchBody` (rejected: deleting `quest pr edit --body` altogether, which breaks legitimate summary rewrites; allowing `quest pr edit` to drop `## Waiting` when every item is checked off, which would still bypass `quest:awaiting-pick`; blocking fixes to unparseable `## Review` items that have no `path:line` citation yet).
- ✅ **Add `--section <Summary|Validation|Review|Models>` to `quest pr edit`.** Giving agents a section-scoped replacement op via `patchPrBody` avoids re-sending and accidentally mangling untouched governance sections (`## Decisions`, `## Waiting`, `## Caused by`) when updating `## Validation` or the PR summary. Refuse `--section` for `Decisions`, `Waiting`, and `Caused by` with pointers to `quest pr decide`, `quest pr hold --checkpoint` / `quest pr ready`, and `quest pr caused-by` (rejected: allowing `--section Decisions` or `--section Waiting`, which would re-open the same bypasses).
- ✅ **Validate `quest pr create` bodies at creation time and deny raw `gh pr edit` body writes in `quest hook`.** Failing malformed `## Caused by` lines, malformed `## Waiting` choice lists, `Implementer:` lines, and unasked agent-session `Maintainer:` entries at `quest pr create` catches mistakes immediately rather than at landing time; denying `gh pr edit` with `-b`/`--body`/`-F`/`--body-file` in `packages/cli/src/quest/rules.ts` (askable with `QUEST_USER_ASKED=1`) prevents agents from routing around `quest pr edit`'s guards (rejected: guarding only `quest pr edit` while leaving `gh pr edit --body` open in hooks).

Implementation details:

1. **Pure PR-body validation and section replacement (`packages/core/src/pr-body.ts`):**
   - Add `replaceSection` to `PrBodyOp` / `patchPrBody` for `Summary` (replacing `## Summary` if present, or inserting `## Summary` after any leading `Claims ...` / `Supersedes:` preamble and before the first `## ` heading so preamble markers are never overwritten), `Validation`, `Review`, and `Models`, preserving all other bytes verbatim.
   - Add `validatePrBodyWrite(after: string, options: { before?: string; allowGovernanceBypass: boolean }): string[]` returning human-readable refusal reasons:
     - **Always enforced (both create and edit, human and agent):**
       - `causedByRefused(after) !== null` (malformed `## Caused by` culprit line),
       - any `handBackItems(after)` item with `problems.length > 0` (malformed `## Waiting` choice list),
       - `models(after).implementers.length > 0` (`Implementer:` lines are forbidden in `## Models`).
     - **Enforced when `!allowGovernanceBypass` (agent session without `QUEST_USER_ASKED=1`):**
       - On create (`before === undefined`): any `Maintainer:` entry in `decisions(after)` (must use `quest pr decide --by maintainer` with `QUEST_USER_ASKED=1`).
       - On edit (`before !== undefined`):
         - removing `## Waiting` (`handedBack(before) && !handedBack(after)`) or deleting an unchecked `## Waiting` item without checking it off as `- [x]` (checking off `- [ ]` -> `- [x]` remains allowed; dropping `## Waiting` belongs exclusively to `quest pr ready`),
         - adding, removing, or modifying any `Maintainer:` entry, or removing/relabeling any `AFK (unsure):` entry in `decisions(before)` vs `decisions(after)` (belongs to `quest pr decide`), and removing any existing `Orchestrator:`, `Agent:`, or `AFK:` decision or any existing `## Caused by` culprit entry present in `before`,
         - dropping any already-cited location in `## Review` (compare per-item valid parsed locations — `reviewPlace(item)` filtered by the same `!/^:\d+(?:-\d+)?$/` check `reviewPlaces()` applies — in `before` vs `after`, rather than raw item text, so an agent can fix or reword a malformed `## Review` item that had no valid `path:line` citation yet, including a bare `:12`, while never silently removing a validly cited location),
         - dropping any `Supersedes:` line present in `before` (which breaks `quest-land` supersession of contributor takeovers and parked drafts),
         - dropping `Size:` from `## Models` or lowering it below `recordedSize(before)` when `recordedSize(before) !== null`.
2. **CLI write commands (`packages/cli/src/commands/pr/edit.ts`, `packages/cli/src/commands/pr/create.ts`, `packages/cli/src/pr/writes.ts`, `packages/cli/src/pr/body.ts`):**
   - Add `--section <name>` (`Summary`, `Validation`, `Review`, `Models`) to `quest pr edit` (requires `--body` or `--body-file`; rejects `Decisions`, `Waiting`, `Caused by` with the dedicated command name).
   - Route `quest pr edit --section` through `patchBody` using the incremental `replaceSection` op (preserving concurrent edits to all other sections cleanly) and running `validatePrBodyWrite(next, { before, allowGovernanceBypass })` inside the callback.
   - Route full-body `quest pr edit --body` / `--body-file` through `patchBody` with `validatePrBodyWrite(next, { before, allowGovernanceBypass })` inside the callback AND reject concurrent overwrites: if `patchBody` detects `written.replaced !== initialBody` on a full-body replacement (where the callback cannot merge another session's concurrent edit), restore `written.replaced` and throw `Refusal` telling the caller to reread the PR body or use `--section`. Keep title-only `quest pr edit --title` using `PATCH` without rewriting the body.
   - Compute `allowGovernanceBypass = envSessions(process.env).length === 0 || process.env.QUEST_USER_ASKED === "1"`.
   - In `quest pr create`, validate `validatePrBodyWrite(text, { allowGovernanceBypass })` before calling `writes.open(...)`, throwing `Refusal` on violation.
3. **Hook guard for `gh pr edit` (`packages/cli/src/quest/rules.ts`):**
   - Add a `ghPrEdit` rule (askable with `QUEST_USER_ASKED=1`) that denies `gh pr edit` when passed `-b`, `--body`, `-F`, or `--body-file` (handling combined short flags and `=` values as `ghIgnoresStdin` does), directing callers to `quest pr edit`, `quest pr decide`, `quest pr caused-by`, or `quest pr ready`. Allow `gh pr edit` without body flags (`--title`, `--base`, `--add-label`, etc.).
4. **Docs and verification:**
   - Update `docs/pull-requests/pr.md` with `--section` and write-time guards.
   - Add unit tests in `packages/core/test/pr-body.test.ts` (all governance transitions, checking off `- [x]` allowed, dropping `## Waiting` refused, lowering `Size:` refused, `Implementer:` refused, `--section` byte-for-byte preservation), `packages/cli/test/` (`quest pr edit` concurrency + refusal, `quest pr create` refusal), and `packages/cli/test/{rules,hooks-rules}.test.ts` (updating the `gh pr edit --body` assertions for the new `ghPrEdit` denial).
   - Run `just check` and `just test`.

## Related

- [Default quest pr land to auto-land and require QUEST_USER_ASKED=1 for human-only CLI overrides](/quest/m1/cli-redesign/fail-closed-human-attestation.md) - protects `quest pr decide --by maintainer` and `quest pr land --pick`
- [Prevent quest review --size downgrades and unasked --new resets over open findings](/quest/m1/cli-redesign/review-level-and-reset-guards.md) - complements `## Models` `Size:` preservation

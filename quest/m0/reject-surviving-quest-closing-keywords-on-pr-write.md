# [S] Reject surviving-quest closing keywords on PR writes

## Goal

Validate PR-body writes in `quest pr create`, `quest pr edit`, and `quest pr decide` against surviving-quest ownership before mutating GitHub, while keeping `## Decisions` immutable and preserving `quest pr ready` and `quest pr land`'s fail-closed check.

Non-goals: weakening `validatePrBodyWrite`'s `## Decisions` immutability guard, adding a new CLI sanitize subcommand or flag, or adding prose rules to `packages/cli/assets/skills/import.md` (`VISION.md`: mechanical gates over prose).

## Plan

Decided 2026-12-29 (`/quest-import` of [kixel-ai/quest#2940](https://github.com/kixel-ai/quest/issues/2940)):

- ✅ Add pre-write surviving-quest closing-keyword validation across `quest pr create`, `quest pr edit`, and `quest pr decide` (Option B), keeping `## Decisions` immutable with zero new CLI surface and zero skill prose edits (alternatives: relaxing `validatePrBodyWrite` to let agents rewrite `- Triage:` / `- Agent:` lines, which weakens decision-immutability governance; adding a bespoke closing-keyword sanitize command; relying on prose reminders in `import.md`).

### Implementation

1. **Dedicated surviving-quest closing-keyword validator (`packages/cli/src/pr/landed.ts:246-265, 279-481`):**
   - Extract the safe read-only git object fetch helper from `landingCheck` (`landed.ts:289-325`: borrowing a writable non-shallow git common dir or creating and cleaning a temporary bare repository, with `hooks: false`, `x-access-token` basic auth via `GIT_CONFIG_COUNT`, and `tidy()`) so a new exported `closingCheck(root)` (`ClosingCheck`) shares it cleanly.
   - Support both existing PRs (passing `sha`, fetched from `remote` as `landingCheck` does) and pre-open `quest pr create` checks (passing `branch` and optional `headRemote`, resolving `refs/heads/<base>` on `remote` and `refs/heads/<branch>` on `headRemote ?? remote` via `ls-remote` and fetching each commit from its own remote so fork PRs work before GitHub hosts the fork commit on the base repository).
   - **Zero-network fast path:** short-circuit immediately to `[]` with zero git or network calls whenever `closing.size === 0`; also return `[]` when `!hasQuests(dir, base) && !hasQuests(dir, tip)`.
   - Share `landingTree` (`landed.ts:383-396`) and the surviving-quest half of `closingFindings` (`landed.ts:404-481`) — covering quests in `after` owning an issue in `closing` (including newly added quests on `tip`), quests in `before` surviving at the same path even with `## Closes` removed, and removed quests replaced in `after` via `questAdditions` rename/same-filename matching, `questIdentity` normalized title/goal matching, or `issueReferences`.
   - Explicitly **skip** `owedIssues` (`landed.ts:487-502`), `landed()`, `treeCheck()`, and `committedImportWaits()` so drafts and intermediate edits with missing `Closes` or unrelated quest lint issues are never blocked.
   - **Never bypass under `allowGovernanceBypass` / `QUEST_USER_ASKED=1`:** GitHub auto-closes the referenced issue on merge even when a human authored the PR body.

2. **Wire pre-write checks into `quest pr create`, `quest pr edit`, and `quest pr decide`:**
   - **`quest pr create` (`packages/cli/src/commands/pr/create.ts:34-58`):** after `checkBodyWrite(text)` and resolving `up.github` (`repository`, `head`, `defaultBranch`), compute `closing = issueReferences(text, "${repository.owner}/${repository.repo}", true)` (`packages/core/src/issues.ts:9-67`). When `closing.size > 0`, run `closingCheck(root())` with `remote` (`repository`), `headRemote` (`head`), `base` (`options.base ?? defaultBranch`), `branch`, and `token = await gitHubWriteToken(deps.github())`, throwing `Refusal` before `writes.open()`. Leave internal `writes.open()` callers (`start.ts`, `park.ts`, and `takeover.ts` which copies a contributor's body) unblocked.
   - **`quest pr edit` (`packages/cli/src/commands/pr/edit.ts:9-54`, `packages/cli/src/pr/body.ts:85-120`, `packages/cli/src/pr/writes.ts:38-50, 92-129`, `packages/cli/src/commands/forge.ts:201-212`):**
     - Pass `closingCheck(root())` into `GitHubWrites` from `forge.ts:206-211` (optional constructor argument defaulting to a no-op `async () => []` so direct `new GitHubWrites(...)` unit tests keep working unchanged).
     - Update `patchBody` (`packages/cli/src/pr/body.ts:85-120`) to read `state`, `base.ref`, `head.ref`, and `head.sha` from the existing `GET /repos/.../pulls/<n>` response (zero extra REST calls) and run an optional async `beforeWrite(edited, before, meta)` callback after synchronous `edit(body, body)` (and after the `edited === body` no-op guard) and before sending `PATCH`.
     - In `writes.edit()` (`writes.ts:96-119`), validate before `PATCH` unconditionally (ignoring `allowGovernanceBypass`): check `issueReferences(edited, repo, true)` for full-body replacement (`section === undefined`), and `issueReferences(body, repo, true)` on the caller's supplied section text for `--section <name>` edits so an unrelated `--section` edit is not blocked by a pre-existing closing keyword elsewhere in the body. Skip when `closing.size === 0` or `meta.state !== undefined && meta.state !== "open"`. On refusal, neither body nor title `PATCH` runs.
   - **`quest pr decide` (`packages/cli/src/commands/pr/decide.ts:54-89`, `packages/cli/src/pr/writes.ts:131-135`):**
     - In `writes.patch(pull, ops)`, compute `closing` across the ops' newly introduced text (`append`: `op.item` + `op.choices`, `settle`: `op.text` when non-null, `prepend`/`replaceSection`: `op.text`, `cause`: `op.caused.why`) and pass the same `beforeWrite` validator to `patchBody`.
     - Appending a decision or settling with `--text` refuses accidental closing keywords targeting surviving quests before `PATCH` (and before `--comment` posts); settling without `--text` (`text: null`) introduces no new text, listing unsettled items still exits synchronously before `beforeWrite`, and `quest pr caused-by` (`packages/cli/src/commands/pr/caused-by.ts:70`) gets the same guard automatically with zero cost when `closing.size === 0`.

3. **Preserve `## Decisions` immutability, ready/land checks, and recovery guidance:**
   - Keep `validatePrBodyWrite`'s `## Decisions` immutability guard (`packages/core/src/pr-body.ts:439, 496-567`, specifically lines `537-548`) unchanged.
   - Keep `quest pr ready` (`packages/cli/src/pr/hold.ts:308-365`) and `quest pr land` (`packages/cli/src/pr/hold.ts:616-620`) fail-closed `landingCheck` intact to catch post-write races (e.g., `base` later adds a quest owning `#N`, or a follow-up push stops deleting a quest it originally deleted).
   - Format pre-write refusals to tell callers to wrap literal keyword phrases in inline backticks (e.g., `` `close #N` ``) or rephrase them, and include a concise recovery hint on surviving-quest refusals (preserving the `"survives the merge"` wording checked by `packages/cli/test/hold-ready.test.ts:223`) noting that if a post-write race leaves a keyword inside an existing `## Decisions` line, a maintainer can repair it via `QUEST_USER_ASKED=1 quest pr edit` (or `quest pr edit` outside an agent session).

4. **Docs (`docs/pull-requests/pr.md:38-62`):**
   - Document pre-write surviving-quest closing-keyword validation for `quest pr create`, `quest pr edit`, and `quest pr decide` (including that `QUEST_USER_ASKED=1` does not bypass it, how to backtick or rephrase literal references, and the maintainer `quest pr edit` recovery path for post-write races in `## Decisions`).

### Verification

- Add unit and integration tests in `packages/cli/test/landed.test.ts`, `packages/cli/test/forge-writes.test.ts`, and `packages/cli/test/pr-body-writes.test.ts` (plus `packages/core/test/pr-body.test.ts` if needed) covering:
  - `closingCheck` in `packages/cli/test/landed.test.ts`: zero-network/zero-git fast path when `closing.size === 0`; refuses surviving quest on `base`, newly added quest on `tip`, quest that dropped `## Closes`, and moved/rewritten replacement quest (Git rename, filename match, title/goal identity, issue reference); allows genuinely deleted quests; skips `owedIssues` and unrelated quest lint errors; resolves `branch` on a separate fork `headRemote` when `sha` is omitted.
  - `quest pr create`: refuses unbackticked `close #N` / `fixes #N` prose targeting a surviving quest (including under `QUEST_USER_ASKED=1`) before `POST /pulls`; allows backticked `` `close #N` `` and non-closing `#N` references; handles fork `quest pr create`.
  - `quest pr edit`: refuses surviving-quest closing keywords on full-body and `--section` edits (including under `QUEST_USER_ASKED=1` and outside agent sessions) before sending any `PATCH`; allows an unrelated `--section` edit when a pre-existing closing keyword exists elsewhere in the body; allows a maintainer (`QUEST_USER_ASKED=1` or non-agent) to repair a pre-existing closing keyword in `## Decisions`; skips closed PRs; preserves zero extra fetches for existing `forge-writes.test.ts` mocks when `closing.size === 0`.
  - `quest pr decide`: refuses closing keywords in `--text` for both `--by <who>` appends and `--settle-afk --index N --text` (without posting `--comment`, even under `QUEST_USER_ASKED=1`); allows backticked `` `close #N` ``, non-closing `#N`, and `--settle-afk --index N` without `--text`.
  - Confirm `quest pr ready` and `quest pr land` still refuse surviving-quest closing keywords (`packages/cli/test/hold-ready.test.ts`) and surface the recovery hint.
- Run `just check` and `just test`.

## Closes

- [kixel-ai/quest#2940](https://github.com/kixel-ai/quest/issues/2940) - prevents accidental closing keywords targeting surviving quests from entering PR bodies and deadlocking edits

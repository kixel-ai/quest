# [M] Check wait liveness and expose malformed waits in quest waiting

## Goal

`quest waiting --json` exposes malformed `## Waiting` choice-list `problems` on draft PR hand-backs instead of only warning to stderr, and `quest waiting --check` deterministically checks referenced GitHub PRs/issues (merged/closed), deleted `/quest/...` links in draft hand-backs, and past ISO dates/timestamps across quests and open drafts, reporting structured liveness evidence so stale waits surface without an LLM scanning prose.

Non-goals: running arbitrary shell commands from wait prose, treating partial reference evidence as automatic clearance of a broader wait condition, or replacing `/quest-run` subagents for non-GitHub outside checks (such as live API probes or vendor docs).

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan`):

- **Deterministic wait checks.** ✅ Add `quest waiting --check` (and always expose draft `problems` in `quest waiting --json`) to batch-verify referenced GitHub PRs/issues, deleted `/quest/...` links, and past ISO dates/timestamps, surfacing stale evidence and malformed-choice problems in JSON and plain output (rejected: running GitHub lookups by default on every `quest waiting` call; `problems` only without deterministic liveness checks).

Implementation notes:

- In `packages/core/src/core/waiting.ts` and `packages/core/src/core/unblocked.ts`, attach `problems: WaitProblem[]` from `readDraftWait` on draft PR items in `quest waiting --json` (quest-tree files with malformed choice lists already fail `quest check` before `quest waiting` prints, so tree items carry no problems).
- Extract references from each wait item's raw Markdown AST / source — **including Markdown link destinations** (`[display](/quest/...)` and `[label](https://github.com/...)`) rather than scanning flattened display text alone (`Wait.text` drops link URLs), while keeping `Wait.text` human-readable.
- For `quest waiting --check`:
  - Extract GitHub PR/issue URLs (`https://github.com/<owner>/<repo>/(pull|issues)/<n>`), shorthand `owner/repo#N`, bare `#N` (resolved against the current repository's upstream), `/quest/...` paths (from draft hand-backs and plain-text paths), and future-facing ISO dates/timestamps (`YYYY-MM-DD` / RFC 3339 attached to wait conditions such as `until`, `after`, `no earlier than`, or `before`, ignoring historical timestamps like `Decided 2026-12-01` or `as of 2026-12-04`).
  - Batch GitHub PR/issue lookups (GraphQL aliases per repository, falling back to REST on rate limit/error); treat unreadable/404 external repos as an unverified warning rather than failing the whole command.
  - Check `/quest/...` references from draft hand-backs against the fetched upstream default branch's tree (since `quest check` already guarantees valid quest-tree links locally): a missing path emits `quest-done`.
  - Surface structured `evidence` on each checked wait item in `--json` (e.g. `{ kind: "pr-merged" | "pr-closed" | "issue-closed" | "quest-done" | "date-passed", ref: string, detail?: string }`) and a compact marker in plain output. Treat these strictly as **evidence**, never automatic proof that the full stated condition cleared (for example, a closed upstream issue does not prove a fixed release shipped or was pinned); `/quest-run` skips extra outside verification only when the evidence proves the entire stated condition, and otherwise routes flagged items first to its read-only verifier.
- Update `assets/skills/run.md` to run `quest waiting --check --json` in Round 1 and prioritize flagged drafts for verification or `/quest-iterate`.
- Keep `README.md` `--help` examples synced and add tests covering Markdown link-destination extraction, URL/shorthand parsing, batched GraphQL lookups, deleted quest links on draft hand-backs, date-condition matching, unreadable-repo handling, and draft `problems` JSON output.

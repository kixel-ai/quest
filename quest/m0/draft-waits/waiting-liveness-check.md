# [M] Check wait liveness and expose malformed waits in quest waiting

## Goal

`quest waiting --json` exposes malformed `## Waiting` choice-list `problems` per item instead of only warning to stderr, and `quest waiting --check` deterministically checks referenced GitHub PRs/issues (merged/closed), deleted `/quest/...` links, and past ISO dates/timestamps across quests and open drafts so stale or cleared waits surface immediately without an LLM scanning prose.

Non-goals: running arbitrary shell commands from wait prose, or replacing `/quest-run` subagents for non-GitHub outside checks (such as live API probes or vendor docs).

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan`):

- **Deterministic wait checks.** ✅ Add `quest waiting --check` (and always expose `problems` in `quest waiting --json`) to batch-verify referenced GitHub PRs/issues, deleted `/quest/...` links, and past ISO dates/timestamps, flagging cleared/stale items in JSON and plain output (rejected: running GitHub lookups by default on every `quest waiting` call; exposing `problems` only without deterministic liveness checks).

Implementation notes:

- In `packages/core/src/core/waiting.ts` and `packages/core/src/core/unblocked.ts`, attach `problems: WaitProblem[]` (from `readWait` / `readDraftWait`) to each item in `quest waiting --json` (omitting or empty when valid) so callers never silently lose malformed decisions downgraded to `prose`.
- For `quest waiting --check`:
  - Extract deterministic references from each wait's `text`: GitHub PR/issue URLs (`https://github.com/<owner>/<repo>/(pull|issues)/<n>`), shorthand `owner/repo#N`, bare `#N` (resolved against the current repository's upstream), `/quest/...` paths, and ISO dates/timestamps (`YYYY-MM-DD` / RFC 3339, taking care not to flag recorded historical decision dates like `Decided 2026-12-01` or `as of 2026-12-04` as expired deadlines — only future-facing conditions such as `until`, `after`, `no earlier than`, or `before`, or mark past dates neutrally as `date-passed` only when attached to a wait condition).
  - Batch GitHub PR/issue state lookups (GraphQL aliases by repository, falling back to REST on rate limit/error) to minimize API calls across 100+ drafts; treat unreadable/404 external repos as an unverified warning rather than failing the whole command.
  - Check `/quest/...` links against the upstream default branch's quest tree: a missing quest path signals `quest-done`.
  - Surface structured `signals` on each checked wait item in `--json` (e.g. `{ kind: "pr-merged" | "pr-closed" | "issue-closed" | "quest-done" | "date-passed", ref: string, detail?: string }`) and a compact marker in plain output, plus sort or flag entries whose waits all look cleared.
- Update `assets/skills/run.md` to run `quest waiting --check --json` in Round 1 so cleared drafts immediately route to `/quest-iterate` and only remaining non-deterministic outside waits need a read-only subagent.
- Keep `README.md` `--help` examples synced and cover URL/shorthand parsing, batched GraphQL lookups, deleted quest links, date-condition matching, unreadable-repo handling, and `problems` JSON output in tests.

# [S] Unify quest pr decide settlement onto one index-based relabel flow

## Goal

Replace PR `#3081` (`aeac2646d`)'s 32-char SHA-256 decision IDs, AST link/footnote definition hashing, and `[settles <32-hex>]` PR body syntax with a single unified index-based settlement flow (`quest pr decide <pr> --settle [<index>] --by <maintainer|orchestrator> [--text <text>]`) that relabels the chosen `## Decisions` entry in place across plan PRs, writer PRs, and contributor PRs.

Non-goals: editing `packages/cli/assets/skills/run.md` or `back.md` in this PR (owned by `/quest/m1/update-coordinator-skills-post-rollout.md` after rollout) or breaking `back.md`'s existing `--settle-afk --index <n>` invocation before skills roll over.

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` after 2027-01-01 PR audit): ✅ unify `#3081`'s dual settlement UX (`--settle-afk --index` vs `--settle <32-hex-id>`) onto one simpler index-based in-place relabeling mechanism with an in-memory verification token before `#3081` ships in a release (rejected: keeping 32-hex SHA-256 IDs and dual UXes; reverting `#3081` without retaining plan-PR decision settlement). This supersedes `#3081`'s earlier rejection of index relabeling by solving both concerns directly: GitHub's `userContentEdits` preserves immutable audit history, an in-memory `<index>:<8-hex>` verification token (never written into PR Markdown) blocks stale-index relabeling under concurrent edits, and a `path:line` guard prevents bare relabeling from accidentally satisfying `settlesReview()`.

- **Simplify `@kixel-ai/quest-core/pr-body` (`packages/core/src/pr-body.ts`):**
  - Remove 32-hex SHA-256 `id` generation, `referenced()` AST link/image/footnote definition hashing, `DECISION_ID`, `isDecisionId`, `SETTLES`, `settlements()`, `settles` on `DecisionItem`, and `settleDecision()` append-citation logic.
  - Extend the existing index-based `settle` patch op so it accepts `by: "maintainer" | "orchestrator"` and an optional `expect` short content digest (`<8-hex>` computed over the entry's label + text, never embedded in PR Markdown):
    - Enforce `maySettle`: `orchestrator` may settle `Agent:` and `AFK:` entries only when the base sets `[repo] decisions = "orchestrator"`, while `maintainer` may settle any unsettled entry including `AFK (unsure):`.
    - When `expect` is provided (always supplied by `--settle <index>:<8-hex>`), refuse with a clear mismatch error if the entry at `<index>` changed or shifted under concurrent edits.
    - Guard against accidental `settlesReview()` satisfaction: if the entry being relabeled cites a `path:line` that matches an open `## Review` flagged decision and `--text` was omitted, refuse and require explicit `--text` so a bare relabel of `- Agent: keep src/a.ts:9` never silently clears a flagged review decision.
    - Relabel the entry in place, preserving its text when `--text` is omitted or replacing it with `--text`. In-place relabeling works uniformly for plan PRs, writer PRs, and contributor PRs with zero forge-format skew for `packages/land` and `packages/server`.
  - Keep `unsettledDecisions()` / `afkUnsure()` clean and simple (no `[settles <id>]` graph resolution).
- **Unify CLI (`packages/cli/src/commands/pr/decide.ts`, `packages/cli/src/pr/writes.ts`):**
  - Make `quest pr decide <pr> --settle [<index>:<8-hex>] --by <maintainer|orchestrator> [--text <text>]` the single documented settlement interface (omitting the token lists all unsettled `## Decisions` entries with their `<index>:<8-hex>` token and exits `3`).
  - Keep `--settle-afk --index <n>` as a thin deprecated CLI alias mapping directly to the index-based in-place `settle` op with `by: "maintainer"` (no second body-patching protocol) so already-shipped `back.md` skills keep working across fleet rollout; track removing `--settle-afk` once `back.md` switches to `--settle`.
  - Update `docs/pull-requests/pr.md`, `docs/pull-requests/own.md`, `docs/pull-requests/status.md`, and `packages/land` / `packages/core` / `packages/cli` tests that referenced `[settles <id>]`.
- **Verification:**
  - Add tests covering concurrent-edit index shift refusal (`<index>:<8-hex>` mismatch) and `path:line` flagged-review guard refusal when `--text` is omitted.
  - Report before/after `packages/core/src/pr-body.ts` LOC in `## Validation`.
  - Record `#3081` in `## Caused by` (`low` severity — dual settlement UX and 32-hex ID complexity before release).
  - Run `just gate`.

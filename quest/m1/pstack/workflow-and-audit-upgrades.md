# [M] Upgrade invariants, code, and instructions audits and brainstorm, plan, afk, and coordination workflows

## Goal

Incorporate the remaining high-signal `pstack` workflow and audit practices into `assets/audits/invariants.md`, `assets/audits/instructions.md`, `assets/audits/code.md`, `assets/skills/brainstorm.md`, `assets/skills/plan.md`, `assets/skills/afk.md`, and `assets/AGENTS.md` (Summaries and Coordination), keeping every file brief, consistent with `quest guide prompting`, and covered by existing skill and check suites.

Non-goals: adding new standalone skills, changing skill frontmatter descriptions unless strictly required (so `.agents/skills/` and `.claude/skills/` stubs need not churn), introducing synthetic evals, or altering `quest agent` / `quest review` CLI code.

## Plan

Decided 2026-12-05 (maintainer, `/quest-plan`):

- Workflow and audit upgrades scope: ✅ Include the full tight set across `invariants.md`, `brainstorm.md`, `plan.md`, `afk.md`, `AGENTS.md` (Summaries and Coordination), `instructions.md`, and `code.md` (rejected: Core Goal set only without Coordination or `instructions.md`/`code.md` tweaks; drop).

This decision authorizes the edits needed in `assets/AGENTS.md`, `assets/skills/brainstorm.md`, `assets/skills/plan.md`, `assets/skills/afk.md`, `assets/audits/invariants.md`, `assets/audits/instructions.md`, and `assets/audits/code.md`.

Scope per file (cut aggressively; widen existing bullets rather than adding verbose paragraphs):

- **`assets/audits/invariants.md`**:
  - Require proving each new formal or property check actually fails on a scratch broken variant of the code before trusting a pass (a check never seen failing proves nothing).
  - Require replaying every model counterexample against real code; if real code does not reproduce it, treat the model as drifted rather than assuming a bug.
- **`assets/skills/brainstorm.md` and `assets/skills/plan.md`**:
  - Settle empirical or UX forks with quick throwaway scratch prototypes (in `.tmp/` or throwaway worktrees, comparing 2-3 options when useful) before locking a Plan, rather than debating abstract options in the interview.
- **`assets/skills/afk.md` and `assets/AGENTS.md` (`## Summaries`)**:
  - Tighten return summaries in `ketchup` style: plain spoken English leading with what changed for users, omitting hashes, file paths, or counts unless needed to act, and making every waiting decision decidable from the reply alone (user impact, evidence, risk, and recommendation).
- **`assets/AGENTS.md` (`## Coordination`)**:
  - Default to fresh subagents for fix rounds, follow-ups, and retries (passing the brief, settled directives, prior report, and branch), resuming an existing session only when uncommitted checkout state or a running process is costly to move. Keep existing transient-error resume/restart and worktree hold-token rules consistent with this default.
  - State explicitly that a delegation brief's bar is the whole bar: delegates add no invented gates, checks, or extra review rounds above what the brief and loaded rules require.
- **`assets/audits/instructions.md`**:
  - Check whether recurring rules have structural enforcement (architecture, types, lints naming the fix, or tests), replacing mechanically enforceable prose with code/checks and deleting the replaced prose rather than keeping both.
- **`assets/audits/code.md`**:
  - Treat comments explaining surprises in our own code (outside external/vendor/protocol constraints, public API docs, and issue/RFC links) as refactor signals to reshape the code so the comment is unnecessary, and encode constraint comments (`do not remove`, `keep in sync`) in types, lints, or tests.

## Related

- [Audit agent instructions](/quest/m1/audit-instructions.md) - runs the updated `instructions` audit on `assets/`
- [Audit invariants](/quest/m1/audit-invariants.md) - runs the updated `invariants` audit
- [Mistake audit](/quest/m1/mistake-audit.md) - 92 races and 27 missed transitions motivate the invariant-check hardening

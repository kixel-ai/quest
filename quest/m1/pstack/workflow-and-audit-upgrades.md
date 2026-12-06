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
  - Require proving each new formal model or property fails on a scratch broken variant of the artifact it checks (the model for a standalone model, or the code for a model or property that runs against it) before trusting a pass (complementing `CONTEXT.md`'s general test rule without duplicating it).
  - Require replaying every model counterexample against real code: confirm it reproduces, record a coverage gap per `assets/audits/invariants.md` and leave the trace unconfirmed when the harness cannot force the interleaving, and attribute it to model drift only when a concrete mismatch between model and implementation is identified.
- **`assets/skills/brainstorm.md` and `assets/skills/plan.md`**:
  - Keep `brainstorm.md` read-only until the user picks a spike (`assets/skills/brainstorm.md`), and keep design decisions with the user (`assets/skills/grill.md`). Once the user authorizes a spike in `/quest-brainstorm` or asks to prototype an empirical or UX fork during `/quest-plan`, build quick throwaway variants (2-3 options when useful, in a throwaway worktree for brainstorm or `.tmp/`/throwaway worktree for plan) and use the observed results to inform the user's pick before locking a Plan.
- **`assets/skills/afk.md` and `assets/AGENTS.md` (`## Summaries`)**:
  - Tighten return summaries in `ketchup` style: plain spoken English leading with what changed for users, keeping PR URLs and required head SHAs (per `assets/CONTEXT.md` and `assets/AGENTS.md`) while omitting unrelated hashes, file paths, or raw counts, and making every waiting decision decidable from the reply alone (user impact, evidence, risk, and recommendation).
- **`assets/AGENTS.md` (`## Coordination`)**:
  - Default to fresh subagents for new fix rounds and follow-ups after a prior subagent finishes (passing the brief, settled directives, prior report, and branch), resuming an existing session only when uncommitted checkout state or a running process is costly to move. Explicitly keep the existing resume rules for early stops and transient API errors (`assets/AGENTS.md` and `assets/skills/finish.md`) so retries of interrupted turns do not conflict.
  - State explicitly that a delegation brief's bar is the whole bar: delegates add no invented gates, checks, or extra review rounds above what the brief and loaded rules require.
- **`assets/audits/instructions.md`**:
  - Check whether recurring rules have structural enforcement (architecture, types, lints naming the fix, or tests), replacing mechanically enforceable prose with code/checks and deleting the replaced prose rather than keeping both.
- **`assets/audits/code.md`**:
  - Preserve legitimate non-obvious why-comments (`assets/CONTEXT.md`), external/vendor/protocol constraints, public API docs, and issue/RFC links; treat workaround justifications and comments compensating for confusing internal code as refactor signals to reshape the code so the comment is unnecessary, and encode constraint comments (`do not remove`, `keep in sync`) in types, lints, or tests.

## Related

- [Audit agent instructions](/quest/m1/audit-instructions.md) - runs the updated `instructions` audit on `assets/`
- [Audit invariants](/quest/m1/audit-invariants.md) - runs the updated `invariants` audit
- [Mistake audit](/quest/m1/mistake-audit.md) - 92 races and 27 missed transitions motivate the invariant-check hardening

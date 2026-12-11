# [M] Regenerate declared generated files deterministically in quest land

## Goal

Let a repository declare generated files and a base-owned regeneration command under `[land.generated]` in `quest.toml` so `quest land` deterministically regenerates them with no AI agent after a merge (both when a merge conflicts only in declared paths and when a clean merge leaves declared files stale), verified by a dedicated deterministic allowlist validator (leaving `validateFix`'s `BUILD` protection strictly unchanged for AI fixer runs) and carrying the prior head's `quest review` forward across that deterministic commit.

Non-goals: allowing the AI fixer agent to invoke `[land.generated]` or edit any `BUILD` path, exempting gitlink or undeclared-path edits, or broadening review carry-forward for arbitrary fixer commits.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [kixel-ai/quest#1716](https://github.com/kixel-ai/quest/issues/1716)):

- ✅ Keep `[land.generated]` strictly a deterministic no-agent queue operation and keep `validateFix` strict for all AI agent fixer runs (rejected: also letting the AI fixer agent invoke the declared command and claim the protected-path exemption; closing and keeping `nix/` conflicts manual).
- ✅ Carry the prior head's `quest review` forward across a verified deterministic no-agent `[land.generated]` commit (rejected: requiring a fresh `/quest-review` on high-risk PRs, which would hand back every regenerated `nix/` PR and defeat the feature).

Implementation design:

1. **Schema (`packages/core/src/core/manifest.ts`):**
   - Add an optional `[land.generated]` table to `quest.toml` with validated `paths: string[]` (relative, normalized, non-empty, no traversal or globs) and `command: string[]` (non-empty argv).
   - Always read `[land.generated]` from the **base** commit's `quest.toml`, never from the PR head.
2. **Deterministic no-agent queue pass (`packages/cli/src/land-watch-fix.ts`, `packages/cli/src/land-fixer.ts`):**
   - Trigger a deterministic no-agent pass inside the existing sandboxed fixer container when: (a) merging base into the PR head (with the quest merge driver) conflicts only in declared `paths` (with zero non-generated or gitlink conflicts), or (b) a clean merge fails the queue build and the base declares `[land.generated]` (regenerating before escalating to an AI fixer, or when stale generated files caused the build failure).
   - Run the base-owned `command` in the sandboxed container with no LLM/agent.
   - Strictly validate the resulting commit before publishing: it must descend from the merged base+head (or pinned head), differ from the plain merge tree only in declared `paths` (exact allowlist), leave every gitlink and every other `BUILD` path unchanged from the plain merge, and leave zero unresolved conflicts. Reject any extra edit, changed executable/config input, or gitlink change.
   - Keep `validateFix` strictly unchanged for AI agent fixer runs: no AI agent may settle a conflict in or edit any `BUILD` path (`flake.nix`, `flake.lock`, `nix`, `.github`, etc.), even if declared under `[land.generated]`.
3. **Review carry-forward (`packages/cli/src/land-watch-fix.ts`, `packages/cli/src/land-regenerate.ts`, `packages/core/src/github/review-trust.ts`):**
   - Prove provenance first-hand from the watcher's own persisted job state for the deterministic `[land.generated]` pass (binding the exact validated head SHA produced by that pass rather than trusting a commit marker, and replacing `regeneratedFrom()` replay for this case), and allow `requeue()` to carry the prior head's passing `quest review` across it while the queue build's required checks verify the regenerated files against the merged lockfiles.
   - Update `unreviewedHigh()` in `packages/core/src/github/review-trust.ts` so a verified deterministic `[land.generated]` commit is accepted even when it is a 2-parent base+head merge commit (`parents[0]` = the reviewed PR head, `parents[1]` = the merged base commit; `parents.length === 1` currently rejects merge-regeneration commits), and explicitly specify whether carrying a `medium` review across a `[land.generated]` commit that newly touches `high` paths is allowed (yes, once proven generated-only from the prior reviewed head) or refused.
   - Keep contributor security-pass enforcement unchanged.
4. **Verification:**
   - Add unit and integration tests covering `quest.toml` `[land.generated]` parsing/validation, conflict-only regeneration on declared `nix/` paths, clean-but-stale regeneration, strict rejection of undeclared edits / gitlink changes / non-generated conflicts / PR-supplied `quest.toml` commands, strict refusal of AI fixer edits to declared paths, and review carry-forward on high-risk heads.
   - Update `README.md` / manifest documentation for `[land.generated]`.

## Closes

- [#1716](https://github.com/kixel-ai/quest/issues/1716)

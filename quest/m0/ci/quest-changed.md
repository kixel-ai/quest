# [S] Add quest changed base-resolution and changed-paths command

## Goal

Replace copy-pasted and drifted `sh/changed.sh` scripts across repositories (`moq-dev/moq`, `kixel-ai/rind`) with a single `quest changed [base]` CLI subcommand that shares its offline base-ref resolution and changed-path enumeration with `quest test`, while keeping optional open-PR base lookup in `quest changed` so local `quest test` runs stay offline and fast.

Non-goals: replacing `quest test`'s task-matching logic or introducing network requirements in offline environments (PR base lookup stays bounded and optional).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after cross-repo audit and brainstorm, clarified on review): ✅ ship `quest changed [base]` sharing `changes()` and the offline base-resolution chain (`--base`/`[base]` → `$QUEST_LAND_BASE` → `origin/$GITHUB_BASE_REF` → tracking `main`/`stable`/`release` → `origin/<[repo] merge>`) with `quest test`, while keeping the optional bounded `gh` open-PR base lookup in `quest changed` only so local `quest test` runs stay offline with zero network latency or GitHub API spend (rejected: running the `gh` PR lookup in `quest test` too; leaving `quest test`'s base order without `$GITHUB_BASE_REF` or tracking `main`/`stable`/`release`; leaving per-repo `sh/changed.sh` copies).

Implementation:

- **Shared base-resolution and git-diff helper (`packages/cli/src/ci/changed.ts`, `packages/cli/src/ci/test.ts`)**:
  - Extract `changes(top, ref)` from `packages/cli/src/ci/test.ts` into `packages/cli/src/ci/changed.ts` and implement one shared `resolveBase(top, explicitBase, env, options)` used by both `quest changed` and `quest test`:
    1. Explicit `[base]` / `--base` argument if provided;
    2. `$QUEST_LAND_BASE` if non-empty;
    3. `origin/$GITHUB_BASE_REF` if `$GITHUB_BASE_REF` is non-empty;
    4. (`quest changed` only, when `lookupPr: true` and not `--offline` or absent `gh`) optional bounded open-PR base lookup (`GH_PROMPT_DISABLED=1`, short timeout) checking the current branch and (if distinct and not `main`/`stable`/`release`) its tracking upstream branch name; `quest test` always passes `lookupPr: false`;
    5. Tracking upstream if it names `main`, `stable`, or `release`;
    6. `origin/<[repo] merge>` from `quest.toml` (falling back to `origin/main` when no `quest.toml` exists).
  - Keep `changes(top, ref)` computing tracked diff (`--no-renames --ignore-submodules=none`) plus untracked non-ignored files, sorted and deduplicated.
- **CLI subcommand (`packages/cli/src/commands/ci.ts`, `packages/cli/src/main.ts`)**:
  - Register `quest changed [base]` with options:
    - `--base`: print only the selected base ref and exit 0 (conflicts with `--merge-base` and `-z`).
    - `--merge-base`: print only the resolved merge-base commit SHA and exit 0 (conflicts with `--base` and `-z`).
    - `-z, --null`: NUL-terminate output paths instead of newlines (safe for paths with whitespace/newlines).
    - `--offline`: skip optional GitHub PR base lookup.
  - Fail loud (exit 1) when the repository has no merge base with the resolved ref.
- **Docs & tests (`docs/ci.md`, `packages/cli/test/changed.test.ts`, `packages/cli/test/test.test.ts`)**:
  - Document `quest changed` and the shared offline base-resolution order (plus `quest changed`'s optional PR lookup) in `--help` and `docs/ci.md`.
  - Add thorough tests covering the full base precedence chain (explicit arg, `QUEST_LAND_BASE`, `GITHUB_BASE_REF`, open PR base lookup + timeout/failure fallback in `quest changed`, confirming `quest test` stays offline and skips `gh`, tracking `main`/`stable`/`release`, `quest.toml` `[repo] merge`, default `origin/main`), offline-chain parity between `quest changed` and `quest test`, `--base`, `--merge-base`, `-z`, untracked files, renames (both sides), and missing merge-base error.
- **Verification**: `just check` and `just test`.

## Related

- [Add per-task --unit/--env scoping and --skip to quest test](/quest/m0/ci/test-task-scoping-and-skip.md) - companion CLI work to retire `sh/dispatch.sh`
- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md)

# [L] Split quest land into an internal package and delete land-fix and land-bump

## Goal

Move the `quest land` watcher daemon out of the public `quest` CLI into its own internal package/binary (`packages/land`, exposed as Nix output `.#quest-land`), keeping public merge/claim helpers (`landed.ts` and `contexts`/`enqueue`) in `packages/cli` or `packages/core`, delete the 2,897-LOC LLM container auto-fixer (`land-fix`, `land-fixer.ts`, LLM rounds in `land-watch-fix.ts`, `assets/land-fix.md`), and delete the ~1,500-LOC cross-repo Nix pin bumper (`land-bump.ts`, `land regate`, `quest-pins.ts`), keeping only the batch-and-bisect merge queue with deterministic base merge (`git merge` + `quest check --fix`), `[land.generated]` regeneration, and bounded unchanged flake retries.

Non-goals: replacing the self-hosted `quest land` batch-and-bisect queue with GitHub's native merge queue, or removing `[land.generated]` deterministic regeneration.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit after sampling 500 recent queue comments across the 5 busiest repositories, showing 30 LLM fixer runs yielded 60% handbacks/stop-rules, 10% crashes, 20% unchanged flake requeues, and only 10% [3/30] actual edits, all trivial `quest/` markdown merges):
- ✅ Split `quest land` into a separate internal binary/package, delete `land-bump`/`land regate` (replace with a simple scheduled GitHub Actions release-tag pin-update workflow), and delete the LLM container auto-fixer `land-fix` while keeping deterministic `git merge` + `quest check --fix` + `[land.generated]` + bounded unchanged flake retry (rejected: keeping `land-fix`; keeping `quest land` inside the public CLI; keeping `quest land` as-is).

Implementation notes:
- **Keep public CLI helpers outside `packages/land`:** retain `packages/cli/src/landed.ts` (`landingCheck`, used by claim resolution in `quest start`/`unblocked`) and the public `quest merge` helpers (`contexts`, `enqueue` currently in `packages/cli/src/land.ts`) in `packages/cli` or `packages/core` so public commands have zero dependency on `packages/land`.
- Create `packages/land/` (built and exposed as `.#quest-land` in `flake.nix` / `nix/`) containing the trimmed batch-and-bisect queue watcher (`land-watch*`, `land-queue.ts`, `land-daemon.ts`, `land-head.ts`, `land-checks.ts`, `land-events.ts`, `land-git.ts`, `land-prune.ts`, `land-generated.ts`, `land-regenerate.ts`), and remove the `land` command group (`land watch`, `land fix`, `land regate`) from `packages/cli/src/main.ts`.
- Delete the LLM auto-fixer subsystem (`land-fix.ts`, `land-fixer.ts`, `land-fixer-repository.ts`, `assets/land-fix.md`, and the container fixer launcher/slot/verdict plumbing in `land-watch-fix.ts`), retaining only:
  - deterministic base merge (`git merge` with `quest resolve` + `quest check --fix`),
  - deterministic `[land.generated]` regeneration (`land-generated.ts`, `land-regenerate.ts`), and
  - bounded unchanged requeue for runner/flake faults (`land-watch-flaky.ts`), handing real conflicts and CI failures directly back to the PR author/agent loop.
- Delete `land-bump.ts` (1,235 LOC), `land regate`, `--bump`, and `quest-pins.ts` (211 LOC, removing `.github/workflows/` `QUEST_TAG`/`QUEST_SHA256` pin checks from `quest check`). Document the replacement scheduled GitHub Actions pin-update workflow to pin explicit **published release tags** (resolving the tag commit for `flake.lock` instead of bare `nix flake update quest` against `main`) and update any matching Windows `QUEST_TAG`/`QUEST_SHA256` pins from the release `SHA256SUMS` (or keep non-Nix Windows pins updated by a matching release-tag step).
- Delete fixer and bump tests (`test/land-fixer.test.ts`, `test/land-bump.test.ts`, `test/quest-pins.test.ts`) and keep batch-and-bisect queue, `[land.generated]`, and deterministic base-merge tests under `packages/land`.
- Host service switch to `.#quest-land`, removal of fixer container NixOS modules, and scheduled release-tag pin-update rollout tracked in [kixel-ai/dotfiles#877](https://github.com/kixel-ai/dotfiles/issues/877).
- Verification: `just check`, `just test`, and `nix build --no-link .#quest-land` pass.

## Required

- [Batch-and-bisect own queue with atomic fast-forward landing](/quest/m0/land-speculative-queue.md) - unifies the queue onto the single candidate branch before moving and trimming `land*.ts`

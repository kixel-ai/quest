# [S] Clean retired gitlinks and surviving submodules in queue-run

## Goal

Snapshot tracked `160000` gitlink paths before `actions/checkout` in `.github/actions/queue-run/action.yml`, remove retired gitlink directories with `git --literal-pathspecs clean -ffdx` immediately after checkout (before `check-picks` and the build command), and clean untracked/ignored files inside surviving submodules when `inputs.submodules` is enabled.

Non-goals: running `git submodule deinit` between jobs (which forces full submodule re-checkout and mtime churn), setting global `submodule.recurse=true` in runner gitconfig (which still logs `unable to rmdir` on dirty submodules and collides with `GIT_CONFIG_COUNT`), or duplicating cleanup boilerplate in per-repository workflows.

## Plan

Decided 2026-12-29 (`/quest-import` of [kixel-ai/quest#2938](https://github.com/kixel-ai/quest/issues/2938)):

- ✅ Snapshot pre-checkout `160000` gitlinks in `.github/actions/queue-run/action.yml` and run `git --literal-pathspecs clean -ffdx` plus depth-matched `git submodule foreach` cleanup immediately after `actions/checkout`, solving transition jobs across every runner OS without re-checkout or mtime churn for surviving submodules (alternatives: between-job `git clean -ffdx` / `.gitmodules` diff, which runs too early on transition job N because `HEAD` still tracks the removed gitlink; between-job `git submodule deinit -f --all`; global `submodule.recurse=true`; per-repository workflow steps).

### Implementation

1. **Strict `inputs.submodules` validation (`.github/actions/queue-run/action.yml:19-21, 41-55`):**
   - Pass `SUBMODULES: ${{ inputs.submodules }}` in `env` of `Check the inputs and the candidate ref` and validate:
     ```bash
     case "$SUBMODULES" in false | true | recursive) ;; *) refuse "submodules must be false, true, or recursive, got '$SUBMODULES'" ;; esac
     ```
   - Matches existing strict validation of `base`, `mbx`, and `check-picks`, `docs/github-actions.md:292`, and all downstream callers (`moq-dev/studio` passes `"true"`, others omit it).

2. **Pre-checkout gitlink snapshot (`.github/actions/queue-run/action.yml`, immediately before `Check out the candidate` at line 66):**
   - Add a `Remember old gitlinks` step (`shell: bash`) right after `Find the base and the picks` (`56-65`) and before `Check out the candidate` (`66-72`).
   - Run unconditionally regardless of `inputs.submodules`, because a commit retiring the last submodule may also flip `submodules` to `"false"`.
   - Write the snapshot outside `$GITHUB_WORKSPACE` at `$RUNNER_TEMP/queue-index` so `actions/checkout` cannot wipe it:
     ```bash
     : >"$RUNNER_TEMP/queue-index"
     if [[ -e .git ]] && ! git -c core.fsmonitor=false ls-files --stage -z >"$RUNNER_TEMP/queue-index"; then
       : >"$RUNNER_TEMP/queue-index"
     fi
     ```
   - **Do NOT fail closed on a corrupt prior index:** if reading a damaged `.git/index` fails, truncate `$RUNNER_TEMP/queue-index` back to empty and exit `0` so `actions/checkout` can detect the damaged workspace, wipe it, and clone fresh (proven necessary in `moq-dev/moq.pro#6083`; failing closed before checkout would brick persistent runner slots).

3. **Post-checkout cleanup (`.github/actions/queue-run/action.yml`, immediately after `Check out the candidate` at line 72 and before `Check that each pick leaves its quest accurate` at line 74):**
   - Add a `Clean submodules and retired gitlinks` step (`shell: bash`, with `SUBMODULES: ${{ inputs.submodules }}` in `env`) so retired submodule directories are gone before `check-picks` (`74-86`), `Set up mbx` (`87-90`), and `Build the candidate` (`92-103`) inspect the checkout.
   - Read NUL-delimited `160000` entries from `$RUNNER_TEMP/queue-index`, then remove `$RUNNER_TEMP/queue-index`:
     ```bash
     gitlinks=()
     while IFS= read -r -d '' entry; do
       if [[ $entry == '160000 '* ]]; then gitlinks+=("${entry#*$'\t'}"); fi
     done <"$RUNNER_TEMP/queue-index"
     rm -f "$RUNNER_TEMP/queue-index"
     ```
   - When `(( ${#gitlinks[@]} ))`:
     - Run `git -c core.fsmonitor=false --literal-pathspecs clean -ffdx -- "${gitlinks[@]}"` (fail closed under `set -eo pipefail`; never `rm -rf` on an index diff). `git clean -ffdx` removes retired gitlink directories completely, protects surviving `160000` gitlinks (preserving their working trees and mtimes), preserves newly tracked regular files when a commit replaces a submodule with regular files at the same path, tolerates already-absent paths, and with `--literal-pathspecs` + `--` treats spaces, glob metacharacters (e.g. `[1]*`), and leading `-` literally.
     - Remove leftover `<path>/.git` only when a retired gitlink was replaced by tracked regular files at the same path: `git clean -ffdx` skips `.git` inside directories that now hold tracked files, which would otherwise leave `git -C <path>` seeing a broken nested repository. For each `path` in `"${gitlinks[@]}"`, if `[[ ! -L "$path" && -d "$path" ]] && [[ -e "$path/.git" || -L "$path/.git" ]]`, inspect `git -c core.fsmonitor=false --literal-pathspecs ls-files --stage -z -- "$path"` into `$RUNNER_TEMP/queue-entry` (failing closed under `set -eo pipefail`, Bash 3.2-compatible with no `declare -A`), read its first NUL-delimited entry, remove the temp file, and run `rm -rf -- "$path/.git"` only when `[[ -n "$current" && "${current#*$'\t'}" == "$path/"* ]]` (proving the new index tracks entries strictly under `"$path/"`, never matching a surviving `160000` gitlink whose path is `"$path"` without `"/"` and never following a symlinked replacement).
   - Clean surviving submodules matching `actions/checkout`'s depth (fail closed under `set -eo pipefail`, passing `-c core.fsmonitor=false` to both outer and inner `git`):
     - `SUBMODULES == "true"`: `git -c core.fsmonitor=false submodule foreach 'git -c core.fsmonitor=false clean -ffdx'`
     - `SUBMODULES == "recursive"`: `git -c core.fsmonitor=false submodule foreach --recursive 'git -c core.fsmonitor=false clean -ffdx'`
     - `SUBMODULES == "false"`: skip `git submodule foreach`.
     - Inside surviving submodules, `git clean -ffdx` clears untracked/ignored build outputs and deletes any retired nested gitlink directory (no longer in the parent submodule's index) while protecting surviving nested `160000` gitlinks; `git submodule foreach` exits `0` cleanly when a repository has zero initialized submodules.

4. **Docs and governance notes:**
   - Update `docs/github-actions.md:48-54` and `docs/github-actions.md:82` to document strict `submodules` values (`false`, `true`, `recursive`, matching `docs/github-actions.md:292`) and post-checkout cleanup of retired gitlinks and surviving submodules.
   - `.github/actions/` is a protected path (`packages/core/src/paths.ts:14-17`), so the implementation PR receives a two-seat `quest review` of its own diff.
   - `packages/land`'s composite log scanner (`packages/land/src/land-watch-flaky.ts:80-139`, tested in `packages/land/test/land-watch-logs.test.ts:126-152`) matches `queue-run` by its enclosing action group header and `##[start-action]`/`##[end-action]` markers rather than substep names, so no `packages/land` change is needed.
   - `.github/workflows/queue-build.yml:101-109` calls `$/ .github/actions/queue-run` at `main`, so this repository's queue uses the updated action after the implementation PR lands.

### Verification

- Update `scripts/queue-build.test.ts`:
  - Add `SUBMODULES: "false"` to `PUSH` (`scripts/queue-build.test.ts:294-300`), update the ordered `steps.map` assertion (`scripts/queue-build.test.ts:302-311`) to include `"Remember old gitlinks"` right before `"Check out the candidate"` and `"Clean submodules and retired gitlinks"` right after `"Check out the candidate"`, and add `inputs.submodules` guard tests (`false`, `true`, `recursive` admitted; invalid casing/values refused) alongside lines `313-333`.
  - Add real-git transition tests invoking `"Remember old gitlinks"` and `"Clean submodules and retired gitlinks"` through `step()` (`scripts/queue-build.test.ts:126-136`) covering:
    - Retired top-level gitlink removed cleanly (both with `submodules=true` and when flipping to `submodules=false`).
    - Surviving gitlink kept with preserved tracked-file mtime; untracked/ignored files inside it cleaned under `submodules=true`/`recursive` and untouched under `submodules=false`.
    - Retired gitlink replaced by tracked regular files at the same path: stale submodule files and leftover `<path>/.git` removed while newly tracked regular files remain and `git -C <path> rev-parse --show-toplevel` resolves to the superproject root.
    - Nested retired gitlink inside a surviving submodule cleaned under `submodules=recursive` (and depth-1 vs recursive depth honored between `true` and `recursive`).
    - Corrupt prior `.git/index` and missing `.git` (fresh runner) exit `0` with an empty `$RUNNER_TEMP/queue-index` so checkout recovery succeeds.
    - Literal pathspecs with spaces, glob metacharacters (confirming `odd [1]* dir` does not delete sibling `odd 1x dir`), leading `-` (`-dash`), and already-absent paths.
- Run `just check` (including `arbitre --no-hints` on `.github/` and `scripts/docs.test.ts`) and `just test` (including `test-scripts-cli` running `scripts/queue-build.test.ts`).

## Closes

- [kixel-ai/quest#2938](https://github.com/kixel-ai/quest/issues/2938) - cleans retired gitlink directories and surviving submodules in queue-run after checkout

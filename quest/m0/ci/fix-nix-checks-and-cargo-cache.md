# [S] Fix Nix workflow test selection, Bash 3.2 checks, and Cargo fixture cache key

## Goal

Fix the CI, Nix, and task-cache test/soundness gaps left across [#2909](https://github.com/kixel-ai/quest/pull/2909), [#2915](https://github.com/kixel-ai/quest/pull/2915), [#2920](https://github.com/kixel-ai/quest/pull/2920), [#2922](https://github.com/kixel-ai/quest/pull/2922), and [#2927](https://github.com/kixel-ai/quest/pull/2927): restore `.github/workflows/nix-cache-publish.yml` to `[tests.test-scripts].paths`, replace the vacuous Python/Clang closure assertion in `nix/checks/mk-flake.nix`, broaden the Bash 3.2 check on the publish script, fix redundant `nix/` triggers in `nix-cache.yml`, skip `mbxShellHook` when `cc = false`, and align `hasCargoRepo` with the whole-tree lockfile/root-manifest rule.

Non-goals: adding new `mkFlake` features or per-shell `cc` flags, overriding `nixpkgs` `python3`/`git`, or changing SQLite cache handle lifetimes (owned by [fix-sqlite-cache-and-routing-sweep.md](/quest/m0/fix-sqlite-cache-and-routing-sweep.md)).

## Plan

Implementation details:

1. **Workflow test selection, compile dedup & Bash 3.2 checks (`quest.toml`, `.github/workflows/nix-cache.yml`, `scripts/nix-cache.test.ts` — [#2909](https://github.com/kixel-ai/quest/pull/2909), [#2922](https://github.com/kixel-ai/quest/pull/2922)):**
   - Add `".github/workflows/nix-cache-publish.yml"` back to `[tests.test-scripts].paths` (`quest.toml:125`) so edits to `nix-cache-publish.yml` select and invalidate `scripts/nix-cache.test.ts:19`.
   - Add `--no-eval-cache` to `nix flake check --no-build` (`quest.toml:239`) and deduplicate `[tests.lifecycle-bin]`'s compile command (`quest.toml:192`) against `packages/cli/package.json:18` so compile flags cannot drift.
   - Narrow `.github/workflows/nix-cache.yml:105`'s `nix/` regex to match `quest.toml:18` (`nix/*.nix`, `nix/*.sh`) so `nix/checks/*` edits do not trigger full shell republishes, and broaden `scripts/nix-cache.test.ts:265` to reject `${...,,}`, `${...^^}`, `declare -A`, and `|&` alongside `mapfile|readarray` in the reusable `nix-cache-publish.yml` script, whose callers choose the runner. Leave `mapfile` in `nix-cache.yml`, which runs only on Ubuntu.
2. **`mkFlake` closure check & `mbxShellHook` (`nix/checks/mk-flake.nix`, `nix/mk-flake.nix` — [#2920](https://github.com/kixel-ai/quest/pull/2920), [#2927](https://github.com/kixel-ai/quest/pull/2927)):**
   - Replace the vacuous `!(builtins.elem pkgs.python3 noCC.js.nativeBuildInputs)` check (`nix/checks/mk-flake.nix:189`) with a real transitive closure check (`disallowedRequisites = [ pkgs.python3 ]` or `exportReferencesGraph`) and include `languages.rust` in the `gitMinimal` assertion (`nix/checks/mk-flake.nix:179-188`).
   - Skip `quest.lib.mbxShellHook` in `mkFlake`'s `mkShell` when `cc = false` (`nix/mk-flake.nix:242-248`).
3. **Standalone Rust fixture alignment (`packages/cli/src/ci/test.ts:931-934` — [#2915](https://github.com/kixel-ai/quest/pull/2915)):**
   - Align `hasCargoRepo` with the whole-tree root-manifest/lockfile rule (`packages/cli/src/ci/task-cache.ts:223-226`) so standalone Rust fixture `Cargo.toml` files in non-Cargo repos do not regress `~/.cargo/config.toml` hashing.

Tests: update `scripts/nix-cache.test.ts`, `nix/checks/mk-flake.nix`, and `packages/cli/test/test.test.ts`; verify `just check`, `just test`, and `nix flake check`.

## Related

- [Fix SQLite cache leaks and routing sweep bugs](/quest/m0/fix-sqlite-cache-and-routing-sweep.md) - companion local cache/state cleanup from `#2909`/`#2912`

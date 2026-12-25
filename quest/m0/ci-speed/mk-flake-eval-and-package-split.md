# [M] Split package checks and speed up mk-flake eval

## Goal

Eliminate the 15.5 s Nix evaluation penalty in `checks.mk-flake` (74× slower than every other flake check), stop unrelated commits from busting `checks.mk-flake` and `quest-land`, and split `[tests.package]` so the ~70% of commits outside `nix/` and `flake.*` skip `checks.mk-flake` and unrelated Nix builds.

Profiled locally (5× alternating A/B on `origin/main`): `checks.<system>.mk-flake` evaluates in 15.52 s median [15.17–16.61 s] vs 0.21 s [0.17–0.30 s] for `package`, `quest`, `server`, and `bun-version` combined, because `flake.nix:171-245` invokes `lib.mkFlake` 12 times and each call runs a fresh `import nixpkgs` in `nix/mk-flake.nix:79`. In addition, `flake.nix:273` embeds `${self}` inside `checks.mk-flake` just to copy `flake.nix` and `flake.lock`, and `nix/land.nix:56-68` embeds the commit-rev-stamped `quest` derivation in `quest-land`'s `PATH`, busting both on unrelated commits.

Non-goals: changing downstream repositories' `quest.lib.mkFlake` call signatures, dropping any `checks.mk-flake` assertion, or filtering `${self}` in `checks.quest` (which must keep full repository visibility because `packages/core/src/rules.ts:290` checks non-`quest/` local links via `exists()`).

## Plan

- **Share `pkgs` across `checks.mk-flake` without changing public `mkFlake` signatures (`nix/mk-flake.nix:1-85`, `flake.nix:171-245`):**
  - Add an optional internal/overrideable `pkgs` (or per-system `pkgsBySystem`) path in `nix/mk-flake.nix` so callers with no extra `overlays` can reuse an already-imported `pkgs` (and one shared `rust-overlay` `pkgs`) instead of evaluating `import nixpkgs` 12 times, while keeping the public `{ self, nixpkgs, systems, overlays, rust, ts, python, fmt, perSystem }` contract unchanged for all downstream `mkFlake` consumers.
  - Keep the `otherCli` overlay test (`flake.nix:199`) exercising real overlay application so `devShells.default` vs `devShells.js` invariance stays genuinely tested.
- **Stop `${self}` from busting `checks.mk-flake` (`flake.nix:273`):**
  - Replace `cp ${self}/flake.nix ${self}/flake.lock repo/` with `cp ${./flake.nix} repo/flake.nix && cp ${./flake.lock} repo/flake.lock` so `checks.mk-flake` only depends on those two files and its fixture trees rather than the entire repository snapshot.
  - Keep `checks.quest` in `nix/mk-flake.nix:258-263` using `${self}` so `quest check`'s local link existence checks (`packages/core/src/rules.ts:290`) never falsely flag valid links to files outside `quest/`.
- **Decouple `quest-land`'s bundle from `quest`'s commit `rev` (`nix/land.nix:56-68`, `flake.nix:105-108`):**
  - Check whether `quest-land` ever invokes `quest --version` (only `quest resolve` / merge driver runs from `PATH`): either pass the rev-free `quest.bundle` (`nix/package.nix:102`, which already ships executable `$out/bin/quest`) or split `nix/land.nix` into a rev-free `quest-land` bundle derivation plus a thin `makeWrapper` matching `nix/package.nix`, so unrelated commits reuse the cached `bun build` output. Add a `drvPath` invariance assertion (like `flake.nix:136`) proving a `rev`-only change keeps the `quest-land` bundle invariant.
- **Split `[tests.package]` into three scoped gate tasks (`quest.toml:141-147`, `justfile:51`):**
  - Replace `[tests.package]` with:
    - `[tests.package-cli]`: builds `.#quest-land` and the CLI/repo flake checks (`package`, `quest`, `bun-version`), scoped to CLI, land, core, github, protocol, `quest/`, `flake.nix`, `flake.lock`, `nix/mk-flake.nix` (which defines `checks.quest` at `:258-263`), `nix/package.nix`, `nix/land.nix`, `nix/lock.nix`, `package.json`, `bun.lock`, `tsconfig.json`, `quest.toml`.
    - `[tests.package-server]`: Linux-only (`os = ["linux"]`) build of `checks.<system>.server`, scoped to `packages/server/`, `packages/core/`, `packages/github/`, `packages/protocol/`, `nix/server*.nix`, `nix/lock.nix`, `flake.nix`, `flake.lock`, `package.json`, `bun.lock`, `tsconfig.json`.
    - `[tests.package-mk-flake]`: build of `checks.<system>.mk-flake`, scoped strictly to `flake.nix`, `flake.lock`, `nix/mk-flake.nix`, `nix/mbx-shell-hook.sh`, `test/fixtures/mk-flake/`, `quest.toml`.
  - Use a lean `dev_shell` (such as `"js"` or `"lint"`) on tasks that only invoke host `nix`, avoiding unnecessary `.#default` ClickHouse downloads when `checks.mk-flake`'s `repo.cache` check allows it.
  - Update `justfile:51`'s non-Nix filter from `.task != "package"` to `(.task | startswith("package-") | not)` and update any tests or docs that name `tests.package`.
- **Verification:**
  - Time `nix eval --raw .#checks.<system>.mk-flake.drvPath` before and after (target <1 s vs 15.5 s) and run `nix flake check`.
  - Verify `quest test --query --base <commit>` selects only the matching `package-*` task for a CLI-only edit and a server-only edit (keeping `[repo] shell = ["nix/"]` unchanged, so `nix/` edits still select all Nix tasks per `packages/core/src/manifest.ts:908`, while verifying via task cache that a `nix/mk-flake.nix` edit that leaves dev-shell derivations unchanged reuses `package-server`'s cached pass and rebuilds `package-cli` and `package-mk-flake`).
  - Run `just check` and `just test`.

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md) - `quest.lib.mkFlake` contract
- [Prioritize queue gate, merge queue devShell entry, and enable remote task cache](/quest/m0/ci-speed/queue-and-task-cache.md) - sibling `quest.toml` change

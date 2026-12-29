# [S] Add opt-in cc = false to mkFlake and use mkShellNoCC for lint and Quest's JS shells

## Goal

Trim unused C/C++ `stdenv` closures from pure JS/TS and lint Nix shells without breaking downstream repositories that rely on native addons or Python C-extensions:

1. Add a non-breaking `cc ? true` parameter to `quest.lib.mkFlake` (`nix/mk-flake.nix`). When `cc = false`, build `mkShell`, `devShells.default`, and `taskShells.{js,py}` with `pkgs.mkShellNoCC`, while keeping `taskShells.rust` on `pkgs.mkShell` and failing loud at evaluation if `rustEnabled && !cc`.
2. Switch `taskShells.lint` unconditionally to `pkgs.mkShellNoCC` (`shellcheck`, `shfmt`, `nixfmt`, `taplo`, `arbitre`, `actionlint`, and `zizmor` never need a C compiler).
3. Dogfood `pkgs.mkShellNoCC` in Quest's own `jsShell` in `flake.nix`.
4. Document `cc ? true` and `devShells.lint` NoCC behavior in `docs/nix.md` and add `stdenv.cc` assertions in `nix/checks/mk-flake.nix`.

Non-goals: changing the default of `cc` to `rustEnabled`, removing `stdenv.cc` from `devShells.rust`, or adding per-shell `cc` flags beyond top-level `cc ? true`.

## Plan

Decided 2026-12-28 (maintainer, `/quest-import` for [#2906](https://github.com/kixel-ai/quest/issues/2906)): ✅ add non-breaking opt-in `cc ? true` on `mkFlake`, make `taskShells.lint` unconditionally `pkgs.mkShellNoCC`, and switch Quest's own `jsShell` in `flake.nix` to `pkgs.mkShellNoCC` (rejected: defaulting `cc ? rustEnabled`, which risks breaking downstream JS native-addon or Python C-extension consumers on upgrade; keeping `mkFlake` arguments frozen with lint-only `NoCC`, which leaves pure JS `devShells.default` at ~2 GiB).

Implementation details:

- **`nix/mk-flake.nix` (lines 11-40, 239-277):**
  - Add `cc ? true,` to the `mkFlake` parameter set.
  - Fail loud at evaluation when Rust is enabled with `cc = false`:
    `assert cc || !rustEnabled || throw "mkFlake: cc = false cannot be combined with Rust";`
  - Define `shellBuilder = if cc then pkgs.mkShell else pkgs.mkShellNoCC;` and use it for `mkShell` (which also builds `devShells.default`) and for `taskShells.{js,py}`.
  - Always build `taskShells.lint` with `pkgs.mkShellNoCC` and `taskShells.rust` with `pkgs.mkShell`.
- **`flake.nix` (lines 78-115):**
  - Switch Quest's own `jsShell` helper from `pkgs.mkShell` to `pkgs.mkShellNoCC`, preserving `inputsFrom = [ self.devShells.${system}.js ]` and compatibility with `devShells.format`, `devShells.test`, `devShells.cache`, and `devShells.server` (check current `flake.nix` for any recent changes to `devShells.format` and `devShells.server`).
  - Verify whether Quest's own `lib.mkFlake` call can also pass `cc = false` so `self.devShells.${system}.js` and `default` drop `stdenv.cc` as well without breaking `just check`, `just test`, `nix flake check`, or `packages/cache` under `devShells.cache`.
- **`docs/nix.md` (lines 27-35, 73-84):**
  - Document `cc ? true` (`cc = false` switches `mkShell`, `devShells.default`, `devShells.js`, and `devShells.py` to `pkgs.mkShellNoCC` and fails when Rust is enabled) and note that `devShells.lint` always uses `pkgs.mkShellNoCC`.
- **`nix/checks/mk-flake.nix` (lines 46, 78-100, 117-165):**
  - Add assertions verifying `stdenv.cc` is absent from `NoCC` shells (`devShells.lint`, and `default`/`js`/`py` when `cc = false`) and present when `cc = true` or `rust = true`, plus an assertion (via `builtins.tryEval`) that `rust = true; cc = false;` fails loud.
  - Verify closure size reduction on Linux and macOS (e.g. `nix path-info -Sh`) and confirm no transitive input reintroduces a full C/C++ compiler.
  - Run `just check`, `just test`, and `nix flake check`.

## Closes

- [#2906](https://github.com/kixel-ai/quest/issues/2906)

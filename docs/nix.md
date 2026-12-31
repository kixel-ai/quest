# Share flake boilerplate with quest.lib.mkFlake

`quest.lib.mkFlake` builds a repository's per-system flake outputs with
auto-detected language toolchains and formatters, so its `flake.nix` pins only
`quest` (with `nixpkgs.follows = "quest/nixpkgs"` so shared build caches align):

```nix
{
  inputs = {
    nixpkgs.follows = "quest/nixpkgs";
    quest.url = "github:kixel-ai/quest";
  };

  outputs =
    { self, nixpkgs, quest }:
    quest.lib.mkFlake {
      inherit self nixpkgs;
      perSystem =
        { pkgs, ... }:
        {
          packages.default = pkgs.callPackage ./package.nix { };
        };
    };
}
```

`mkFlake` defaults to `cc = true` so native JS addons and Python extensions
can compile. Set `cc = false` at the top level of the `mkFlake` arguments to
use `pkgs.mkShellNoCC` for `mkShell`, `devShells.default`, `devShells.js` and
`devShells.py`. Evaluation fails if Rust is enabled, including by auto-detection.
This omits the shell's compiler, but packages can still depend on one.
Task shells use `pkgs.gitMinimal`, so `devShells.js` and shells derived from it
avoid pulling in Python and Clang through Git on macOS. `devShells.default`
keeps `pkgs.git` for `git-credential-osxkeychain`. In repositories with
`.github/`, `devShells.lint` also pulls in Python through `pkgs.actionlint`
and `pyflakes`. Both paths retain Clang until nixpkgs removes
[Python's Darwin reference to `clang-wrapper`](https://github.com/kixel-ai/quest/issues/2923).

`perSystem` receives these helpers beside `pkgs` and `system`, so it must
accept extra arguments with `...`:

- `mkShell` uses the selected shell builder, sets `QUEST_DEV_SHELL` and, when
  `cc = true`, runs `quest.lib.mbxShellHook` last, without the default shell's tools.
- `rustToolchain`: the Rust preset's toolchain, or `null` when Rust is off.
- `treefmt`: the repository's formatter.

```nix
perSystem =
  { pkgs, mkShell, rustToolchain, ... }:
  {
    devShells.android = mkShell { packages = [ rustToolchain pkgs.cargo-ndk ]; };
  };
```

It adds to what `perSystem` returns, for each of `systems` (`x86_64-linux`,
`aarch64-linux`, and `aarch64-darwin` unless set), with nixpkgs imported with
`overlays`:

- `devShells.default`, `mkShell` called with `perSystem`'s `shell` attribute, holding `shell.packages`
  (each replacing the preset of the same name) ahead of
  the repository's `treefmt`, base developer tools (`just`, `jq`, `git`,
  `gh`, `direnv`, `shellcheck`, `shfmt`, `nixfmt`, `taplo`, plus `arbitre`,
  `actionlint` and `zizmor` when `.github/` exists, and `util-linux` on Linux for `flock`),
  and auto-detected language presets:
  - **Rust** (`Cargo.toml`, override with `rust = true | false` or `{ toolchain, profile, extensions, targets, tools }`, where `toolchain` is a path to a `rust-toolchain.toml` file):
    adds `rust-overlay`'s toolchain from `rust-toolchain.toml` (defaulting to
    `minimal` with `rustfmt`, `clippy`, `rust-src`, `rust-analyzer`, and
    `llvm-tools`, or `stable.latest` when absent; list `rust-toolchain.toml` in
    `quest.toml`'s `[repo] shell` so toolchain bumps re-select Nix tasks),
    `cargo-nextest`, `cargo-deny`, `cargo-shear`, and `cargo-sort`, and enables
    `treefmt`'s `rustfmt` using that toolchain.
  - **TypeScript / JS** (`package.json` or `tsconfig.json`, override with
    `ts = true | false` or `{ bun, tsc, biome, checkBunPin }`): adds `bun` and `typescript`, plus
    `biome` (and `treefmt`'s `biome` using the checkout's config) when
    `biome.jsonc` or `biome.json` exists.
  - **Python** (`pyproject.toml`, override with `python = true | false` or
    `{ uv, ruff, pyright, pytest }`): adds `uv`, `ruff` (and `treefmt`'s
    `ruff-format`), `pyright`, and Python with `pytest`/`pytest-asyncio`/`pytest-timeout`.
  It sets `QUEST_DEV_SHELL` to the nearest
  directory up holding `flake.nix`, so `quest test` and `quest fmt` run
  there without entering the shell again once they confirm its toolchain is
  that checkout's. Its derivation holds no bytes of `flake.nix` or
  `flake.lock`, so an edit that keeps the toolchain keeps every cached pass.
  When `cc = true`, after `shell.shellHook`, it runs `quest.lib.mbxShellHook`, which puts
  the Cargo shim `mbx setup` installed ahead of the shell's toolchain, so a
  bare `cargo` compiles through mbx; without
  mbx or its shim, the toolchain's Cargo stays first.
- `devShells.rust`, `devShells.js` and `devShells.py` for the enabled
  language presets, and `devShells.lint` for the shell, Nix, TOML and
  GitHub linters and formatters. Each includes Git, `util-linux` on Linux
  and the checkout marker. The lint preset always uses `pkgs.mkShellNoCC`.
  Rust always uses `pkgs.mkShell` and runs the mbx hook. Interactive tools,
  the combined `treefmt` wrapper and `shell.packages` overrides stay in `default`.
  A `perSystem.devShells` entry can replace a preset or add a shell.
  To extend a preset, use e.g. `devShells.server = mkShell { inputsFrom = [ self.devShells.${system}.js ]; packages = [ pkgs.clickhouse ]; };`.
- `formatter`, the same `treefmt` (with `nixfmt`, `shfmt`, `taplo` when
  `.taplo.toml` or `taplo.toml` exists, and any detected language formatters
  enabled via `lib.mkDefault`, customizable via `fmt`), which `nix fmt` runs.
- `checks.quest`, which runs `quest check` on the flake source with its own
  sandboxed CLI. Override the binary with `perSystem`'s `quest` or replace
  the check with `checks.quest`.
- `checks.bun-version`, with the Bun preset and a `package.json`, which fails
  when a `bun@` `packageManager` differs from the flake's Bun. Disable it with
  `ts.checkBunPin = false` or replace it with `checks.bun-version`.

Keep the flake input for the library and shared nixpkgs. Update it on your
normal dependency schedule. The shells leave `quest` on the host PATH, so
remove explicit Quest packages from existing shells and local mise configs.
Hosted runners without Quest can use `nix run github:kixel-ai/quest -- check`.

`quest.toml` does not itself require a flake. `quest check` asks for `flake.nix`
and Kixel Quest's binary cache only when a feature it declares uses them, as
[the CI validation table](ci.md#validation) lists.

`devShells.default` and `formatter` are always these; `perSystem` adds other
shells and outputs. A flake that does not use `mkFlake` runs the same mbx
hook last:

```nix
pkgs.mkShell {
  shellHook = ''
    # The shell's own setup.
  '' + quest.lib.mbxShellHook;
}
```

`treefmt-nix` builds `treefmt` inside Quest's flake, so `fmt` takes any of its
[`programs`](https://github.com/numtide/treefmt-nix) and `settings` with no
input of the repository's own.

```sh
quest fmt                        # format the repository
quest fmt --fail-on-change src/  # treefmt's own arguments
```

`quest fmt` passes every argument after `fmt` on, `--help` and `--root`
included (`quest help fmt` prints its own help, and Quest's `--root` goes
before `fmt`), and runs that `treefmt`, which finds the repository
root itself and reads paths from the current directory: directly inside the dev shell, after
one cached Nix evaluation confirms its toolchain, and through `nix develop --command` outside it. A
`[fmt]` table in `quest.toml` replaces it: `quest fmt` runs its `run` script
from the repository root, with its `environment`, the arguments as `$1`
onward, and its effective toolchain (inheriting `[repo] toolchain` unless `[fmt]`
sets `toolchain` or `nix = false`, supporting `nix`, `mise`, and `host`), on the
`os` it lists (Linux and macOS by default for Nix, or all three otherwise):

```toml
[fmt]
run = 'prettier --write "${@:-.}"'
nix = false
```

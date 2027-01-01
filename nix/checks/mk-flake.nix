# `lib.mkFlake` as another repository calls it, with a stand-in quest: its dev shell excludes quest, carries
# treefmt and names the root holding this flake, it puts mbx's Cargo shim ahead of the toolchain's when
# mbx names one, and it adds the formatter and the tree check.
{
  self,
  nixpkgs,
  rust-overlay,
  mkFlake,
  system,
}:
let
  ci = builtins.fromTOML (builtins.readFile ../../quest.toml);
  published =
    task:
    let
      name = task.dev_shell or "default";
    in
    (task.toolchain or (if task.nix or true then ci.repo.toolchain or "nix" else "host")) != "nix"
    || (
      assert self.devShells.${system} ? ${name} || throw "Missing devShells.${name} export";
      builtins.elem "devShells.${name}" ci.repo.cache || throw "Missing devShells.${name} in repo.cache"
    );
  # One import, shadowing the flake's own, for this whole check: a fresh one per fixture takes over a second.
  pkgs = import nixpkgs {
    inherit system;
    overlays = [ (import rust-overlay) ];
  };
  bunVersionChangedPkgs = import nixpkgs {
    inherit system;
    overlays = [
      (import rust-overlay)
      (final: previous: {
        bun = previous.bun.overrideAttrs (_: {
          version = "0.0.1";
          __intentionallyOverridingVersion = true;
        });
      })
    ];
  };
  fixtureOf =
    source: extra:
    mkFlake (
      {
        inherit nixpkgs;
        self = source;
        systems = [ system ];
        pkgsBySystem = pkgs.lib.optionalAttrs (!(extra ? overlays)) { ${system} = pkgs; };
        perSystem = _: {
          quest = pkgs.hello;
          shell = {
            packages = [ (pkgs.writeShellScriptBin "cargo" "echo toolchain") ];
            shellHook = "HOOKED=1";
          };
        };
      }
      // extra
    );
  fixture = fixtureOf self { };
  shell = fixture.devShells.${system}.default;
  # Static fixture trees (no IFD) for drvPath invariance and auto-detected language presets.
  edited = ../../test/fixtures/mk-flake/edited;
  rustSrc = ../../test/fixtures/mk-flake/rust;
  tsBiomeSrc = ../../test/fixtures/mk-flake/ts-biome;
  pySrc = ../../test/fixtures/mk-flake/py;
  bunMismatchSrc = ../../test/fixtures/mk-flake/bun-mismatch;
  namesOf =
    s: map (p: p.pname or p.name or "") (s.devShells.${system}.default.nativeBuildInputs or [ ]);
  rustNames = namesOf (fixtureOf rustSrc { });
  rustDefaultNames = namesOf (
    fixtureOf rustSrc {
      rust = {
        profile = "default";
      };
    }
  );
  rustDisabled = fixtureOf rustSrc { rust = false; };
  rustDisabledNames = namesOf rustDisabled;
  mixed = extra: (fixtureOf rustSrc ({ ts = true; } // extra)).devShells.${system};
  languages = mixed { };
  otherRust = mixed { rust.profile = "default"; };
  otherCli = mixed { overlays = [ (_: _: { gh = pkgs.hello; }) ]; };
  tsBiomeFixture = fixtureOf tsBiomeSrc {
    fmt = {
      settings.formatter.biome.excludes = [ "gen/**" ];
    };
  };
  tsBiomeNames = namesOf tsBiomeFixture;
  pyFixture = fixtureOf pySrc { };
  pyNames = namesOf pyFixture;
  noCC =
    (fixtureOf pySrc {
      cc = false;
      ts = true;
      perSystem = { mkShell, ... }: { devShells.extra = mkShell { }; };
    }).devShells.${system};
  noCCJsClosure =
    pkgs.runCommand "mk-flake-no-cc-js"
      {
        disallowedRequisites = [
          pkgs.python3
          pkgs.stdenv.cc
        ];
      }
      ''
        printf '%s\n' ${
          pkgs.lib.escapeShellArgs (noCC.js.nativeBuildInputs ++ noCC.js.buildInputs ++ [ noCC.js.stdenv ])
        } > "$out"
      '';
  # A specialized shell built with the helpers `perSystem` receives.
  extraShell =
    (fixtureOf rustSrc {
      perSystem =
        {
          pkgs,
          system,
          mkShell,
          rustToolchain,
          ...
        }:
        {
          devShells.extra = mkShell {
            name = "extra-${system}";
            packages = [
              rustToolchain
              pkgs.hello
            ];
            shellHook = "EXTRA=1";
          };
        };
    }).devShells.${system}.extra;
  arbitre = pkgs.callPackage ../arbitre.nix { };
  bunCheck = f: f.checks.${system}.bun-version;
  bunMismatch = fixtureOf bunMismatchSrc { };
  bunEdited = fixtureOf edited { };
  bunTsBiome = fixtureOf tsBiomeSrc { };
  bunVersionChanged = fixtureOf edited {
    pkgsBySystem = {
      ${system} = bunVersionChangedPkgs;
    };
  };
  # A repo's own `just` replaces the preset rather than joining it.
  pinnedJust = pkgs.writeShellScriptBin "just" "echo pinned";
  pinnedInputs =
    (fixtureOf self {
      perSystem = _: {
        quest = pkgs.hello;
        shell.packages = [ pinnedJust ];
      };
    }).devShells.${system}.default.nativeBuildInputs;
in
assert pkgs.lib.all published (builtins.attrValues ci.tests ++ builtins.attrValues ci.setup);
assert builtins.elem pkgs.hello fixture.checks.${system}.quest.nativeBuildInputs;
assert pkgs.lib.all (s: !(builtins.elem pkgs.hello s.nativeBuildInputs)) (
  builtins.attrValues fixture.devShells.${system}
);
# The shell's derivation, which keys every cached Nix pass, holds no flake bytes.
assert (fixtureOf edited { }).devShells.${system}.default.drvPath == shell.drvPath;
assert
  (fixtureOf edited { }).devShells.${system}.js.drvPath == fixture.devShells.${system}.js.drvPath;
# The helper adds only its hooks, not the interactive presets.
assert
  map pkgs.lib.getName extraShell.nativeBuildInputs == [
    "rust-minimal"
    "hello"
  ];
assert !(pkgs.lib.hasInfix "quest_mbx_shim" noCC.extra.shellHook);
assert !((fixtureOf bunMismatchSrc { ts.checkBunPin = false; }).checks.${system} ? bun-version);
assert !((fixtureOf bunMismatchSrc { ts.bun = false; }).checks.${system} ? bun-version);
# The Bun check keys only package.json, so unrelated repository files do not invalidate it.
assert (bunCheck bunEdited).drvPath == (bunCheck bunTsBiome).drvPath;
assert (bunCheck bunEdited).drvPath != (bunCheck bunMismatch).drvPath;
assert (bunCheck bunEdited).drvPath != (bunCheck bunVersionChanged).drvPath;
# Even in a mixed repository, JS passes survive Rust and interactive CLI upgrades.
assert languages.js.drvPath == otherRust.js.drvPath;
assert languages.rust.drvPath != otherRust.rust.drvPath;
assert languages.js.drvPath == otherCli.js.drvPath;
assert languages.default.drvPath != otherCli.default.drvPath;
# The fixtures' shared nixpkgs gives the toolchain mkFlake's own import does.
assert languages.rust.drvPath == otherCli.rust.drvPath;
# Native addons and extensions keep a compiler by default. Lint never needs one.
assert shell.stdenv.cc != null;
assert languages.js.stdenv.cc != null;
assert pyFixture.devShells.${system}.py.stdenv.cc != null;
assert languages.rust.stdenv.cc != null;
assert languages.lint.stdenv.cc == null;
assert noCC.default.stdenv.cc == null;
assert noCC.js.stdenv.cc == null;
assert noCC.py.stdenv.cc == null;
assert noCC.extra.stdenv.cc == null;
assert pkgs.lib.all (s: s.stdenv.cc == null) (builtins.attrValues self.devShells.${system});
# Only the interactive shell needs Git's macOS keychain helper.
assert builtins.elem pkgs.git noCC.default.nativeBuildInputs;
assert pkgs.lib.all
  (
    s:
    builtins.elem pkgs.gitMinimal s.nativeBuildInputs && !(builtins.elem pkgs.git s.nativeBuildInputs)
  )
  [
    noCC.js
    noCC.lint
    noCC.py
    languages.rust
  ];
assert
  !(builtins.tryEval (mixed {
    cc = false;
  })).success;
assert
  !(builtins.tryEval (mixed {
    rust = true;
    cc = false;
  })).success;
assert builtins.elem (pkgs.lib.getName pkgs.shellcheck) (
  map pkgs.lib.getName languages.lint.nativeBuildInputs
);
assert builtins.elem "uv" (map pkgs.lib.getName pyFixture.devShells.${system}.py.nativeBuildInputs);
assert !(rustDisabled.devShells.${system} ? rust);
# A repository with `.github/` lints its workflows; one without holds no workflow linter.
assert pkgs.lib.all
  (name: builtins.elem arbitre fixture.devShells.${system}.${name}.nativeBuildInputs)
  [
    "default"
    "lint"
  ];
# The default shell is mkFlake's own, so a repository's is refused, not dropped.
assert
  !(builtins.tryEval
    (fixtureOf pySrc {
      perSystem = { mkShell, ... }: { devShells.default = mkShell { }; };
    }).devShells.${system}.default.drvPath
  ).success;
assert !(builtins.elem arbitre languages.lint.nativeBuildInputs);
# Auto-detection wires language tools and respects explicit overrides.
assert builtins.elem "rust-minimal" rustNames;
assert builtins.elem "rust-default" rustDefaultNames;
assert builtins.elem "cargo-nextest" rustNames;
assert builtins.elem "cargo-deny" rustNames;
assert builtins.elem "cargo-shear" rustNames;
assert builtins.elem "cargo-sort" rustNames;
assert !(builtins.elem "cargo-nextest" rustDisabledNames);
assert builtins.elem "bun" tsBiomeNames;
assert builtins.elem "typescript" tsBiomeNames;
assert builtins.elem "biome" tsBiomeNames;
assert builtins.elem "uv" pyNames;
assert builtins.elem "ruff" pyNames;
assert builtins.elem "pyright" pyNames;
assert builtins.elem pinnedJust pinnedInputs && !(builtins.elem pkgs.just pinnedInputs);
pkgs.runCommand "mk-flake" { nativeBuildInputs = shell.nativeBuildInputs; } ''
  : ${noCCJsClosure}
  # A matching Bun pin passes, as does none; a stale one fails its check.
  : ${bunCheck fixture} ${bunCheck tsBiomeFixture}
  grep -q "package.json pins bun@0.0.0" ${pkgs.testers.testBuildFailure (bunCheck bunMismatch)}/testBuildFailure.log
  arbitre --version
  treefmt --version
  [ "$(${pkgs.lib.getExe fixture.formatter.${system}} --version)" = "$(treefmt --version)" ]
  # Treefmt's Biome wrapper must configure Biome without --config-path and preserve defaults when a repo customizes one field.
  biome_cfg=$(sed -n 's/.*--config-file=\([^ ]*\).*/\1/p' ${
    tsBiomeFixture.formatter.${system}
  }/bin/treefmt)
  [ -n "$biome_cfg" ] && grep -q '^\[formatter\.biome\]' "$biome_cfg"
  grep -q 'gen/\*\*' "$biome_cfg"
  grep -q 'command = .*/biome' "$biome_cfg"
  ! grep -q -- "--config-path" "$biome_cfg"
  mkdir -p repo/sub
  cp ${../../flake.nix} repo/flake.nix
  cp ${../../flake.lock} repo/flake.lock
  cd repo/sub
  ${shell.shellHook}
  [ "$QUEST_DEV_SHELL" = "$(dirname "$PWD")" ]
  [ "$HOOKED" = 1 ]
  (
    unset QUEST_DEV_SHELL
    ${extraShell.shellHook}
    [ "$QUEST_DEV_SHELL" = "$(dirname "$PWD")" ]
    [ "$EXTRA" = 1 ]
  )
  # No checkout at all; quest, not the hook, tells another flake's checkout apart.
  cd /
  ${shell.shellHook}
  [ -z "''${QUEST_DEV_SHELL+set}" ]
  # No mbx keeps the toolchain's Cargo.
  [ "$(cargo)" = toolchain ]
  # A stand-in mbx: one that names a shim puts it first, failing exit code and all.
  cd "$NIX_BUILD_TOP"
  mkdir -p fake shim
  printf '#!/bin/sh\necho shim\n' > shim/cargo
  chmod +x shim/cargo
  printf '#!/bin/sh\necho "mbx setup is installed and current: %s"\necho "rust-analyzer: missing"\nexit 1\n' \
    "$PWD/shim/cargo" > fake/mbx
  chmod +x fake/mbx
  (
    PATH=$PWD/fake:$PATH
    ${shell.shellHook}
    [ "$(cargo)" = shim ]
  )
  (
    PATH=$PWD/fake:$PATH
    ${extraShell.shellHook}
    [ "$(cargo)" = shim ]
    # A nested shell moves the shim back to the front instead of repeating it.
    once=$PATH
    PATH=/first:$PATH:$PWD/shim:$PWD/shim
    ${extraShell.shellHook}
    [ "$PATH" = "$PWD/shim:/first:''${once#*:}" ]
  )
  # One that names a missing shim, or prints no path, keeps the toolchain's, the latter loudly.
  for line in "mbx setup is not installed: $PWD/none/cargo" "unexpected"; do
    printf '#!/bin/sh\necho "%s"\n' "$line" > fake/mbx
    (
      PATH=$PWD/fake:$PATH
      {
        ${shell.shellHook}
      } 2> err
      [ "$(cargo)" = toolchain ]
    )
  done
  grep -q "not: unexpected" err
  touch "$out"
''

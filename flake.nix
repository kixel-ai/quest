{
  description = "Quest - versioned plans for repository work";

  # Kixel Quest's binary cache, which quest.toml opts this repository into.
  nixConfig = {
    extra-substituters = [ "https://nix.kixel.quest" ];
    extra-trusted-public-keys = [ "nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=" ];
  };

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
    # Builds `lib.mkFlake`'s formatter, so a repository using it needs no input of its own for it.
    treefmt-nix = {
      url = "github:numtide/treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # Builds `lib.mkFlake`'s Rust toolchain from `rust-toolchain.toml`, so a repository using it needs no input of its own.
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # token-max, which reads and prices agent sessions; the lock pins it so its JSON stays what the
    # parser reads. Its own quest input follows this flake, so the lock never chains older quest pins.
    token-max = {
      url = "github:kixel-ai/token-max";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.flake-utils.follows = "flake-utils";
      inputs.quest.follows = "";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      flake-utils,
      treefmt-nix,
      rust-overlay,
      token-max,
      ...
    }:
    let
      lib = {
        mkFlake = import ./nix/mk-flake.nix {
          quest = self;
          inherit treefmt-nix rust-overlay;
        };
        # A `shellHook` snippet putting mbx's Cargo shim ahead of the toolchain; `lib.mkFlake`'s dev shell runs it.
        mbxShellHook = builtins.readFile ./nix/mbx-shell-hook.sh;
      };
    in
    {
      inherit lib;
    }
    // lib.mkFlake {
      inherit self nixpkgs;
      overlays = [
        # bun.lock's packages, parsed once for every derivation that reads them.
        (final: _: { questBunLock = final.callPackage ./nix/lock.nix { }; })
      ];
      perSystem =
        { pkgs, system, ... }:
        let
          # A flake build cannot see tags, so it reports its commit.
          rev = self.shortRev or self.dirtyShortRev or null;
          quest = pkgs.callPackage ./nix/package.nix {
            inherit rev;
            questLock = pkgs.questBunLock;
          };
          # The kixel.quest visibility server, which the host configuration runs.
          server = pkgs.callPackage ./nix/server.nix { questLock = pkgs.questBunLock; };
          landWith =
            quest:
            pkgs.callPackage ./nix/land.nix {
              inherit quest;
              questLock = pkgs.questBunLock;
            };
          quest-land = landWith quest;
          jsShell = args: pkgs.mkShell (args // { inputsFrom = [ self.devShells.${system}.js ]; });
          # Gate cancellation tests need GNU time.
          testTools = [
            pkgs.time
          ]
          # The node_modules hook's lock, which util-linux provides on Linux.
          ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isDarwin [ pkgs.flock ];
          # ClickHouse resolves the local zone here on runners without /usr/share/zoneinfo.
          serverEnv.TZDIR = "${pkgs.tzdata}/share/zoneinfo";
        in
        {
          inherit quest;
          packages = {
            inherit quest quest-land server;
            default = quest;
          };
          apps.default = flake-utils.lib.mkApp { drv = quest; };
          devShells.format = jsShell {
            packages = [
              pkgs.shfmt
              pkgs.nixfmt
            ];
          };
          devShells.test = jsShell {
            # Gate cancellation runs Just recipes and the setup-mbx tests parse responses with jq.
            packages = testTools ++ [
              pkgs.just
              pkgs.jq
            ];
          };
          # The cache Worker's own toolchain: Wrangler, Vitest, and miniflare need Node.
          devShells.cache = jsShell { packages = [ pkgs.nodejs_24 ]; };
          devShells.server = jsShell {
            # Runs every package's suite, so the test shell's tools and ClickHouse.
            packages = testTools ++ [
              pkgs.just
              pkgs.jq
              pkgs.clickhouse
            ];
            env = serverEnv;
          };
          shell.packages = testTools ++ [
            # Export and price agent sessions.
            token-max.packages.${system}.default
            pkgs.clickhouse
          ];
          shell.shellHook = builtins.readFile ./nix/node-modules-hook.sh;
          shell.env = serverEnv;
          checks = {
            # The bundle and quest-land take no commit, so a commit that leaves their sources alone reuses them.
            package =
              let
                other = pkgs.callPackage ./nix/package.nix {
                  rev = "other";
                  questLock = pkgs.questBunLock;
                };
              in
              assert other.drvPath != quest.drvPath;
              assert other.bundle.drvPath == quest.bundle.drvPath;
              assert (landWith other).drvPath == quest-land.drvPath;
              quest;
          }
          # Linux, where the server is deployed and the sandbox runs ClickHouse.
          // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
            server = pkgs.callPackage ./nix/server-check.nix { inherit server; };
          }
          // {
            # `lib.mkFlake` as another repository calls it, with a stand-in quest: its dev shell excludes quest, carries
            # treefmt and names the root holding this flake, it puts mbx's Cargo shim ahead of the toolchain's when
            # mbx names one, and it adds the formatter and the tree check.
            mk-flake =
              let
                ci = builtins.fromTOML (builtins.readFile ./quest.toml);
                published =
                  task:
                  let
                    name = task.dev_shell or "default";
                  in
                  !(task.nix or true)
                  || (
                    assert self.devShells.${system} ? ${name} || throw "Missing devShells.${name} export";
                    builtins.elem "devShells.${name}" ci.repo.cache || throw "Missing devShells.${name} in repo.cache"
                  );
                # One import, shadowing the flake's own, for this whole check: a fresh one per fixture takes over a second.
                pkgs = import nixpkgs {
                  inherit system;
                  overlays = [ (import rust-overlay) ];
                };
                fixtureOf =
                  source: extra:
                  lib.mkFlake (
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
                edited = ./test/fixtures/mk-flake/edited;
                rustSrc = ./test/fixtures/mk-flake/rust;
                tsBiomeSrc = ./test/fixtures/mk-flake/ts-biome;
                pySrc = ./test/fixtures/mk-flake/py;
                bunMismatchSrc = ./test/fixtures/mk-flake/bun-mismatch;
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
                bunCheck = f: f.checks.${system}.bun-version;
                bunMismatch = fixtureOf bunMismatchSrc { };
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
              assert !((fixtureOf bunMismatchSrc { ts.checkBunPin = false; }).checks.${system} ? bun-version);
              assert !((fixtureOf bunMismatchSrc { ts.bun = false; }).checks.${system} ? bun-version);
              # Even in a mixed repository, JS passes survive Rust and interactive CLI upgrades.
              assert languages.js.drvPath == otherRust.js.drvPath;
              assert languages.rust.drvPath != otherRust.rust.drvPath;
              assert languages.js.drvPath == otherCli.js.drvPath;
              assert languages.default.drvPath != otherCli.default.drvPath;
              # The fixtures' shared nixpkgs gives the toolchain mkFlake's own import does.
              assert languages.rust.drvPath == otherCli.rust.drvPath;
              assert builtins.elem (pkgs.lib.getName pkgs.shellcheck) (
                map pkgs.lib.getName languages.lint.nativeBuildInputs
              );
              assert builtins.elem "uv" (map pkgs.lib.getName pyFixture.devShells.${system}.py.nativeBuildInputs);
              assert !(rustDisabled.devShells.${system} ? rust);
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
                # A matching Bun pin passes, as does none; a stale one fails its check.
                : ${bunCheck fixture} ${bunCheck tsBiomeFixture}
                grep -q "package.json pins bun@0.0.0" ${pkgs.testers.testBuildFailure (bunCheck bunMismatch)}/testBuildFailure.log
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
                cp ${./flake.nix} repo/flake.nix
                cp ${./flake.lock} repo/flake.lock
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
              '';
          };
        };
    };
}

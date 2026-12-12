{
  description = "Quest - versioned plans for repository work";

  # Kixel Quest's binary cache, which quest.toml opts this repository into.
  nixConfig = {
    extra-substituters = [ "https://nix.kixel.quest" ];
    extra-trusted-public-keys = [ "nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=" ];
  };

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    # Bun 1.4.4, ahead of `nixpkgs`: 1.4.2 passes its non-blocking stderr to the
    # commands it spawns, which uv aborts on (oven-sh/bun#43868). Drop this input
    # once `nixpkgs` reaches 1.4.4.
    nixpkgs-bun.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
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
    # A reviewed quest for the dev shell's merge driver, so local merges resolve
    # link lists without running the checkout's own, possibly unreviewed, code.
    # Only its source is pinned, so the lock never chains older pins. Dependabot's
    # weekly nix update bumps it in its own PR, without the cooldown; bump it by
    # hand with `nix flake update quest-pinned`.
    quest-pinned = {
      url = "github:kixel-ai/quest";
      flake = false;
    };
    # token-max, which reads and prices `quest usage`'s sessions; the lock pins it so its JSON stays what the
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
      nixpkgs-bun,
      flake-utils,
      treefmt-nix,
      rust-overlay,
      quest-pinned,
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
        (_: prev: { inherit (nixpkgs-bun.legacyPackages.${prev.stdenv.hostPlatform.system}) bun; })
        # bun.lock's packages, parsed once for every derivation that reads them. Named apart from the packages'
        # `questLock` argument, which the flake passes explicitly, so `callPackage` never hands it to the pinned quest,
        # whose own source tree it does not describe.
        (final: _: { questBunLock = final.callPackage ./nix/lock.nix { }; })
      ];
      fmt =
        { pkgs, ... }:
        let
          # The Prettier bun.lock pins, which `bun run check` runs from node_modules, so a fresh clone formats too.
          prettier = pkgs.runCommand "prettier" { } ''
            mkdir "$out"
            tar -xzf ${pkgs.questBunLock.tarball "prettier"} --strip-components=1 -C "$out"
          '';
        in
        {
          settings.formatter.prettier = {
            command = pkgs.lib.getExe pkgs.bun;
            options = [
              "${prettier}/bin/prettier.cjs"
              "--write"
            ];
            includes = [
              "*.ts"
              "*.mjs"
              "*.json"
            ];
            excludes = [ "packages/web/**" ];
          };
        };
      perSystem =
        { pkgs, system }:
        let
          # A flake build cannot see tags, so it reports its commit.
          rev = self.shortRev or self.dirtyShortRev or null;
          quest = pkgs.callPackage ./nix/package.nix {
            inherit rev;
            questLock = pkgs.questBunLock;
          };
          # The kixel.quest visibility server, which the host configuration runs.
          server = pkgs.callPackage ./nix/server.nix { questLock = pkgs.questBunLock; };
          # A pin from before builds took `rev` reads its version from package.json instead.
          pinnedPackage = "${quest-pinned}/nix/package.nix";
          questPinned = pkgs.callPackage pinnedPackage (
            pkgs.lib.optionalAttrs (pkgs.lib.functionArgs (import pinnedPackage) ? rev) {
              rev = quest-pinned.shortRev;
            }
          );
          manifest = pkgs.lib.importJSON ./package.json;
          # package.json's packageManager pins Bun for CI runners without Nix.
          bunVersion = pkgs.lib.removePrefix "bun@" manifest.packageManager;
          # Worker tests and Wrangler require Node. Gate cancellation tests need GNU time.
          testTools = [
            pkgs.nodejs_24
            pkgs.time
          ];
          # ClickHouse resolves the local zone here on runners without /usr/share/zoneinfo.
          serverEnv.TZDIR = "${pkgs.tzdata}/share/zoneinfo";
        in
        {
          # The dev shell's: `quest resolve` for the merge driver; `just` and `bun run quest` run the checkout.
          quest = questPinned;
          packages = {
            inherit quest server;
            default = quest;
          };
          apps.default = flake-utils.lib.mkApp { drv = quest; };
          devShells.format = pkgs.mkShell {
            inputsFrom = [ self.devShells.${system}.js ];
            packages = [
              pkgs.shfmt
              pkgs.nixfmt
            ];
          };
          devShells.test = pkgs.mkShell {
            inputsFrom = [ self.devShells.${system}.js ];
            # Gate cancellation runs Just recipes. The setup-mbx tests parse responses with jq.
            packages = testTools ++ [
              pkgs.just
              pkgs.jq
            ];
          };
          devShells.server = pkgs.mkShell {
            inputsFrom = [ self.devShells.${system}.js ];
            packages = [
              pkgs.nodejs_24
              pkgs.clickhouse
            ];
            env = serverEnv;
          };
          shell.packages = testTools ++ [
            # Exports and prices `quest usage`'s sessions.
            token-max.packages.${system}.default
            pkgs.clickhouse
          ];
          shell.env = serverEnv;
          checks = {
            # The bundle takes no commit, so a commit that leaves the CLI's sources alone reuses it.
            package =
              assert
                (pkgs.callPackage ./nix/package.nix {
                  rev = "other";
                  questLock = pkgs.questBunLock;
                }).bundle.drvPath == quest.bundle.drvPath;
              quest;
          }
          # Linux, where the server is deployed and the sandbox runs ClickHouse.
          // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
            server = pkgs.callPackage ./nix/server-check.nix { inherit server; };
          }
          // {
            # The checkout's build checks the tree, since its rules may be newer than the pinned quest's.
            quest = pkgs.runCommand "quest-check" { nativeBuildInputs = [ quest ]; } ''
              quest --root ${self} check
              touch "$out"
            '';
            bun-version = pkgs.runCommand "bun-version" { } ''
              if [ "${pkgs.bun.version}" != "${bunVersion}" ]; then
                echo "package.json pins bun@${bunVersion}, but the flake provides Bun ${pkgs.bun.version}" >&2
                exit 1
              fi
              touch "$out"
            '';
            # `lib.mkFlake` as another repository calls it, with a stand-in quest: its dev shell carries quest and
            # treefmt and names the root holding this flake, it puts mbx's Cargo shim ahead of the toolchain's when
            # mbx names one, and it adds the formatter and the tree check.
            mk-flake =
              let
                fixtureOf =
                  source: extra:
                  lib.mkFlake (
                    {
                      inherit nixpkgs;
                      self = source;
                      systems = [ system ];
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
                rustDisabledNames = namesOf (fixtureOf rustSrc { rust = false; });
                mixed = extra: (fixtureOf rustSrc ({ ts = true; } // extra)).devShells.${system};
                languages = mixed { };
                otherRust = mixed { rust.profile = "default"; };
                otherCli = mixed { overlays = [ (_: _: { gh = pkgs.hello; }) ]; };
                ci = builtins.fromTOML (builtins.readFile ./quest.toml);
                published =
                  task:
                  let
                    name = task.dev_shell or "default";
                  in
                  !(task.nix or true)
                  || (self.devShells.${system} ? ${name} && builtins.elem "devShells.${name}" ci.repo.cache);
                tsBiomeFixture = fixtureOf tsBiomeSrc {
                  fmt = {
                    settings.formatter.biome.excludes = [ "gen/**" ];
                  };
                };
                tsBiomeNames = namesOf tsBiomeFixture;
                pyNames = namesOf (fixtureOf pySrc { });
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
              assert fixture.checks.${system} ? quest;
              assert builtins.all published (builtins.attrValues (ci.tests // ci.setup));
              # The shell's derivation, which keys every cached Nix pass, holds no flake bytes.
              assert (fixtureOf edited { }).devShells.${system}.default.drvPath == shell.drvPath;
              # Even in a mixed repository, JS passes survive Rust and interactive CLI upgrades.
              assert languages.js.drvPath == otherRust.js.drvPath;
              assert languages.rust.drvPath != otherRust.rust.drvPath;
              assert languages.js.drvPath == otherCli.js.drvPath;
              assert languages.default.drvPath != otherCli.default.drvPath;
              assert builtins.elem (pkgs.lib.getName pkgs.shellcheck) (
                map pkgs.lib.getName languages.lint.nativeBuildInputs
              );
              assert builtins.elem "uv" (
                map pkgs.lib.getName (fixtureOf pySrc { }).devShells.${system}.py.nativeBuildInputs
              );
              assert !((fixtureOf rustSrc { rust = false; }).devShells.${system} ? rust);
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
                hello --version >/dev/null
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
                cp ${self}/flake.nix ${self}/flake.lock repo/
                cd repo/sub
                ${shell.shellHook}
                [ "$QUEST_DEV_SHELL" = "$(dirname "$PWD")" ]
                [ "$HOOKED" = 1 ]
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

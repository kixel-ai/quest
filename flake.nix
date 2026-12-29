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
      cc = false;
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
          jsShell = args: pkgs.mkShellNoCC (args // { inputsFrom = [ self.devShells.${system}.js ]; });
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
            # Runs the server and end-to-end suites, which need the test tools, just, jq, and ClickHouse.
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
            package = import ./nix/checks/package.nix {
              inherit
                pkgs
                quest
                quest-land
                landWith
                ;
            };
            # Windows runs the Biome mise.toml pins, so a nixpkgs bump must move both.
            biome-version = pkgs.runCommand "biome-version" { } ''
              if ! grep -Fxq 'biome = "${pkgs.biome.version}"' ${./mise.toml}; then
                echo "mise.toml must pin the flake's Biome: biome = \"${pkgs.biome.version}\"" >&2
                exit 1
              fi
              touch "$out"
            '';
          }
          # Linux, where the server is deployed and the sandbox runs ClickHouse.
          // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
            server = pkgs.callPackage ./nix/server-check.nix { inherit server; };
          }
          // {
            mk-flake = import ./nix/checks/mk-flake.nix {
              inherit
                self
                nixpkgs
                rust-overlay
                system
                ;
              inherit (lib) mkFlake;
            };
          };
        };
    };
}

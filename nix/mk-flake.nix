# `quest.lib.mkFlake`: a repository's per-system flake outputs, with Quest's dev
# shell, auto-detected language toolchains and formatters, and tree check added,
# so a repository pins only `quest` (with `nixpkgs.follows = "quest/nixpkgs"`).
# treefmt-nix and rust-overlay stay inputs of Quest's flake, not the repository's.
{
  # Quest's own flake, whose `quest` package the sandboxed check uses by default.
  quest,
  treefmt-nix,
  rust-overlay,
}:
{
  # The repository's flake, whose root manifests drive auto-detection and whose source `checks.quest` validates.
  self,
  # The repository's nixpkgs input.
  nixpkgs,
  # The pinned nixpkgs supports only Apple Silicon on macOS.
  systems ? [
    "x86_64-linux"
    "aarch64-linux"
    "aarch64-darwin"
  ],
  overlays ? [ ],
  # Keep a compiler by default for native JS addons and Python extensions. Rust requires it.
  cc ? true,
  # Language presets: auto-detected from root manifests when null; pass false to disable,
  # true to enable with defaults, or an attrset to customize.
  rust ? null,
  ts ? null,
  python ? null,
  # A treefmt-nix module, such as `{ programs.prettier.enable = true; }`; base and detected formatters use mkDefault.
  fmt ? { },
  # `{ pkgs, system, mkShell, rustToolchain, treefmt, ... }` to this system's outputs: `shell`, the arguments of the
  # default dev shell's `mkShell`, which `devShells.default` cannot replace; `quest`, the package for `checks.quest`; and any outputs, such as `packages`,
  # `checks`, or `apps`, merged with those this adds. `mkShell` uses the selected stdenv with the checkout marker and mbx
  # hook when cc is enabled, `rustToolchain` is null when Rust is off, and `treefmt` is the formatter.
  perSystem ? _: { },
  # Internal, for Quest's own checks: an imported nixpkgs per system, with rust-overlay applied, to use instead of
  # importing `nixpkgs` once per call. It cannot combine with `overlays`, which only an import applies.
  pkgsBySystem ? { },
}:
assert
  pkgsBySystem == { }
  || overlays == [ ]
  || throw "mkFlake: pkgsBySystem ignores overlays; pass only one";
let
  inherit (nixpkgs) lib;
  has = path: builtins.pathExists (self + "/${path}");
  hasRust = has "Cargo.toml";
  hasTs = has "package.json" || has "tsconfig.json";
  hasPython = has "pyproject.toml";
  hasBiome = has "biome.jsonc" || has "biome.json";
  hasGithub = has ".github";
  # Taplo's defaults reflow long arrays, so only a repo that configures it opts into TOML formatting.
  hasTaplo = has ".taplo.toml" || has "taplo.toml";
  packageJson = builtins.path {
    path = self + "/package.json";
    name = "package.json";
  };

  rustEnabled = if rust == null then hasRust else rust != false;
  rustCfg = if builtins.isAttrs rust then rust else { };

  tsEnabled = if ts == null then hasTs else ts != false;
  tsCfg = if builtins.isAttrs ts then ts else { };

  pythonEnabled = if python == null then hasPython else python != false;
  pythonCfg = if builtins.isAttrs python then python else { };

  defaultRustExtensions = [
    "rustfmt"
    "clippy"
    "rust-src"
    "rust-analyzer"
    "llvm-tools"
  ];

  # Parse rust-toolchain.toml at eval time so the shell derivation holds only the resolved toolchain, never flake bytes.
  rustToolchainSpec =
    let
      path =
        if rustCfg ? toolchain then
          rustCfg.toolchain
        else if has "rust-toolchain.toml" then
          self + "/rust-toolchain.toml"
        else
          null;
    in
    if path == null then null else (builtins.fromTOML (builtins.readFile path)).toolchain or { };

  outputs =
    system:
    let
      pkgs =
        pkgsBySystem.${system} or (import nixpkgs {
          inherit system;
          overlays = lib.optionals rustEnabled [ (import rust-overlay) ] ++ overlays;
        });
      rustToolchain =
        if !rustEnabled then
          null
        else if rustToolchainSpec != null then
          pkgs.rust-bin.fromRustupToolchain (
            rustToolchainSpec
            // {
              profile = rustCfg.profile or (rustToolchainSpec.profile or "minimal");
              components = lib.unique (
                (rustToolchainSpec.components or [ ]) ++ (rustCfg.extensions or defaultRustExtensions)
              );
              targets = lib.unique ((rustToolchainSpec.targets or [ ]) ++ (rustCfg.targets or [ ]));
            }
          )
        else
          pkgs.rust-bin.stable.latest.${rustCfg.profile or "minimal"}.override {
            extensions = rustCfg.extensions or defaultRustExtensions;
            targets = rustCfg.targets or [ ];
          };

      tsBun = tsEnabled && (tsCfg.bun or true);
      tsTsc = tsEnabled && (tsCfg.tsc or true);
      tsBiome = tsEnabled && (tsCfg.biome or hasBiome);
      pythonUv = pythonEnabled && (pythonCfg.uv or true);
      pythonRuff = pythonEnabled && (pythonCfg.ruff or true);
      pythonPyright = pythonEnabled && (pythonCfg.pyright or true);
      pythonPytest = pythonEnabled && (pythonCfg.pytest or true);
      pythonEnv = pkgs.python3.withPackages (ps: [
        ps.pytest
        ps.pytest-asyncio
        ps.pytest-timeout
      ]);

      own = perSystem {
        inherit
          pkgs
          system
          mkShell
          rustToolchain
          treefmt
          ;
      };
      questPackage = own.quest or quest.packages.${system}.quest;
      treefmt =
        (treefmt-nix.lib.evalModule pkgs {
          imports = [ fmt ];
          projectRootFile = "flake.nix";
          programs.nixfmt.enable = lib.mkDefault true;
          programs.shfmt = {
            enable = lib.mkDefault true;
            # Use .editorconfig's indentation.
            indent_size = lib.mkDefault null;
          };
          programs.taplo.enable = lib.mkDefault hasTaplo;
          programs.rustfmt = lib.mkIf rustEnabled {
            enable = lib.mkDefault true;
            package = lib.mkDefault rustToolchain;
          };
          # Invoke Biome without treefmt-nix's generated `--config-path` so Biome discovers the checkout's biome.jsonc.
          # Apply `mkDefault` per field so a repo can customize e.g. `excludes` without dropping `command` or `options`.
          settings.formatter.biome = lib.mkIf tsBiome {
            command = lib.mkDefault (pkgs.lib.getExe pkgs.biome);
            options = lib.mkDefault [
              "format"
              "--write"
              "--no-errors-on-unmatched"
            ];
            includes = lib.mkDefault [
              "*.js"
              "*.ts"
              "*.mjs"
              "*.mts"
              "*.cjs"
              "*.cts"
              "*.jsx"
              "*.tsx"
              "*.json"
              "*.jsonc"
              "*.css"
            ];
          };
          programs.ruff-format.enable = lib.mkIf pythonRuff (lib.mkDefault true);
        }).config.build.wrapper;

      lintPackages = [
        pkgs.shellcheck
        pkgs.shfmt
        pkgs.nixfmt
        pkgs.taplo
      ]
      ++ lib.optionals hasGithub [
        (pkgs.callPackage ./arbitre.nix { })
        pkgs.actionlint
        pkgs.zizmor
      ];
      rustPackages = lib.optionals rustEnabled (
        [ rustToolchain ]
        ++ lib.optionals (rustCfg.tools or true) [
          pkgs.cargo-nextest
          pkgs.cargo-deny
          pkgs.cargo-shear
          pkgs.cargo-sort
        ]
      );
      jsPackages =
        lib.optionals tsBun [ pkgs.bun ]
        ++ lib.optionals tsTsc [ pkgs.typescript ]
        ++ lib.optionals tsBiome [ pkgs.biome ];
      pyPackages =
        lib.optionals pythonUv [ pkgs.uv ]
        ++ lib.optionals pythonRuff [ pkgs.ruff ]
        ++ lib.optionals pythonPyright [ pkgs.pyright ]
        ++ lib.optionals pythonPytest [ pythonEnv ];
      # The land daemon needs flock. Quest's tests also need script for their terminal.
      linuxTools = lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.util-linux ];
      # treefmt refers to all enabled toolchains, so keep it with the interactive tools.
      presetPackages = [
        treefmt
        pkgs.just
        pkgs.jq
        pkgs.git
        pkgs.gh
        pkgs.direnv
      ]
      ++ lintPackages
      ++ rustPackages
      ++ jsPackages
      ++ pyPackages
      ++ linuxTools;

      # Name the checkout without embedding its path or flake bytes in any shell derivation.
      rootHook = ''
        QUEST_DEV_SHELL=$PWD
        while [ ! -f "$QUEST_DEV_SHELL/flake.nix" ] && [ "$QUEST_DEV_SHELL" != / ]; do
          QUEST_DEV_SHELL=$(dirname "$QUEST_DEV_SHELL")
        done
        if [ -f "$QUEST_DEV_SHELL/flake.nix" ]; then
          export QUEST_DEV_SHELL
        else
          unset QUEST_DEV_SHELL
        fi
      '';
      shellBuilder = if cc then pkgs.mkShell else pkgs.mkShellNoCC;
      # The mbx hook puts its Cargo shim first even if the shell's own hook changed PATH.
      mkShell =
        args:
        shellBuilder (
          args
          // {
            shellHook =
              rootHook + (args.shellHook or "") + lib.optionalString cc ("\n" + quest.lib.mbxShellHook);
          }
        );
      presets = {
        lint = lintPackages;
      }
      // lib.optionalAttrs rustEnabled { rust = rustPackages; }
      // lib.optionalAttrs tsEnabled { js = jsPackages; }
      // lib.optionalAttrs pythonEnabled { py = pyPackages; };
      taskShells = lib.mapAttrs (
        name: tools:
        (if name == "lint" then pkgs.mkShellNoCC else shellBuilder) {
          packages = [ pkgs.gitMinimal ] ++ tools ++ linuxTools;
          shellHook = rootHook + lib.optionalString (name == "rust") quest.lib.mbxShellHook;
        }
      ) presets;

      shell = own.shell or { };
      repoPackages = shell.packages or [ ];
      # A repo package replaces the preset of the same name, so a repo pinning its own `just` holds one version.
      repoNames = map lib.getName repoPackages;
      # The repository's shell, with explicit repo packages ahead of quest's presets on PATH.
      default = mkShell (
        shell
        // {
          packages = lib.unique (
            repoPackages ++ builtins.filter (p: !(builtins.elem (lib.getName p) repoNames)) presetPackages
          );
        }
      );
    in
    removeAttrs own [
      "quest"
      "shell"
    ]
    // {
      devShells =
        assert
          !(own ? devShells.default)
          || throw "mkFlake: perSystem sets devShells.default, which mkFlake builds; pass its arguments as `shell`";
        taskShells
        // own.devShells or { }
        // {
          inherit default;
        };
      formatter = treefmt;
      checks = {
        quest = pkgs.runCommand "quest-check" { nativeBuildInputs = [ questPackage ]; } ''
          quest --root ${self} check
          touch "$out"
        '';
      }
      # Read package.json in the build, never at evaluation, so editing it keeps every dev shell's derivation.
      // lib.optionalAttrs (tsBun && has "package.json" && tsCfg.checkBunPin or true) {
        bun-version = pkgs.runCommand "bun-version" { nativeBuildInputs = [ pkgs.jq ]; } ''
          pin=$(jq -r '.packageManager // ""' ${packageJson})
          # Corepack may append a hash, as in `bun@1.2.3+sha512.abc`.
          if [[ "$pin" == bun@* && "''${pin%%+*}" != "bun@${pkgs.bun.version}" ]]; then
            echo "package.json pins $pin, but the flake provides Bun ${pkgs.bun.version}" >&2
            exit 1
          fi
          touch "$out"
        '';
      }
      // own.checks or { };
    };
  bySystem = lib.genAttrs systems outputs;
  names = lib.unique (lib.concatMap lib.attrNames (lib.attrValues bySystem));
in
# From each system's outputs to each output's systems, as flakes lay them out.
lib.genAttrs names (
  name:
  # Rust detection reads self, which is recursive until the flake's output names are known.
  assert cc || !rustEnabled || throw "mkFlake: cc = false cannot be combined with Rust";
  lib.mapAttrs (_: each: each.${name}) (lib.filterAttrs (_: each: each ? ${name}) bySystem)
)

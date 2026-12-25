# The `quest` CLI built from source: the same Bun bundle `bun run build` makes, reporting `rev`, the commit the flake
# passes, as its version. The bundle leaves the version a placeholder this derivation fills in, so a new commit that
# leaves the CLI's sources alone reuses the bundle and only copies it.
{
  lib,
  stdenvNoCC,
  callPackage,
  bun,
  questLock ? callPackage ./lock.nix { },
  rev ? null,
}:
let
  version = if rev == null then "dev" else rev;
  manifest = lib.importJSON ../package.json;
  # A JavaScript string literal no source file contains, so filling it in replaces only the version.
  placeholder = builtins.toJSON "@quest-version@";

  bundle = stdenvNoCC.mkDerivation {
    pname = "${manifest.name}-bundle";
    version = "0";

    src = lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions [
        ../package.json
        ../bunfig.toml
        ../tsconfig.json
        ../packages/cli/assets
        ../packages/cli/bunfig.toml
        ../packages/cli/package.json
        ../packages/cli/src
        ../packages/core/package.json
        ../packages/core/src
        ../packages/github/package.json
        ../packages/github/src
        ../packages/local/package.json
        ../packages/local/src
        ../packages/manifest/package.json
        ../packages/manifest/src
        ../packages/protocol/package.json
        ../packages/protocol/src
      ];
    };

    nativeBuildInputs = [ bun ];
    # The bundle is self-contained, so a build-time path it embeds fails here instead of growing the closure.
    allowedReferences = [ bun ];

    configurePhase = ''
      runHook preConfigure
      ${questLock.nodeModules {
        workspaces = [
          ../packages/cli
          ../packages/core
          ../packages/github
          ../packages/local
          ../packages/manifest
          ../packages/protocol
        ];
        copy = true;
      }}
      runHook postConfigure
    '';

    buildPhase = ''
      runHook preBuild
      export HOME=$TMPDIR
      bun run bundle --define ${lib.escapeShellArg "QUEST_VERSION=${placeholder}"}
      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall
      install -Dm755 dist/quest.js $out/bin/quest
      # The bundle's `#!/usr/bin/env -S bun --no-env-file` names this Bun directly. Its one argument
      # needs no `env -S`, and the line stays within the 128 bytes kernels before Linux 5.1 read.
      sed -i '1c #!${lib.getExe bun} --no-env-file' $out/bin/quest
      runHook postInstall
    '';
  };
in
stdenvNoCC.mkDerivation {
  pname = manifest.name;
  inherit version;

  dontUnpack = true;
  # The bundle's fixup already ran; this copy changes only the version string.
  dontFixup = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 ${bundle}/bin/quest $out/bin/quest
    substituteInPlace $out/bin/quest --replace-fail ${lib.escapeShellArg placeholder} ${lib.escapeShellArg (builtins.toJSON version)}
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    [ "$($out/bin/quest --version)" = ${lib.escapeShellArg "quest ${version}"} ]
    runHook postInstallCheck
  '';

  # The rev-free bundle.
  passthru = { inherit bundle; };

  meta = {
    inherit (lib.importJSON ../packages/cli/package.json) description;
    homepage = "https://github.com/kixel-ai/quest";
    license = with lib.licenses; [
      mit
      asl20
    ];
    mainProgram = "quest";
  };
}

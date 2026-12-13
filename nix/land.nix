# The internal queue daemon runs the public quest merge driver from the same revision.
{
  lib,
  stdenvNoCC,
  bun,
  git,
  makeWrapper,
  quest,
  questLock,
}:
let
  workspaces = [
    ../packages/land
    ../packages/cli
    ../packages/core
    ../packages/protocol
  ];
in
stdenvNoCC.mkDerivation {
  name = "quest-land";
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../bunfig.toml
      ../tsconfig.json
      ../packages/land/src
      ../packages/land/package.json
      ../packages/cli
      ../packages/core
      ../packages/protocol/src
      ../packages/protocol/package.json
      ../packages/server/src/shared
      ../assets
    ];
  };
  nativeBuildInputs = [
    bun
    makeWrapper
  ];
  configurePhase = questLock.nodeModules {
    inherit workspaces;
    copy = true;
  };
  buildPhase = ''
    export HOME=$TMPDIR
    bun build packages/land/src/bin.ts --target=bun --outfile=quest-land.js
  '';
  installPhase = ''
    install -Dm644 quest-land.js "$out/lib/quest-land.js"
    makeWrapper ${lib.getExe bun} "$out/bin/quest-land" \
      --add-flags "--no-env-file $out/lib/quest-land.js" \
      --prefix PATH : ${
        lib.makeBinPath [
          quest
          git
        ]
      }
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    "$out/bin/quest-land" --help
  '';
  meta.mainProgram = "quest-land";
}

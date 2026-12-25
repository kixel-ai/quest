# The internal queue daemon runs the public quest merge driver from the same revision.
{
  lib,
  stdenvNoCC,
  bun,
  git,
  makeWrapper,
  util-linux,
  quest,
  questLock,
}:
let
  workspaces = [
    ../packages/land
    ../packages/local
    ../packages/manifest
    ../packages/core
    ../packages/github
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
      ../packages/local/package.json
      ../packages/local/src
      ../packages/manifest/package.json
      ../packages/manifest/src
      ../packages/core/package.json
      ../packages/core/src
      ../packages/github/package.json
      ../packages/github/src
      ../packages/protocol/src
      ../packages/protocol/package.json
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
    # Picks each package's production build, as the CLI's bundle script does.
    NODE_ENV=production bun build packages/land/src/bin.ts --target=bun --outfile=quest-land.js
  '';
  installPhase = ''
    install -Dm644 quest-land.js "$out/lib/quest-land.js"
    makeWrapper ${lib.getExe bun} "$out/bin/quest-land" \
      --add-flags "--no-env-file $out/lib/quest-land.js" \
      --prefix PATH : ${
        lib.makeBinPath (
          [
            # Rev-free, so a commit that leaves the sources alone reuses this build. The daemon runs only
            # `quest resolve`, never `--version`.
            quest.bundle
            git
          ]
          ++ lib.optional stdenvNoCC.hostPlatform.isLinux util-linux
        )
      }
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    "$out/bin/quest-land" --help
  ''
  + lib.optionalString stdenvNoCC.hostPlatform.isLinux ''
    # Contend the first lock to test startup without a service PATH or network access.
    ${lib.getExe git} init -q fixture
    ${lib.getExe git} -C fixture remote add origin https://github.com/example/project.git
    bun -e 'await Bun.write("key", require("crypto").generateKeyPairSync("ed25519").privateKey.export({type:"pkcs8", format:"pem"}))'
    if QUEST_LAND_KEY="$PWD/key" ${lib.getExe' util-linux "flock"} fixture/.git/quest-land-main.lock \
      env PATH="" "$out/bin/quest-land" --root fixture --state state --base main --app-id 1 2> startup.log; then
      exit 1
    fi
    cat startup.log
    grep -Fx "another quest land daemon holds this checkout" startup.log
  '';
  meta.mainProgram = "quest-land";
}

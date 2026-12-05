# The `quest` CLI built from source: the same Bun bundle `bun run build` makes,
# reporting `rev`, the commit the flake passes, as its version.
{
  lib,
  stdenvNoCC,
  callPackage,
  bun,
  rev ? null,
}:
let
  version = if rev == null then "dev" else rev;
  manifest = lib.importJSON ../package.json;
  lock = callPackage ./lock.nix { };
in
stdenvNoCC.mkDerivation {
  pname = manifest.name;
  inherit version;

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../bunfig.toml
      ../tsconfig.json
      ../packages/cli
      ../packages/core
      # The host-local sync-tree command uses the server's readers and GitHub App credentials.
      ../packages/server/src/sync-tree.ts
      ../packages/server/src/tree.ts
      ../packages/server/src/clickhouse.ts
      ../packages/server/src/webhook.ts
      ../packages/server/src/http.ts
      ../packages/server/src/github.ts
      ../packages/server/src/repositories.ts
      ../packages/cache/src/app-key.ts
      ../packages/cache/src/crypto.ts
      ../assets
    ];
  };

  nativeBuildInputs = [ bun ];

  # The tarball of a package bun.lock pins, by its lock key, such as the formatter's Prettier.
  passthru = { inherit (lock) tarball; };

  configurePhase = ''
    runHook preConfigure
    mkdir -p node_modules/@kixel-ai
    ln -s ../../packages/core node_modules/@kixel-ai/quest-core
    ln -s ../../packages/cli node_modules/@kixel-ai/quest-cli
    ${lock.unpack [
      ../packages/cli
      ../packages/core
    ]}
    runHook postConfigure
  '';

  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    bun run bundle --define ${lib.escapeShellArg "QUEST_VERSION=${builtins.toJSON version}"}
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

  meta = {
    inherit (manifest) description;
    homepage = "https://github.com/kixel-ai/quest";
    license = with lib.licenses; [
      mit
      asl20
    ];
    mainProgram = "quest";
  };
}

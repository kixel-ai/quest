# The kixel.quest visibility server and its local commands run from source on Bun. The server reads its migrations from
# disk beside the code, which a bundle would move.
{
  lib,
  stdenvNoCC,
  callPackage,
  bun,
  git,
  questLock ? callPackage ./lock.nix { },
}:
let
  # Workspaces whose code the server imports, by package name or relative path.
  workspaces = [
    ../packages/server
    ../packages/core
    ../packages/github
    ../packages/protocol
  ];
in
stdenvNoCC.mkDerivation {
  # No commit in the name, so the derivation and its check rebuild only when the files it reads change.
  name = "kixel-quest-server";

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../bunfig.toml
      ../tsconfig.json
      ../packages/server/package.json
      ../packages/server/tsconfig.json
      ../packages/server/src
      ../packages/server/assets
      ../design/theme/logo.svg
      ../packages/server/dashboards
      ../packages/server/migrations
      ../packages/core/package.json
      ../packages/core/src
      ../packages/github/package.json
      ../packages/github/src
      ../packages/protocol/package.json
      ../packages/protocol/src
    ];
  };

  configurePhase = ''
    runHook preConfigure
    ${questLock.nodeModules { inherit workspaces; }}
    runHook postConfigure
  '';

  dontBuild = true;

  # bunfig.toml's text loader for Markdown and its refusal of `.env` files apply from any working directory, and git,
  # which push webhooks fetch quest trees with, is on the PATH even where a service's lacks it. An empty
  # PATH adds nothing, as a trailing colon would search the working directory.
  installPhase = ''
    runHook preInstall
    share=$out/share/kixel-quest
    mkdir -p $share $out/bin
    cp -r . $share
    for entry in server:main sync-tree:shared/sync-tree breakage-override:breakage-override; do
      bin=$out/bin/kixel-quest-''${entry%%:*}
      printf '#!%s\nPATH=%s''${PATH:+:$PATH} exec %s --config=%s --no-env-file %s "$@"\n' \
        "${stdenvNoCC.shell}" "${lib.getBin git}/bin" "${lib.getExe bun}" "$share/bunfig.toml" \
        "$share/packages/server/src/''${entry#*:}.ts" > "$bin"
      chmod +x "$bin"
    done
    runHook postInstall
  '';

  meta = {
    description = "The kixel.quest visibility server and its local admin commands";
    homepage = "https://github.com/kixel-ai/quest";
    license = with lib.licenses; [
      mit
      asl20
    ];
    mainProgram = "kixel-quest-server";
    platforms = lib.platforms.unix;
  };
}

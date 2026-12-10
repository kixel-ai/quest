# The kixel.quest visibility server and its local commands run from source on Bun. The server reads its migrations from
# disk beside the code, which a bundle would move. The build writes the Grafana dashboards the host provisions to
# share/kixel-quest/dashboards.
{
  lib,
  stdenvNoCC,
  callPackage,
  bun,
  git,
}:
let
  lock = callPackage ./lock.nix { };
  # Workspaces whose code the server imports, by package name or relative path.
  workspaces = [
    ../packages/server
    ../packages/core
    ../packages/cli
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
      ../packages/server/dashboards
      ../packages/server/migrations
      ../packages/core
      ../packages/cli/package.json
      ../packages/cli/src
      # The GitHub App's key handling, shared with the cache Worker.
      ../packages/cache/src/shared
      # The CLI modules the server imports load these as text.
      ../assets
    ];
  };

  configurePhase = ''
    runHook preConfigure
    ${lock.unpack workspaces}
    runHook postConfigure
  '';

  # Written to the source root, so the install's copy puts them at share/kixel-quest/dashboards.
  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    ${lib.getExe bun} --no-env-file packages/server/dashboards/build.ts dashboards
    runHook postBuild
  '';

  # bunfig.toml's text loader for Markdown and its refusal of `.env` files apply from any working directory, and git,
  # which push webhooks fetch quest trees with, is on the PATH even where a service's lacks it.
  installPhase = ''
    runHook preInstall
    share=$out/share/kixel-quest
    mkdir -p $share $out/bin
    cp -r . $share
    for entry in server:main backfill:backfill breakage-override:breakage-override; do
      bin=$out/bin/kixel-quest-''${entry%%:*}
      printf '#!%s\nPATH=%s:$PATH exec %s --config=%s --no-env-file %s "$@"\n' \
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

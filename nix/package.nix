# The `quest` CLI built from source: the same Bun bundle `bun run build` makes,
# reporting `rev`, the commit the flake passes, as its version.
{
  lib,
  stdenvNoCC,
  bun,
  fetchurl,
  rev ? null,
}:
let
  version = if rev == null then "dev" else rev;
  manifest = lib.importJSON ../package.json;
  # bun.lock is JSON with trailing commas.
  lock = builtins.fromJSON (
    lib.concatMapStrings (part: if lib.isList part then lib.head part else part) (
      builtins.split ",([[:space:]]*[]}])" (builtins.readFile ../bun.lock)
    )
  );
  packages = lock.packages;
  dependencies = workspace: (lib.importJSON (workspace + "/package.json")).dependencies;
  coreName = "@kixel-ai/quest-core";

  # A lock key is the chain of package names from the root, so `a/@s/b` is
  # `@s/b` nested under `a`.
  segments =
    key:
    lib.foldl' (
      acc: part:
      if acc != [ ] && builtins.match "@[^/]*" (lib.last acc) != null then
        lib.init acc ++ [ "${lib.last acc}/${part}" ]
      else
        acc ++ [ part ]
    ) [ ] (lib.splitString "/" key);

  # The lockfile also covers the Worker and the test tooling, which the CLI
  # bundle never touches. Keep only the entries its runtime dependencies reach,
  # resolved the way Bun does: the nearest enclosing package wins.
  resolve =
    from: name:
    let
      scopes = if from == "" then [ ] else segments from;
    in
    lib.findFirst (key: packages ? ${key}) null (
      lib.genList (i: lib.concatStringsSep "/" (lib.take (lib.length scopes - i) scopes ++ [ name ])) (
        lib.length scopes + 1
      )
    );
  reach = from: deps: lib.filter (key: key != null) (map (resolve from) (lib.attrNames deps));
  closure = builtins.genericClosure {
    startSet = map (key: { inherit key; }) (
      reach "@kixel-ai/quest-cli" (builtins.removeAttrs (dependencies ../packages/cli) [ coreName ])
      ++ reach coreName (dependencies ../packages/core)
    );
    operator =
      { key }:
      let
        meta = lib.elemAt packages.${key} 2;
      in
      map (key: { inherit key; }) (
        reach key (
          meta.dependencies or { } // meta.optionalDependencies or { } // meta.peerDependencies or { }
        )
      );
  };

  # Each entry is [ "name@version" registry metadata integrity ].
  tarball =
    key:
    let
      entry = packages.${key};
      name = lib.last (segments key);
      version = lib.removePrefix "${name}@" (lib.head entry);
    in
    fetchurl {
      url = "https://registry.npmjs.org/${name}/-/${baseNameOf name}-${version}.tgz";
      hash = lib.elemAt entry 3;
    };
  unpack =
    { key }:
    let
      dir = lib.concatMapStringsSep "/" (name: "node_modules/${name}") (segments key);
    in
    ''
      mkdir -p ${dir}
      tar -xzf ${tarball key} --strip-components=1 -C ${dir}
    '';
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
  passthru = { inherit tarball; };

  configurePhase = ''
    runHook preConfigure
    mkdir -p node_modules/@kixel-ai
    ln -s ../../packages/core node_modules/@kixel-ai/quest-core
    ln -s ../../packages/cli node_modules/@kixel-ai/quest-cli
    ${lib.concatMapStrings unpack closure}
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

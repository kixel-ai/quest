# bun.lock's npm packages for a Nix build: the tarball of each, and the node_modules a set of workspaces reaches, laid
# out as `bun install` would. flake.nix's overlay calls this once per nixpkgs, as `pkgs.questBunLock`, so the lock is
# parsed once however many derivations read it.
{
  lib,
  fetchurl,
  runCommand,
}:
let
  # bun.lock is JSON with trailing commas.
  lock = builtins.fromJSON (
    lib.concatMapStrings (part: if lib.isList part then lib.head part else part) (
      builtins.split ",([[:space:]]*[]}])" (builtins.readFile ../bun.lock)
    )
  );
  packages = lock.packages;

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

  # Resolved the way Bun does: the nearest enclosing package wins.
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
in
{
  inherit tarball;

  # The shell that links each workspace into ./node_modules and puts in every lock entry the workspaces reach
  # through their npm dependencies, a dependency nested under a workspace into that workspace's own node_modules. The
  # entries come unpacked from one derivation whose inputs are only their tarballs, so a source edit puts them in again
  # instead of unpacking them again. They are symlinked, or with `copy` copied, as a bundle needs: Bun's bundler names
  # each module's real path in a comment, which would keep a symlinked tree in the bundle's runtime closure. The
  # lockfile also covers the Worker and the test tooling, which no Nix build needs.
  nodeModules =
    {
      workspaces,
      copy ? false,
    }:
    let
      manifests = map (dir: {
        inherit dir;
        manifest = lib.importJSON (dir + "/package.json");
      }) workspaces;
      names = map ({ manifest, ... }: manifest.name) manifests;
      # A workspace's directory relative to the root, by package name.
      dirs = lib.listToAttrs (
        map ({ dir, manifest }: lib.nameValuePair manifest.name (lib.path.removePrefix ../. dir)) manifests
      );
      external =
        { manifest, ... }: reach manifest.name (builtins.removeAttrs (manifest.dependencies or { }) names);
      closure = map ({ key }: key) (
        builtins.genericClosure {
          startSet = map (key: { inherit key; }) (lib.concatMap external manifests);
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
        }
      );
      # Where an entry sits from the root: under the workspace that nests it, or else the root's node_modules.
      place =
        key:
        let
          chain = segments key;
          nested = dirs ? ${lib.head chain} && lib.length chain > 1;
        in
        {
          path =
            lib.optionalString nested "${lib.removePrefix "./" dirs.${lib.head chain}}/"
            + lib.concatMapStringsSep "/" (name: "node_modules/${name}") (
              if nested then lib.tail chain else chain
            );
          # An entry whose parent is a workspace or the root, which the build puts in; deeper ones come with it.
          top = lib.length chain == (if nested then 2 else 1);
        };
      unpacked = runCommand "quest-node-modules" { } (
        lib.concatMapStrings (key: ''
          mkdir -p $out/${(place key).path}
          tar -xzf ${tarball key} --strip-components=1 -C $out/${(place key).path}
        '') closure
      );
    in
    lib.concatMapStrings (
      { dir, manifest }:
      let
        up = lib.concatStrings (lib.replicate (lib.length (lib.splitString "/" manifest.name)) "../");
      in
      ''
        mkdir -p node_modules/${dirOf manifest.name}
        ln -s ${up}${lib.removePrefix "./" dirs.${manifest.name}} node_modules/${manifest.name}
      ''
    ) manifests
    + lib.concatMapStrings (
      key:
      let
        inherit (place key) path top;
      in
      lib.optionalString top ''
        mkdir -p ${dirOf path}
        ${if copy then "cp -r" else "ln -s"} ${unpacked}/${path} ${path}
      ''
    ) closure;
}

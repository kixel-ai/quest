# bun.lock's npm packages for a Nix build: the tarball of each, and the node_modules a set of workspaces reaches, laid
# out as `bun install` would. flake.nix's overlay calls this once per nixpkgs, as `pkgs.questBunLock`, so the lock is
# parsed once however many derivations read it.
{
  lib,
  fetchurl,
  runCommand,
  # The directory holding bun.lock and the workspaces. Not `root`, a nixpkgs package `callPackage` would pass.
  lockRoot ? ../.,
}:
let
  # bun.lock is JSON with trailing commas. Matching whole strings too keeps a `,}` inside one.
  lock = builtins.fromJSON (
    lib.concatMapStrings (part: if lib.isList part then lib.findFirst (s: s != null) "" part else part)
      (
        builtins.split ''("[^"\\]*(\\.[^"\\]*)*")|,([[:space:]]*[]}])'' (
          builtins.readFile (lockRoot + "/bun.lock")
        )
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
  # As `reach`, for dependencies the build cannot do without.
  require =
    from: deps:
    map (
      name:
      let
        key = resolve from name;
      in
      if key == null then
        throw "bun.lock has no ${name}, which ${from} depends on"
      else if lib.length packages.${key} < 4 then
        throw "${from} depends on ${name}, which bun.lock takes from no registry; add a workspace to `workspaces`"
      else
        key
    ) (lib.attrNames deps);

  # Each entry is [ "name@version" tarball metadata integrity ]. An `npm:` alias is locked under the alias but names the
  # package it stands for, and the tarball's URL is empty for npm's own registry.
  tarball =
    key:
    let
      entry = packages.${key};
      spec = builtins.match "(.+)@([^@]+)" (lib.head entry);
      name = lib.head spec;
      version = lib.last spec;
      url = lib.elemAt entry 1;
    in
    fetchurl {
      url =
        if url != "" then url else "https://registry.npmjs.org/${name}/-/${baseNameOf name}-${version}.tgz";
      hash = lib.elemAt entry 3;
    };
in
{
  # The shell that links each workspace into ./node_modules and puts in every lock entry the workspaces reach
  # through their npm dependencies, a dependency nested under a workspace into that workspace's own node_modules. The
  # entries come unpacked from one derivation whose inputs are only their tarballs, so a source edit puts them in again
  # instead of unpacking them again. They are symlinked, or with `copy` copied, as a bundle needs: Bun's bundler names
  # each module's real path in a comment, which would keep a symlinked tree in the bundle's runtime closure. The
  # lockfile also covers the test tooling, which no Nix build needs.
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
        map (
          { dir, manifest }: lib.nameValuePair manifest.name (lib.path.removePrefix lockRoot dir)
        ) manifests
      );
      external =
        { manifest, ... }:
        require manifest.name (builtins.removeAttrs (manifest.dependencies or { }) names);
      closure = map ({ key }: key) (
        builtins.genericClosure {
          startSet = map (key: { inherit key; }) (lib.concatMap external manifests);
          operator =
            { key }:
            let
              meta = lib.elemAt packages.${key} 2;
            in
            map (key: { inherit key; }) (
              require key (meta.dependencies or { })
              ++ reach key (meta.optionalDependencies or { } // meta.peerDependencies or { })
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

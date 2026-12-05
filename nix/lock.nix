# bun.lock's npm packages for a Nix build: the tarball of each, and the shell that unpacks
# the ones a set of workspaces reaches into node_modules, laid out as `bun install` would.
{ lib, fetchurl }:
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

  # Links each workspace into ./node_modules and unpacks every lock entry the workspaces
  # reach through their npm dependencies, a dependency nested under a workspace into
  # that workspace's own node_modules. The lockfile also covers the Worker and the test
  # tooling, which no Nix build needs.
  unpack =
    workspaces:
    let
      names = map (dir: (lib.importJSON (dir + "/package.json")).name) workspaces;
      external =
        dir:
        let
          manifest = lib.importJSON (dir + "/package.json");
        in
        reach manifest.name (builtins.removeAttrs (manifest.dependencies or { }) names);
      closure = builtins.genericClosure {
        startSet = map (key: { inherit key; }) (lib.concatMap external workspaces);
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
    in
    lib.concatMapStrings (
      dir:
      let
        name = (lib.importJSON (dir + "/package.json")).name;
        up = lib.concatStrings (lib.replicate (lib.length (lib.splitString "/" name)) "../");
      in
      ''
        mkdir -p node_modules/${dirOf name}
        ln -s ${up}${lib.removePrefix "./" (lib.path.removePrefix ../. dir)} node_modules/${name}
      ''
    ) workspaces
    + lib.concatMapStrings (
      { key }:
      let
        dir = lib.concatMapStringsSep "/" (name: "node_modules/${name}") (segments key);
      in
      ''
        mkdir -p ${dir}
        tar -xzf ${tarball key} --strip-components=1 -C ${dir}
      ''
    ) closure;
}

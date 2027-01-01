# `nix/lock.nix` on a fixture lock, offline: each stand-in tarball holds the URL it would come from.
{ pkgs }:
let
  inherit (pkgs) lib;
  root = ../../test/fixtures/lock;
  lock = pkgs.callPackage ../lock.nix {
    lockRoot = root;
    fetchurl =
      { url, hash }:
      pkgs.runCommand "stand-in.tgz" { inherit url hash; } ''
        mkdir package
        printf '%s %s' "$url" "$hash" > package/source
        tar -czf $out package
      '';
  };
  modules = workspaces: lock.nodeModules { inherit workspaces; };
  fails = workspace: !(builtins.tryEval (modules [ workspace ])).success;
in
assert fails (root + "/missing");
assert fails (root + "/unlisted");
pkgs.runCommand "lock" { } ''
  ${modules [ (root + "/app") ]}
  expect() {
    got=$(cat node_modules/$1/source)
    [ "$got" = "$2" ] || { echo "$1 came from $got, not $2" >&2; exit 1; }
  }
  # An alias sits under its own name and comes from the package it names.
  expect alias "https://registry.npmjs.org/@real/pkg/-/pkg-1.2.3.tgz sha512-alias"
  expect plain "https://registry.npmjs.org/plain/-/plain-2.0.0.tgz sha512-plain"
  # Another registry's tarball URL, whose `,}` and `,]` are no trailing commas.
  expect mirrored ${lib.escapeShellArg ''https://registry.example/mirrored.tgz?a=",}b,] sha512-mirrored''}
  touch $out
''

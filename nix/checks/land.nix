# quest-land takes no commit, so a commit that leaves its sources and the CLI's alone reuses it.
{
  pkgs,
  quest-land,
  landWith,
}:
let
  other = pkgs.callPackage ../package.nix {
    rev = "other";
    questLock = pkgs.questBunLock;
  };
in
assert (landWith other).drvPath == quest-land.drvPath;
quest-land

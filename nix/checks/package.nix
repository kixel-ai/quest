# The bundle and quest-land take no commit, so a commit that leaves their sources alone reuses them.
{
  pkgs,
  quest,
  quest-land,
  landWith,
}:
let
  other = pkgs.callPackage ../package.nix {
    rev = "other";
    questLock = pkgs.questBunLock;
  };
in
assert other.drvPath != quest.drvPath;
assert other.bundle.drvPath == quest.bundle.drvPath;
assert (landWith other).drvPath == quest-land.drvPath;
quest

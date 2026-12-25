# The bundle takes no commit, so a commit that leaves its sources alone reuses it.
{
  pkgs,
  quest,
}:
let
  other = pkgs.callPackage ../package.nix {
    rev = "other";
    questLock = pkgs.questBunLock;
  };
in
assert other.drvPath != quest.drvPath;
assert other.bundle.drvPath == quest.bundle.drvPath;
quest

# arbitre, the GitHub Actions linter, from its release archives, whose hashes match the release's checksums file.
# Switch to `pkgs.arbitre` once nixpkgs packages it.
{
  lib,
  stdenvNoCC,
  fetchurl,
}:
let
  version = "3.2.0";
  sources = {
    x86_64-linux = {
      target = "linux_amd64";
      hash = "sha256-Z3P2qobsgNGmE/K14n6TulQQBYHjZJm9/6TfkyXQVfM=";
    };
    aarch64-linux = {
      target = "linux_arm64";
      hash = "sha256-PiZ0pYi87EcEewpyKxROBxKwT5P2Ka1u5LAjQ1bDeJQ=";
    };
    aarch64-darwin = {
      target = "darwin_arm64";
      hash = "sha256-A1CnOrTuMnaGmdzfPQ2JwJgGF2IwTMaT1a5weniildg=";
    };
  };
  inherit (stdenvNoCC.hostPlatform) system;
  source = sources.${system} or (throw "arbitre: no pinned release for ${system}");
in
stdenvNoCC.mkDerivation {
  pname = "arbitre";
  inherit version;
  src = fetchurl {
    url = "https://github.com/jdx/arbitre/releases/download/v${version}/arbitre_${version}_${source.target}.tar.gz";
    inherit (source) hash;
  };
  sourceRoot = ".";
  dontConfigure = true;
  dontBuild = true;
  # The binaries are static, and stripping would break the macOS signature.
  dontFixup = true;
  installPhase = ''
    runHook preInstall
    install -Dm755 arbitre "$out/bin/arbitre"
    runHook postInstall
  '';
  meta = {
    description = "Linter for GitHub Actions workflows";
    homepage = "https://github.com/jdx/arbitre";
    license = lib.licenses.mit;
    mainProgram = "arbitre";
    platforms = builtins.attrNames sources;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}

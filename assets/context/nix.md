# Nix

- Outside the dev shell, run repository recipes as `nix develop --command just <recipe>` so toolchains and environment variables match CI.
- Get a missing tool from Nix at the narrowest layer: the repository's dev shell for what its builds need (add it to the flake rather than documenting a manual install), or `nix shell nixpkgs#<tool>` for a one-off. Ask before installing globally with apt, Homebrew, `npm -g`, or `nix profile`.

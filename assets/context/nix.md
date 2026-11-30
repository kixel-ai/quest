# Nix

- On a host with Nix installed, in a repository with a `flake.nix`, run its recipes outside the dev shell as `nix develop --command just <recipe>` so toolchains and environment variables match CI, and add a tool its builds need to the flake's dev shell rather than documenting a manual install.
- Where Nix is installed, get a one-off tool with `nix shell nixpkgs#<tool>`. Ask before installing globally with apt, Homebrew, `npm -g`, or `nix profile`.

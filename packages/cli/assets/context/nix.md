# Nix

- On a host with Nix, in a repository with a flake, run its recipes outside the dev shell through `nix develop --command` so the environment matches CI, and add tools its builds need to the flake.
- Get a one-off tool with `nix shell` where Nix is installed, and ask before installing anything globally.

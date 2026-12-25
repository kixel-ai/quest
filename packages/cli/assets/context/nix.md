# Nix

- On a host with Nix, in a repository with a flake, run its recipes outside the dev shell through `nix develop --command` so the environment matches CI, and add tools its builds need to the flake.
- Get a one-off tool with `nix shell` where Nix is installed, and ask before installing anything globally.
- Keep dev, PR, and queue gates out of cold Nix Rust builds when cached dev-shell binaries suffice (reserve `buildRustPackage`/`crate2nix` for releases, nightlies, and deploys), and prefer `unshare`/netns process tests over KVM `runNixOSTest` VMs unless testing kernel, block-device, or systemd-boot behavior.

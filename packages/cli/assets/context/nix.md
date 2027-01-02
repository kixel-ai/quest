# Nix

- With Nix and a flake, build/test via `nix develop --command`. Use `nix shell` for one-offs. Ask before unguarded global installs like `nix-env`.
- Keep dev, PR, and queue gates off cold Nix Rust builds when dev-shell binaries suffice, and test with `unshare`/netns over `runNixOSTest` VMs unless testing the kernel, block devices, or boot.

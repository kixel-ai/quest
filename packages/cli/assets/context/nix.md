# Nix

- In flake repos on Nix hosts, run build/test recipes via `nix develop --command`; fetch one-offs with `nix shell` and ask before global installs.
- Keep dev, PR, and queue gates off cold Nix Rust builds when dev-shell binaries suffice, and test with `unshare`/netns over `runNixOSTest` VMs unless testing the kernel, block devices, or boot.

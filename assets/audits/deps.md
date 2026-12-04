# Dependency audit

Goal: direct dependencies across all ecosystems (manifests, flake inputs, toolchains, CI actions, container images, vendored code, forks, pins) are current, healthy, and worth their weight.

Look for:
- **New releases** since the last baseline (or past year on first run): major/minor >= 1.0, minor/patch < 1.0 (skip commit-hash pins like nixpkgs). Check release notes for useful features, used deprecations, and removable workarounds (search code comments/issue links).
- **Upstream health**: archived or unmaintained upstreams (release/commit recency); research alternatives only for flagged ones.
- **Fork/vendored drift**: diff commits both ways against upstream. Port worthwhile fixes, drop obsolete patches (dropping landed ones only after porting), replace forks with upstream when no local patches remain (archiving the fork repo is the maintainer's call), and link upstream issues/PRs for remaining local patches.
- **Held-back majors**: blocked upgrades, what blocks them, and their cost.
- **Dead weight**: unused deps or ones replaceable by stdlib/existing deps.

Non-trivial upgrades, feature adoptions, workaround removals, fork ports, and replacements are follow-up issues. Record the cutoff date as the next stub's baseline.

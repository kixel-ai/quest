# [S] Drop Intel macOS from CI, release checks, and releases

## Goal

No workflow runs on an Intel macOS runner, and no release ships an `x86_64-apple-darwin` binary. The installer and the install docs say plainly that Intel Macs are unsupported, and the first release without the binary says so in its notes.

User-visible: Intel Mac users get no new `quest` release from the first release this lands in. Earlier releases keep their `x86_64-apple-darwin` tarballs. The pinned nixpkgs already does not evaluate on `x86_64-darwin`, so the flake never served Intel Macs, and mise and the shell installer were their only routes.

## Plan

Decided 2026-12-01 (maintainer, the cross-repo release model): ✅ drop x86_64 macOS (`macos-15-intel`, `macos-13`, `x86_64-apple-darwin`) from CI, release checks, and release artifacts, and note the platform drop so the release notes mention it (rejected: keeping Intel macOS legs, which run on GitHub-hosted Intel runners only and add a target the flake cannot build).

Where it lives today (`macos-13` appears nowhere):

- `.github/workflows/gate-macos.yml`: the `macos-15-intel` matrix leg, and its "Nix doesn't run on Intel macOS" comment.
- `.github/workflows/release.yml`: the `x86_64-apple-darwin` entry in the build's Bun target map (`bun-darwin-x64-baseline`), the `check` matrix's `macos-15-intel` leg, and the Intel comments by the build and check steps.
- `.github/workflows/install-check.yml`: the `x86_64-apple-darwin` target and its `macos-15-intel` runner.
- `.github/workflows/platform.yml`: the `macos-runner` input's description, which names Intel macOS.
- `scripts/installer.sh`, `scripts/install-check.sh`, `scripts/arch-check.sh`, and their tests (`installer.test.sh`, `install-check.test.sh`): `Darwin/x86_64` stops mapping to a target. Keep the installer's Rosetta remap (`scripts/installer.sh`, which installs the arm64 build when `hw.optional.arm64` is 1) ahead of the refusal, so only a real Intel Mac fails. It fails at once with a message saying Intel Macs are unsupported since this release and naming the last release that shipped one, rather than failing on a missing download. Since `release.yml` cuts daily, set that version and the README's `vN` when the PR lands (or derive "unsupported as of" from the installer's own `@TAG@`), not when it is written.
- `SETUP.md` (the mise route for Intel Macs, and "binaries for macOS, Linux, and native Windows on arm64 and x64"), `CONTRIBUTING.md`'s release section (compiling for macOS, Linux, and Windows "(arm64 and x64)", and install checks "on every platform"), `nix/mk-flake.nix`'s comment, and `README.md`'s release notes line, which gains "Releases from vN on ship no Intel macOS (`x86_64-apple-darwin`) binary."

Guidance:

- Title the PR with `!` (such as `feat!: drop Intel macOS builds and CI`). `release.yml` drafts each release with `--generate-notes`, so the title is how the drop reaches the notes.
- With Intel gone, the macOS gate and the release's macOS check could take the dev shell from Nix instead of `setup-bun` and Homebrew. Switch only if a dispatched run measures it no slower, and say which in the PR.
- Verify with `just check`, `bash scripts/installer.test.sh`, and `bash scripts/install-check.test.sh`, and with a dispatched `gate-macos.yml` run on the branch.

## Related

- [Release checks in about 20 minutes on our runners](/quest/m0/ci/release-checks-speed.md) - the release checks lose their Intel legs here

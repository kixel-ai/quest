# [S] Add quest upgrade for standalone and archive installs

## Goal

Add a `quest upgrade` CLI command so third-party contributors and non-Nix users on standalone shell-installer or Windows ZIP installs can update their host-installed `quest` binary to the latest verified GitHub Release (`SHA256SUMS` check and atomic replacement) in one command, while detecting Nix-store and `mise`-managed installs and printing their package manager's upgrade command instead of mutating managed paths.

Non-goals: managing Nix profiles or `mise` shims automatically (print the exact command and exit non-zero or no-op clearly); building from source; or changing the GitHub Release archive / `SHA256SUMS` format in `.github/workflows/release.yml`.

## Plan

Decided 2026-12-13 (maintainer, `/quest-plan`):
- ✅ Ship `quest upgrade` alongside moving `SETUP.md` to host-installed `quest` so standalone/Windows users have a single verified self-update path rather than manually re-running installers (rejected: docs-only manual re-install without `quest upgrade`).

Implementation guidance:
- **Install-method detection (`packages/cli/src/upgrade.ts`, wired in `packages/cli/src/main.ts`):**
  - Inspect the resolved executable path (`realpathSync(process.execPath)` / `Bun.argv[1]`):
    - Under `/nix/store/`: print the `nix profile upgrade` hint (e.g. `nix profile upgrade quest` or `dotfiles-update`) and refuse to overwrite the read-only store path.
    - Under a `mise` install directory (`mise/installs/...`): print `mise upgrade github:kixel-ai/quest` and refuse to overwrite the shim/install dir.
    - Running from a source checkout (`bun run quest` / `dist/quest.js` in repo): explain it is a checkout build and refuse to overwrite it.
  - Otherwise (by elimination, any non-Nix, non-mise, non-checkout standalone compiled binary such as `~/.local/bin/quest`, Windows `%LOCALAPPDATA%\Programs\Quest\bin\quest.exe` per `docs/windows.md`, or a custom `QUEST_INSTALL_DIR`):
    - Resolve the latest release tag by inspecting the redirect on `https://github.com/kixel-ai/quest/releases/latest` (`.../releases/tag/<tag>`) rather than calling GitHub's REST API—requiring zero GitHub API quota or auth tokens—while supporting `--version <tag>` and `--check` (report whether an update is available without writing).
    - Compare against the running binary's embedded version (`QUEST_VERSION` define from `.github/workflows/release.yml:128,134`); exit 0 with `"already up to date"` when equal.
    - Download the target-triple platform archive (`quest-<rust-triple>.tar.gz` / `.zip`, e.g. `quest-x86_64-unknown-linux-gnu.tar.gz`, matching `.github/workflows/release.yml:122-135`) and `SHA256SUMS` from `https://github.com/kixel-ai/quest/releases/download/<tag>/...`, verify the SHA-256 digest before extracting, extract to a staging file in the target binary's directory, and atomically replace it (`renameSync` on POSIX; rename-aside + replace on Windows where a running `.exe` cannot be unlinked in place).
- **Docs and tests:**
  - Document `quest upgrade` in `README.md`, `SETUP.md`, and `docs/windows.md` (keeping `README.md` examples consistent with `quest upgrade --help`).
  - Unit tests in `test/upgrade.test.ts` covering Nix/mise/checkout detection, `--check`, already-up-to-date, SHA-256 verification pass/mismatch refusal (leaving existing binary untouched), and atomic replacement against a local stub HTTP server.
- Verification: `just check` and `just test` pass.

## Related

- [Stop bundling quest CLI in mkFlake devShells and switch SETUP.md to host installs](/quest/m1/drop-devshell-quest.md) - sibling quest moving repos to host-installed `quest`
- [kixel-ai/dotfiles#1101](https://github.com/kixel-ai/dotfiles/issues/1101) - host `main`-tracking timer on maintainer fleet

# [XS] Add SLSA build-provenance attestations to CLI releases

## Goal

Add an isolated `attest` job (`id-token: write`, `attestations: write`) to `.github/workflows/release.yml` that signs SLSA build-provenance attestations for every published `quest` archive and `quest-installer.sh` before `publish`, and verify those attestations post-publish in `.github/workflows/install-check.yml`.

Non-goals: macOS Developer ID codesigning or notarization, adding a JS dependency license guard, or requiring `gh` in `quest-installer.sh` at user install time.

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ scope strictly to SLSA `actions/attest` build-provenance attestations in an isolated `attest` job before `publish` (matching `moq-dev/moq/.github/workflows/release-binary.yml:241-265`) plus post-publish verification in `.github/workflows/install-check.yml`. Explicitly dropped from [#2736](https://github.com/kixel-ai/quest/issues/2736):
- **macOS Developer ID signing/notarization (Item 2):** dropped due to 5 Apple secrets plus Bun `--compile` hardened-runtime JIT friction.
- **JS dependency license guard (Item 3):** dropped because the claim was verified false on `origin/main` — zero `sharp` or `lightningcss` entries exist in `bun.lock`, and the compiled CLI ships 6 MIT dependencies.

Implementation:

- **Isolated `attest` job (`.github/workflows/release.yml:36-38,113-160,281-319`)**:
  - Keep top-level `permissions: contents: read` (`:36-38`) and keep `build`, `check`, `gate-macos`, `windows`, and `publish` free of `id-token: write` and `attestations: write` (`publish` keeps `contents: write` alone).
  - Add an `attest` job modeled on `moq-dev/moq/.github/workflows/release-binary.yml:241-265`:
    - `needs: [build, check, gate-macos, windows]`
    - `if: needs.build.outputs.release == 'true'` (so branch dry runs and no-op scheduled runs mint no attestations)
    - `runs-on: ubuntu-latest`, `timeout-minutes: 10`
    - `permissions:` `contents: read`, `id-token: write`, `attestations: write`
    - Download all staged release artifacts via `actions/download-artifact` pinned to the existing full commit SHA (`pattern: release-*`, `merge-multiple: true`, `path: release`).
    - Sign build-provenance attestations via SHA-pinned `actions/attest` (matching `moq-dev/moq`'s v4 SHA `1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2` or the latest verified v4 SHA) over every published archive and installer script:
      - `release/quest-*.tar.gz`
      - `release/quest-*.zip`
      - `release/quest-installer.sh`
  - Wire `publish` (`:281-319`) to depend on `attest` (`needs: [build, attest]`, still `if: needs.build.outputs.release == 'true'`) so a release only publishes once provenance attestations succeed.
- **Post-publish verification (`.github/workflows/install-check.yml`)**:
  - Add a verification job (e.g., `attestation` on `ubuntu-latest`, `timeout-minutes: 10`, `permissions: contents: read`, `GH_TOKEN: ${{ github.token }}`) that downloads the five published `quest-*` archives and `quest-installer.sh` for `${{ inputs.tag }}` from `${{ github.repository }}` and verifies every file with `gh attestation verify <file> --repo "$GITHUB_REPOSITORY" --signer-workflow "${{ github.repository }}/.github/workflows/release.yml"`.
  - Keep existing `install` and `windows` install-check jobs unchanged.
- **Validation**:
  - Run `just check` (including `tests.actionlint`: `actionlint` and `zizmor --offline .github`) and `just test`, confirming zero `actionlint` or `zizmor` findings (SHA-pinned actions, minimal per-job permissions, no template injection).
  - Live attestation signing and `gh attestation verify` are exercised automatically on the next `release.yml` run on `main` (`scripts/release/release-plan.ts:19` already treats `.github/workflows/release.yml` and `.github/workflows/install-check.yml` as shipping paths).

## Closes

- [#2736](https://github.com/kixel-ai/quest/issues/2736)

# [M] Ship reusable nix-cache-publish.yml and allow its job_workflow_ref in packages/cache

## Goal

Eliminate 46–85 line copy-pasted `nix-cache.yml` workflows (and their divergent `flake.lock` `jq` parsing and drifted Nix installers) across public repositories by shipping a reusable `.github/workflows/nix-cache-publish.yml` workflow in `kixel-ai/quest` and allowing `packages/cache` to accept its `job_workflow_ref` alongside the caller's own `nix-cache.yml`.

Non-goals: weakening the caller trust boundary (`workflow_ref` still must match `<caller_repo>/.github/workflows/nix-cache.yml@<claims.ref>` on a protected ref in an allowed owner), forcing custom private-runner workflows off direct `nix-cache.yml` pushes, or aliasing `nix.moq.dev` ahead of [nix-cache.md](/quest/m2/nix-cache.md).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after cross-repo audit and brainstorm): ✅ ship reusable `.github/workflows/nix-cache-publish.yml` and accept its `job_workflow_ref` in `packages/cache` while keeping direct `<caller>/.github/workflows/nix-cache.yml` pushes valid (rejected: keeping `packages/cache` closed to reusable workflows and rolling out only `setup-nix`).

Implementation:

- **Cache Worker OIDC policy (`packages/cache/src/nix.ts`, `packages/cache/README.md`)**:
  - Keep `claims.workflowRef` strictly matching `<caller_repo>/.github/workflows/nix-cache.yml@<claims.ref>` (case-insensitive owner/repo, exact ref).
  - Accept `claims.jobWorkflowRef` when it matches **either**:
    1. the caller's own `<caller_repo>/.github/workflows/nix-cache.yml@<claims.ref>` (existing behavior for direct/private workflows), **or**
    2. `kixel-ai/quest/.github/workflows/nix-cache-publish.yml@<ref>` where `<ref>` is a 40-char lowercase hex SHA, `refs/tags/v[^/]+`, or `refs/heads/main` (case-insensitive `kixel-ai/quest` prefix; refuse any other repository or arbitrary branch ref).
  - Preserve all existing checks (`claims.protected`, `EVENTS`, `GITHUB_OWNER_IDS`, `tagGuarded()`, `Content-Length` limit, bucket routing).
  - Update `packages/cache/README.md` to document the reusable publisher rule.
- **Reusable workflow (`.github/workflows/nix-cache-publish.yml`, `.github/actionlint.yaml`)**:
  - Expose a `workflow_call` workflow with `permissions: { contents: read, id-token: write }` and inputs:
    - `runners` (default `'["ubuntu-24.04", "ubuntu-24.04-arm"]'`): JSON array of runners for the publish matrix.
    - `submodules` (default `'false'`): forwarded to `actions/checkout`.
    - `verify` (default `'false'`): optional fresh-store substitution check (`nix copy --from https://nix.kixel.quest --to "$RUNNER_TEMP/fresh"`) after publishing.
  - Rely on `quest.toml`'s `[repo] cache` to name the flake outputs to publish (do not add an `outputs` workflow input, because `quest cache push` CLI arguments accept only `/nix/store/<hash>-<name>` store paths).
  - Check out the caller repo (`persist-credentials: false`), install Nix via `$/.github/actions/setup-nix` on hosted runners, add `.github/workflows/nix-cache-publish.yml: *shared` to `.github/actionlint.yaml`, and run `quest cache push` using Quest from `${{ job.workflow_repository }}/${{ job.workflow_sha }}` (matching `.github/workflows/platform.yml` and `.github/workflows/ci-alert.yml`, avoiding `jq` `flake.lock` parsing and avoiding entering the caller's dev shell just to invoke `quest`).
- **Docs (`docs/github-actions.md`)**:
  - Document the minimal ~18-line caller `.github/workflows/nix-cache.yml` (triggers, `paths:`, weekly refresh cron, `concurrency`, `id-token: write`, and `uses: kixel-ai/quest/.github/workflows/nix-cache-publish.yml@<sha>`).
- **Tests & rollout order**:
  - Add unit tests in `packages/cache/test/cache.test.ts` verifying: reusable `job_workflow_ref` accepted for pinned SHA, `v*` tag, and `refs/heads/main`; rejected for wrong `workflow_ref` (even with valid `job_workflow_ref`), arbitrary branch ref on `kixel-ai/quest`, wrong repo in `job_workflow_ref`, or unprotected caller ref.
  - Note rollout order: deploy `packages/cache` before downstream repos switch their `nix-cache.yml` to call `nix-cache-publish.yml`.
  - Verification: `bun run --cwd packages/cache check`, `bun run --cwd packages/cache test`, `just check`, `just test` (including `actionlint` and `zizmor`).

## Related

- [Alias nix.moq.dev onto nix.kixel.quest after moq-dev/moq migrates](/quest/m2/nix-cache.md) - downstream `moq` cutover can call `nix-cache-publish.yml`
- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md)

# [M] Ship reusable queue-run composite action and candidate pick check

## Goal

Eliminate duplicated `queue-build.yml` step boilerplate across merge-queue repositories by shipping a pinned `.github/actions/queue-run` composite action (and moving candidate pick discovery out of `quest`'s inline workflow YAML into a reusable script) that keeps `job_workflow_ref` inside each caller's own organization so self-hosted public runner-group allowlists stay valid, while deduplicating the candidate ref check, checkout, optional `mbx setup --yes`, per-pick `quest check --base`, and build command execution.

Non-goals: replacing per-repository `queue-build.yml` files with a cross-org reusable workflow (GitHub organization runner groups match `job_workflow_ref` within the same org only), modifying runner-group allowlists, or editing downstream repositories in this PR (downstream adoption is tracked in per-repo issues).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after cross-repo audit and brainstorm): ✅ ship a composite action `.github/actions/queue-run` called from each repo's thin in-org `queue-build.yml@main` rather than a cross-org reusable workflow or CLI-only helper (rejected: cross-org reusable `queue-build.yml`, which cannot be allowlisted by runner groups in other orgs; CLI-only `quest ci queue-run`, which still duplicates checkout, ref checks, and posting YAML across 14+ repos; dropping `queue-build.yml` consolidation).

Implementation:

- **Composite action (`.github/actions/queue-run/action.yml`)**:
  - Accept inputs:
    - `base` (default `main`): validated strictly against `main`, `nightly`, or `stable` before constructing `refs/heads/quest-queue/${base}/candidate`.
    - `command` (default `nix develop --command just ci`): command executed inside the checked-out candidate.
    - `mbx` (default `'true'`): whether to run `mbx setup --yes` (pure TS repos set `'false'`).
    - `submodules` (default `'false'`) and `fetch-depth` (default `'1'`, overridden to `'0'` when `check-picks` is `'true'`): forwarded to `actions/checkout` (pinned by SHA, `persist-credentials: false`).
    - `check-picks` (default `'false'`): run candidate pick discovery and per-pick `quest check --no-stubs --base <parent> --branch <head_ref>` using the host's installed `quest` (or an explicit `quest-bin` path, so `quest` itself can keep building `.#quest` from the base commit without a PR weakening its own checks).
  - Do **not** run `quest ci post` inside `queue-run` (keeping candidate code, host tokens, and OIDC out of the build job per `docs/github-actions.md`; callers keep `post` as a separate ephemeral job).
  - Enforce defense-in-depth ref and event checks before `actions/checkout`: refuse unless `GITHUB_EVENT_NAME=push` and `GITHUB_REF="refs/heads/quest-queue/${base}/candidate"` (case-sensitive exact match, matching existing caller guards).
- **Reusable candidate pick discovery (`.github/actions/queue-run/picks.sh`)**:
  - Extract the pick-discovery walk currently inlined in `.github/workflows/queue-build.yml` (verifying merge base with `base`, single-parent squash picks `(#N)`, or a lone two-parent sync merge commit whose head matches the expected sync branch for `base` — `quest-sync/stable-to-main` when `base=main`, `quest-sync/main-to-stable` when `base=stable`, and refusing two-parent merges when `base=nightly` — plus the 32-commit cap) into `.github/actions/queue-run/picks.sh` parameterized by `BASE_BRANCH` (default `main`), preserving all invariants and keeping `scripts/queue-build.test.ts` testing it directly.
  - Scope boundary with [release-check-target.md](/quest/m0/ci/release-check-target.md): this quest owns the reusable action and base-parameterized pick discovery; wiring `stable` candidate triggers, promotion/back-sync runs, and `release-gate` queue adoption stays owned by `release-check-target.md`.
- **Dogfood in `.github/workflows/queue-build.yml` and document in `docs/github-actions.md`**:
  - Migrate `quest`'s own `.github/workflows/queue-build.yml` to invoke `$/.github/actions/queue-run` (resolving from the workflow's own commit before any checkout, never `./.github/actions/queue-run` which would require checking out candidate code first and let a PR weaken its own guard), adding `.github/workflows/queue-build.yml` to `.github/actionlint.yaml`'s `$/...` ignore list, and keeping `quest`'s base-built `.#quest` step for `quest-bin`.
  - Document the minimal ~18-line per-repo `queue-build.yml` caller (including the required job-level `if:` with `!github.event.deleted` and `github.ref_protected`) plus the existing separate ephemeral `post` job in `docs/github-actions.md`.
- **Verification**:
  - Update and expand `scripts/queue-build.test.ts` to cover `.github/actions/queue-run/picks.sh` (including `base=stable` accepting `quest-sync/main-to-stable` and refusing `quest-sync/stable-to-main`, `base=nightly` refusing two-parent merges, and invalid `base` rejection), actionlint/zizmor checks, `just check`, and `just test`.
  - File downstream adoption follow-up issues once landed (or update existing ones) for repos currently hand-maintaining `queue-build.yml`.

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md)
- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - owns `stable` candidate triggers and end-to-end promotion/back-sync verification
- [Ship reusable nix-cache-publish.yml and allow its job_workflow_ref in packages/cache](/quest/m0/ci/reusable-nix-cache-publish.md)

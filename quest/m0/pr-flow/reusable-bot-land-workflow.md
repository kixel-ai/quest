# [S] Ship quest pr classify-bot and reusable dependabot-land workflow

## Goal

Eliminate manual bot PR buildup across low-traffic repositories by shipping a built-in fail-closed `quest pr classify-bot` CLI command and a reusable `.github/workflows/dependabot-land.yml` workflow in `kixel-ai/quest` that safely auto-lands same-repo `dependabot[bot]` and `moq-bot[bot]` `quest`-bump PRs through pinned-head `quest merge --land` only on bases guarded by a merge queue or required checks, replacing per-repo scripts like `moq-dev/moq`'s `sh/gh/dependabot.py`.

Non-goals: auto-landing `release-plz` / `chore: release` PRs (releases remain `Ask first`), auto-landing PRs on bases with no merge queue and no required checks, auto-landing PRs that edit `.github/workflows/` or `.github/actions/` (handed off cleanly to a maintainer), or modifying downstream repositories directly (tracked in the `kixel-ai/dotfiles` rollout issue).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after an org-wide PR audit found 27 active bot PRs sitting open across 9 repos lacking `moq-dev/moq`'s `dependabot.yml`): ✅ ship `quest pr classify-bot` and reusable `.github/workflows/dependabot-land.yml` supporting both same-repo `dependabot[bot]` updates and `moq-bot[bot]` `quest`-bump PRs while refusing `release-plz`/`chore: release` and protected paths (rejected: `dependabot[bot]` only).

Implementation:

- **Fail-closed bot PR classifier (`packages/cli/src/pr/bot.ts`, `packages/cli/src/commands/pr.ts`)**:
  - Add `quest pr classify-bot <pr> --head <40-char sha> [--deny <pattern>...] [--github-output]` porting and generalizing the double-metadata-check safety model from `moq-dev/moq`'s `sh/gh/dependabot.py`:
    - Validate repository format, PR number, and exact 40-char lowercase head SHA.
    - Read PR metadata **before and after** paginating `/repos/{owner}/{repo}/pulls/{number}/files?per_page=100`, failing closed (exit 1) if the PR is not open, `head.repo.full_name !== repo` (fork head), `head.sha` or `changed_files` shifted mid-pagination, `changed_files >= 3000`, or `files.length !== changed_files`.
    - Check the PR's base branch protection/rulesets (`requirements()` from `@kixel-ai/quest-github/client`): if the base has **neither** a merge queue (`merge_queue` ruleset or `quest land` required check) **nor** at least one required status check, emit `writer_handoff` (`request_landing=false`, exit 0) with a `::notice::` so `quest merge --land` can never merge a bump immediately while non-required CI is still running (`packages/cli/src/pr/hold.ts:402`).
    - Collect both `filename` and `previous_filename` (both sides of renames) and normalize paths.
    - Authorize only:
      - `dependabot[bot]`: emit `writer_handoff` (`request_landing=false`, **exit 0**) with a clear `::notice::` on any `PROTECTED` path (`protectedHits` from `packages/core/src/paths.ts:20`) or caller `--deny` pattern (`matches` from `packages/core/src/paths.ts:68`) — keeping exit 0 so a denied coupled lockfile never leaves a failed check blocking a maintainer's later `quest merge --land` (`packages/cli/src/pr/hold.ts:430-448`) — otherwise `request_landing=true`.
      - `moq-bot[bot]`: refuse any release branch/title (`release-plz*` or `chore: release*`, emitting `writer_handoff` with exit 0), hand off any `PROTECTED` or `--deny` path (exit 0), and return `request_landing=true` only when the PR is a `quest` pin bump whose changed files are strictly restricted to `flake.lock` / quest pin files (else `writer_handoff`, exit 0).
      - Any other author: fail closed (exit 1).
    - Print JSON or write `request_landing=true|false` to `$GITHUB_OUTPUT` when `--github-output` is set.
- **Reusable workflow (`.github/workflows/dependabot-land.yml`)**:
  - Expose a `workflow_call` workflow (matching `.github/workflows/platform.yml:90-115,140`, `queue.yml`, `promote.yml`, and `ci-alert.yml`) accepting `pr-number`, `pr-head`, `pr-url`, optional `deny-paths`, `quest-ref`, and `environment` (default `'bot'`), with optional `workflow_call.secrets` (`APP_CLIENT_ID` and `APP_PRIVATE_KEY`, `required: false`, overridden by the caller repository's `environment` secrets just like `platform.yml:109-114`).
  - Keep classification and landing in jobs *inside* `dependabot-land.yml` (never asking callers to place `environment:` on a `uses:` job, which GitHub Actions rejects): run `quest pr classify-bot --github-output` in a read-only job checking out only the caller's default branch with `persist-credentials: false`, and run token minting (`environment: ${{ inputs.environment }}`, GitHub App token scoped to `contents: write`, `pull-requests: write`, `merge-queues: write` — explicitly omitting `workflows`) and `quest merge "$PR_URL" --land "$PR_HEAD" --auto` in a dependent job gated on `request_landing == 'true'`.
- **Docs (`docs/pull-requests.md` or `docs/ci.md`)**:
  - Document the minimal caller `pull_request_target` wrapper (including the `head.repo.full_name == github.repository` guard and `with: environment: bot`, keeping `APP_CLIENT_ID`/`APP_PRIVATE_KEY` strictly inside the caller repo's protected `bot` environment rather than repo-wide secrets) and `--deny` usage for coupled lockfiles.
- **Tests**:
  - Add exhaustive unit tests in `packages/cli/test/bot.test.ts` covering `dependabot[bot]` allow/protected-handoff/deny-handoff (all handoffs exit 0), `moq-bot[bot]` `quest`-bump allow vs `chore: release` handoff vs non-pin-file handoff, base-without-checks-or-queue handoff (exit 0), fork head rejection (exit 1), mid-pagination SHA/count shift fail-closed (exit 1), 3000-file cap fail-closed (exit 1), rename onto `.github/workflows/` handoff, and `--github-output` formatting.

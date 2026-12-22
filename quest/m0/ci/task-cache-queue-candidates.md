# [S] Trust protected queue candidate pushes in the task cache

## Goal

Protected `quest-queue/<main|nightly|stable>/candidate` pushes can read private passes and record new ones, enforced identically in the CLI and cache Worker.

Non-goals: trusting other queue branches (such as `moq.pro`'s `release` queue), relaxing `ref_protected` or event checks, or changing Nix/mbx OIDC trust rules.

## Plan

Maintainer: ✅ allow protected quest-queue/<main|nightly|stable>/candidate pushes to read private passes and record new ones, enforced identically in the CLI and cache Worker (rejected: read-only without uploads; keeping token/host-run cache requirement). This amends [the CI epic's](/quest/m0/ci/README.md) earlier read-only queue-candidate rule: only maintainer-reviewed, `security-pass clear` picks enter ruleset-protected `quest-queue/<main|nightly|stable>/candidate` refs, while unreviewed PRs never reach them.

- Extend the shared `taskCacheTrusted` predicate in `packages/protocol/src/task-cache.ts` so protected `push` runs (`protected === true`, `event === "push"`) on `refs/heads/quest-queue/main/candidate`, `refs/heads/quest-queue/nightly/candidate`, and `refs/heads/quest-queue/stable/candidate` are trusted alongside protected `push`/`schedule` runs on `refs/heads/{main,nightly,stable}`. Keep `schedule` limited to `refs/heads/{main,nightly,stable}` and keep other queue branches (including `release`) untrusted.
- Both the cache Worker (`packages/cache/src/tasks.ts` `admit`) and the CLI (`packages/cli/src/task-cache-remote.ts` `actionsToken` / `kixelCredential`) already delegate to `taskCacheTrusted`; verify neither side duplicates or diverges from the shared predicate.
- Update the Worker's 403 error message in `packages/cache/src/tasks.ts`, the `quest test` help text in `packages/cli/src/main.ts`, and the task-cache documentation in `README.md` (`README.md:2348` and the queue OIDC guidance at `README.md:2481-2482`) and `packages/cache/README.md` to name protected `quest-queue/<main|nightly|stable>/candidate` pushes (precedent: `#1244`, commit `d53bd1bce0c`, which added `stable`). Clarify in `README.md` that OIDC stays off persistent self-hosted runner pools (such as `queue-build.yml`), while ephemeral/hosted queue-candidate jobs that grant `id-token: write` directly in repositories opted in via `[repo] task_cache` (for example hosted queue legs in `kixel.ai` and `moq.pro`) may use OIDC on protected candidate pushes.
- Context: "Queue candidate" rulesets on `quest`, `kixel.ai`, and `moq.pro` restrict create, update, and delete with admin and App bypass, so GitHub Actions OIDC sets `ref_protected: "true"` on their candidate pushes. Wiring `[repo] task_cache` or `id-token: write` into individual repositories' queue workflows (and extending `.github/workflows/platform.yml`'s `platform-cache` ref conditions beyond `main`/`nightly`/`stable`) stays out of scope here.
- Tests:
  - `packages/protocol/test/task-cache.test.ts`: accept protected `push` on `refs/heads/quest-queue/{main,nightly,stable}/candidate`; reject unprotected candidate pushes, non-`push` events on candidate refs (`schedule`, `workflow_dispatch`, `pull_request`), and other queue refs (`refs/heads/quest-queue/release/candidate`, `refs/heads/quest-queue/main/other`).
  - `packages/cache/test/cache.test.ts`: verify protected `quest-queue/{main,nightly,stable}/candidate` OIDC tokens can upload and read private passes, while unprotected or `release` queue candidate tokens receive `403`.
  - `test/task-cache.test.ts`: verify the CLI uses protected queue candidate OIDC tokens for private reads and uploads and refuses unprotected ones.
- Rollout order: deploy the updated cache Worker (`packages/cache`) **before** releasing or pinning a CLI that trusts `quest-queue/<main|nightly|stable>/candidate`, because the CLI treats a Worker `403` on private lookup or upload as a hard error (`packages/cli/src/task-cache-remote.ts:323-326`, `:408-409`, `:432-433`), matching `packages/cache/README.md:36`'s deploy-first rule. Worker deploys are tracked outside this repository.

## Closes

- [#2303](https://github.com/kixel-ai/quest/issues/2303)

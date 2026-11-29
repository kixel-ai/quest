# [M] Share task results across hosts through Kixel Quest

## Goal

`quest run` reuses a task's or crate's pass from any trusted host, not only its own: after a miss in this user's cache on disk, it looks up the digest in Kixel Quest's task-result cache, and a trusted run uploads each pass with its JUnit XML and metrics.

- A hit from Kixel Quest counts and prints like a local one, `cached (hit)`, and is also kept in the local cache (unless local disk caching is disabled, such as on a shared runner account that also runs unreviewed PR code).
- Only a trusted run uploads: protected post-landing GitHub Actions OIDC runs (`main`, `nightly`, `release`) upload directly from `quest run`, and merge-queue candidate builds run through an outer trusted runner process (using an installed/reviewed `quest`, never the candidate checkout's code, and isolated from every unreviewed job's OS account, state, and credentials) that verifies each task's identity and `input_digest` against the immutable candidate commit, performs authenticated remote lookups from outside the sandbox, launches each uncached task in a credential-free sandbox with an immutable view of its verified inputs and separate prerequisite output handoff for `after` tasks, observes its exit status directly, collects declared JUnit/metrics reports as bounded regular files confined to the workspace under sandbox privileges before validating them in the outer runner, and uploads only valid exit-0 outcomes whose verified digest covers what the task read. An untrusted run, such as a pull request or a contributor's machine, reads hits using a `quest login` bearer token (or anonymous/OIDC read-only for public repositories) without uploading.
- A public repository's lookups and uploads never reach a private repository's results, and the reverse.
- Each run reports its hit and miss counts to Kixel Quest.

## Plan

Decided 2026-11-27 (maintainer, `/quest-run`): the m0 client half landed first with a per-host cache, and this quest adds the remote half (see the [CI epic](/quest/m0/ci/README.md)).

Amended 2026-11-28 (maintainer, `/quest-plan`, aligned with [kixel-ai/kixel.quest#287](https://github.com/kixel-ai/kixel.quest/pull/287)):

- ✅ **Pull from `m1` into `m0/ci/`** ahead of `kixel.quest`'s `m1/ci/runner.md`, pointing at `kixel.quest`'s `quest/m0/task-cache.md` endpoints so cross-host CI and local dev caching pay off in `m0` (rejected: leaving remote task caching in `m1` behind `m1/ci/runner.md`).
- ✅ **Two-phase `m0` auth and upload contract:** `quest run` directly handles protected GitHub Actions OIDC writes (`ACTIONS_ID_TOKEN_REQUEST_*`, audience `kixel.quest`, on `main`/`nightly`/`release`) and `quest login` bearer / anonymous read-only lookups. For merge-queue candidates, the outer trusted runner (running reviewed/installed `quest`, never the candidate's checkout build, with host-side runner and sandbox provisioning planned in `kixel-ai/dotfiles`'s quest tree per `AGENTS.md`) runs any candidate-controlled resolution (`nix develop`, `cargo metadata`) inside a credential-free sandbox, independently verifies each task's identity and `input_digest` against the immutable candidate commit, performs authenticated remote lookups from the outer credential-holding process (including for private repositories, so the sandbox stays completely credential-free), starts each uncached task individually in a credential-free sandbox with an immutable view of its verified inputs and separate handoff for prerequisite outputs written by `after` tasks (skipping publication whenever the runner cannot establish that the verified digest covers what the task actually read, such as when an earlier task could mutate a tracked input), observes each task's exit status directly (never trusting a candidate `quest run` to self-report task passes), collects declared JUnit and metrics reports as bounded regular files confined to the candidate workspace under sandbox privileges (never opening candidate-named report paths or escaping symlinks with outer-runner privileges) and passes their bytes to the outer runner for existing `quest run` report validation, and uploads only directly observed, report-valid exit-0 outcomes with its scoped queue-runner token (rejected: OIDC writes + `quest login` reads only in `m0` deferring queue-candidate uploads; having `quest run` itself hold the runner token and spawn its own Linux sandbox).

Implementation notes:

- Per the [telemetry epic](/quest/m0/telemetry/README.md)'s wire-contract order, land the lookup/upload request and response shapes in `quest/core` alongside `kixel.quest`'s `quest/m0/task-cache.md` before sending them here.
- Send the m0 digest unchanged: it covers the dev shell's derivation, run script, environment, report paths, OS and CPU, the tasks run first, and Git blob ids under paths from the repository root, so two checkouts of the same content on the same toolchain agree.
- **Cache opt-outs, writer isolation, and failure policy:**
  - Keep `--no-cache` and `cache = false` bypassing both the local and remote caches.
  - Add a `--no-remote-cache` opt-out so offline laptops, private-repo contributors without `quest login`, or runs during a Kixel Quest outage keep using the local disk cache without re-running everything uncached.
  - Add a remote-only read mode (e.g. `--no-local-cache`) so a shared runner account that also runs unreviewed PR code never reads or trusts same-user `~/.cache/quest/tasks` entries even after remote caching lands (matching [CI epic](/quest/m0/ci/README.md)); `--no-local-cache` is for read-only safety only — **enable remote writes (runner token) only on runners where every unreviewed job is isolated from the outer writer's OS account, state, and credentials** (since same-user unreviewed jobs could otherwise tamper with the writer's process or credentials).
  - Fail loud on remote lookup or upload errors whenever remote caching is active/authenticated (including all trusted OIDC and runner-token runs), rather than silently running everything; on a local interactive run with no Kixel Quest login or runner/OIDC credential on a private repository (where remote lookup is not configured), skip remote lookup cleanly and keep the local disk cache working.
- Revisit `.github/workflows/platform.yml`'s unconditional `--no-cache` so eligible macOS/Linux tasks can use the remote cache when trusted callers grant `id-token: write`, while keeping an explicit `--no-cache` input for manual bypasses.

Tests: against a mocked Kixel Quest, a protected OIDC run uploads a miss's pass and a second host's run takes it; the outer runner path performs authenticated lookups for private repositories from outside the sandbox, rejects a mismatched digest or unverified candidate metadata, gives each cacheable task an immutable view of its verified inputs while handing off `after` prerequisite outputs separately (and skips publication if verified input integrity cannot be established, such as a prerequisite attempting to mutate a tracked fixture), observes each task sandbox's real exit status directly (never uploading a failed task even if candidate output claims success), collects declared reports as bounded regular files confined to the workspace under sandbox privileges (rejecting escaping paths or symlinks without reading them under outer-runner privileges), applies existing report validation in the outer runner before upload (refusing to upload an exit-0 task missing its declared JUnit report or writing malformed metrics), and uploads verified exit-0 passes with its scoped runner token without exposing that token to candidate subprocesses; a `quest login` bearer token reads hits for readable repositories without uploading; `--no-remote-cache` keeps local disk caching working while skipping remote calls; `--no-local-cache` ignores pre-populated same-user local disk entries and reads only remote hits; a private repository's lookups/uploads stay isolated from public ones; and an active remote lookup or upload failure fails loud instead of quietly running everything.

## Waiting

- kixel-ai/kixel.quest: the task-result lookup and upload endpoints its `quest/m0/task-cache.md` plans (authenticating protected GitHub Actions OIDC writes, outer scoped queue-runner tokens, and `quest login` / anonymous read-only hits); check that quest file is gone and the endpoints are documented.

## Required

- [A cached task pass covers the environment the task ran with](/quest/m0/ci/task-cache-environment.md) - a digest that covers what reaches the task, before other hosts trust it

## Related

- [CI epic](/quest/m0/ci/README.md) - the m0 client half and the merge queue's trust in local passes
- [quest cache push publishes through Kixel Quest with no stored key](/quest/m0/ci/cache-push.md) - shares the GitHub Actions OIDC and runner-credential exchange pattern with Kixel Quest

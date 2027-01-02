# CI on GitHub Actions

Reporting jobs to the visibility server, and the actions and workflows Quest shares.

## Post CI results

`quest ci post` posts a GitHub Actions job to the visibility server's
`/ingest/ci`, at the origin `QUEST_INGEST_URL` names: its run attempt and
`GITHUB_WORKFLOW`, its `--job` name, its `--status` (`success`, `failure`,
`cancelled`, or `skipped`), its `--started-at` time, and its `--ended-at` time
(now unless given, for a later job posting another's end). Each
job of a run attempt posts under its own `--job`, such as its platform, as a
post replaces an earlier one of the same job. With `--report <dir>`, the directory `quest test --report` wrote,
it also posts each benchmark point of every `metrics.json` measured at
`GITHUB_SHA`, a measure sampled twice keeping its later
point in file and path order. A run too large for one post goes in several.

It authenticates with the host's ingest token in `QUEST_INGEST_TOKEN`, or in
`ingest.json` when the job sets neither ingest variable, as on a self-hosted queue runner, else with the job's OIDC token for the
audience `kixel.quest/ci`, which Kixel Quest takes only for that run attempt. It
checks everything before sending anything and exits 1 when a report cannot be
read or the server refuses a post, so a workflow that must not fail for it
runs it with `continue-on-error`. Every step of a job with `id-token: write`
can mint a token, so a job running untrusted code, such as tests and their
dependencies, posts from a separate job, as `platform.yml` does. A job running
only trusted code posts itself:

```yaml
- id: start
  run: echo "at=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_OUTPUT"
- id: run
  run: quest test --tier nightly --all --report "$RUNNER_TEMP/quest-report"
- if: ${{ always() && steps.run.outcome != 'skipped' }}
  continue-on-error: true
  env:
    QUEST_INGEST_URL: https://kixel.quest
    STATUS: ${{ job.status }}
    STARTED: ${{ steps.start.outputs.at }}
  run: |
    args=(--job nightly --status "$STATUS" --started-at "$STARTED")
    # quest test writes no reports when it stops before running anything.
    if [ -d "$RUNNER_TEMP/quest-report" ]; then args+=(--report "$RUNNER_TEMP/quest-report"); fi
    quest ci post "${args[@]}"
```

## Build a queue candidate

`.github/actions/queue-run` holds the steps of a repository's queue build, on
runners with Nix. It fails before any checkout unless the run is a push to
exactly `refs/heads/quest-queue/<base>/candidate`, then checks out the
candidate without keeping credentials, removes retired gitlink directories,
cleans initialized submodules to the requested depth, runs `mbx setup --yes`,
and runs `command`.

Keep the job in your own repository's `queue-build.yml`, since a runner group's
allowlist admits only workflows of its own organization, and call it at `main`
so a PR's edit runs only after it lands:

```yaml
name: Queue build
on:
  workflow_call:
permissions:
  contents: read
jobs:
  build:
    name: Build
    # Checked before the job takes a runner. The action checks the ref's exact case.
    if: >-
      github.repository == 'OWNER/REPO' && github.event_name == 'push' &&
      !github.event.deleted && github.ref_protected &&
      github.ref == 'refs/heads/quest-queue/main/candidate'
    runs-on: [self-hosted, public]
    timeout-minutes: 60
    steps:
      - uses: kixel-ai/quest/.github/actions/queue-run@<sha> # vX.Y.Z
```

| Input | Default | |
| --- | --- | --- |
| `base` | `main` | The branch the candidate lands on: `main`, `nightly`, or `stable`. |
| `command` | `nix develop --command just ci` | The Bash command that builds the candidate. |
| `mbx` | `true` | Whether to run `mbx setup --yes` with the host's mbx. Pass `false` without Rust. |
| `submodules`, `fetch-depth` | `false`, `1` | `submodules` is `false`, `true`, or `recursive`, as `actions/checkout`'s. After checkout, retired gitlinks are removed and surviving submodules are cleaned to that depth. |
| `check-picks` | `false` | Whether to run [`quest check --no-stubs --base`](quest-log.md#check-a-quests-pr) on each pick. |
| `quest-bin` | `quest` | The quest `check-picks` runs: an absolute path, or a name on the host's `PATH`. |

`check-picks` also needs `pull-requests: read`, always fetches full history,
sets `BASE` and `QUEST_LAND_BASE` to the commit the candidate builds on, and
exposes that commit as `outputs.base`, for `command` and later steps to diff
against. `quest test` reads `QUEST_LAND_BASE` when passed no
`--base`. Without `check-picks`, a `quest test` that diffs needs
`fetch-depth: "0"`, and its own `--base` when `base` is not the repository's
`[repo] merge` branch.

`check-picks` refuses a candidate that is not a run of squashed picks or one
sync's merge commit: `quest-sync/stable-to-main` onto `main`, or
`quest-sync/main-to-stable` onto `stable`. Never build `quest-bin` from the
candidate, which could then weaken its own check.

The job runs the candidate's code, so give it no secrets and post its result
from the separate job below.

## Report the queue's build

`quest ci post --stages <path>` adds stages another tool measured, as a JSON array,
JSON Lines, or TSV with a header. It can also take `--report`.

```json
[{"name":"compile","status":"success","wallMs":210,"cpuMs":316.5,"peakMemoryBytes":45000000}]
```

Each row needs `name`, `status` and whole `wallMs`, and may carry `cpuMs`,
`peakMemoryBytes` and `nixBuiltPaths`. Rows may also carry `ioReadBytes`, `ioWriteBytes`,
`psiCpuMs`, `psiMemoryMs`, `psiIoMs`, `nixSubstitutedPaths` and `nixDownloadedBytes`,
which count only toward the job. The job sums measured counters and keeps the
maximum peak across stages.

For a public repository, use an ephemeral GitHub-hosted `post` job. In private
repositories replace `ubuntu-latest` with an isolated, single-use self-hosted
runner. Install a trusted pinned Quest in it. Keep candidate code and
host tokens out of `post` and OIDC off the build and any persistent pool.
An ephemeral candidate job in a repository that sets `[repo] task_cache` may
instead grant `id-token: write` to use the task cache on protected pushes to
`quest-queue/<main|nightly|stable>/candidate`. First add a ruleset that lets
only the queue and admins create or update all three refs, whichever you queue,
since the cache trusts each of them.
This example uses a job named `build`. For reusable workflows use the qualified
job name as in [Queue](../.github/workflows/queue.yml). The required check must
depend only on the build.

```yaml
jobs:
  build:
    runs-on: self-hosted
    permissions:
      contents: read
    steps:
      - uses: kixel-ai/quest/.github/actions/queue-run@<sha> # vX.Y.Z
  post:
    needs: build
    if: always()
    continue-on-error: true
    runs-on: ubuntu-latest
    permissions:
      actions: read
      id-token: write
    steps:
      # Install only the trusted CLI here.
      - continue-on-error: true
        env:
          QUEST_INGEST_URL: https://kixel.quest
          GH_TOKEN: ${{ github.token }}
        run: |
          job=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/attempts/$GITHUB_RUN_ATTEMPT/jobs?per_page=100" \
            --jq '.jobs[] | select(.name == "build")')
          # A post-only rerun has no build in this attempt.
          [[ -n "$job" ]] || exit 0
          quest ci post --job build --status "$(jq -er .conclusion <<<"$job")" \
            --started-at "$(jq -er .started_at <<<"$job")" --ended-at "$(jq -er .completed_at <<<"$job")"
```

## Shared GitHub Actions

Pin shared actions and reusable workflows to a release tag's commit.

- `.github/actions/setup-nix` installs Nix trusting the flake's `nixConfig`,
  so `nix.kixel.quest` serves the dev shell. On Windows, where Nix does not
  run, it does nothing.
- `.github/actions/setup-mbx` puts [mbx](https://github.com/jdx/mr-boxington)'s
  Cargo shim on `PATH` against a remote cache, whose key every later step sees
  as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, plus `AWS_SESSION_TOKEN`
  for temporary R2 credentials. The action outputs the
  `mbx-version` it uses: the input's, or when that is empty, the `mbx` already
  on `PATH`, else the latest release. With `auth: oidc`, a job of a public
  repository whose owner Kixel Quest's cache admits, granting
  `id-token: write`, trades its OIDC token at
  `https://kixel.quest/mbx/credentials` for a key to the shared public bucket
  that expires six hours after it is minted, writing only
  from a protected `main`'s push or schedule; any other owner is refused with
  403. Omit `mbx-write` for that policy or pass `false` to request a read-only
  key even on `main`. OIDC rejects `mbx-write: true`. With `auth: static`, it
  takes `mbx-remote`, `mbx-endpoint`, `mbx-region`, `mbx-access-key-id`, and
  `mbx-secret-access-key`. Static jobs read unless you pass `mbx-write: true`.
  Writers need full Git history at `path` (default `.`) so mbx can seed new
  manifests from earlier `Cargo.lock` revisions. Readers can use shallow
  checkouts. Only the setup probe uses `probe-retries` (0–6, default 6) for
  transient HTTP failures with jitter. The action refuses self-hosted runners,
  which keep their own cache.
- `.github/actions/setup-mise` puts a pinned mise on `PATH` and installs no tool,
  for tasks with [`toolchain = "mise"`](ci.md#pin-tools-with-mise).
- `.github/actions/setup-bun` installs the Bun version declared in `package.json`'s
  `packageManager` field (used by Quest's reusable workflows).
- `.github/actions/queue-run` checks out and builds a queue candidate. See
  [Build a queue candidate](#build-a-queue-candidate).
- `.github/workflows/platform.yml` runs a tier's (`nightly`, `weekly`, or
  `release-gate`) platform tasks on GitHub's runners (`os` defaults to
  `'["macos", "windows"]'`, plus Linux nightly batches), running `quest` from
  the workflow's own commit:
  - Each OS job uploads its `--report` directory (even on task failure) as
    `kixel-metrics-<os>-<arch>`, and a separate `post` job posts the result and
    reports with [`quest ci post`](#post-ci-results) to `ingest-url` (default
    `https://kixel.quest`) as `<os>-<arch>`. When the tested SHA differs from
    the workflow SHA, it posts only run status and omits the metrics artifact. A
    `post` job never fails the run, and rerunning one alone posts nothing since
    its token covers only its own attempt.
  - Callers grant `actions: read` for checkpoint lookups and `id-token: write`
    for reporting and protected caches. Windows and uncached macOS jobs get only
    `contents: read` and `actions: read`; protected Linux batches, weekly jobs,
    and opted-in macOS jobs can mint OIDC tokens (including manual batch
    dispatches on `main`; `quest test` strips OIDC from task environments,
    though code reaching its parent process could still mint a token).
  - Pass `no-cache: false` for read-only remote task caching on Linux and macOS.
    Both jobs use `--no-local-cache`, including on protected refs. Windows jobs
    and single-task bisects use `--no-cache`. Without `base`, the workflow runs
    every task (`--all`).
- `.github/workflows/npm-publish.yml` runs a publish script in the dev shell
  on a GitHub-hosted runner with `id-token: write`, for npm's trusted
  publishing, which accepts no other runner. npm checks the calling workflow's
  file name.
- `.github/workflows/nix-cache-publish.yml` publishes the flake outputs
  `quest.toml`'s `[repo] cache` lists to the Nix cache.
  See [Publish to the Nix cache](#publish-to-the-nix-cache).

```yaml
jobs:
  platform:
    uses: kixel-ai/quest/.github/workflows/platform.yml@<sha> # vX.Y.Z
    permissions:
      contents: read
      actions: read
      id-token: write # only for the post jobs' OIDC token
    with:
      tier: nightly # or release-gate, with base: ${{ github.event.merge_group.base_sha }}
      # no-cache: false # opt in on macOS when quest.toml sets [repo] task_cache
```

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # the OIDC token setup-mbx trades for a cache key
    steps:
      - uses: actions/checkout@<sha>
        with:
          fetch-depth: 0 # OIDC can grant writes on protected main.
      - uses: kixel-ai/quest/.github/actions/setup-nix@<sha>
      - uses: kixel-ai/quest/.github/actions/setup-mbx@<sha>
        with:
          auth: oidc
      # A quest.lib.mkFlake dev shell puts mbx's Cargo shim back ahead of its own Cargo.
      - run: nix develop --command cargo test
```

## Publish to the Nix cache

`.github/workflows/nix-cache-publish.yml` runs
[`quest cache push`](caching.md#publish-to-the-nix-cache) from the workflow's
own commit on each runner, publishing the outputs `quest.toml`'s
`[repo] cache` lists. Call it from `.github/workflows/nix-cache.yml`, the only
file the cache accepts, at a full commit SHA, a `v*` tag, or `main`:

```yaml
name: nix-cache
on:
  push:
    branches: [main]
    paths: [flake.nix, flake.lock, quest.toml, "nix/**", .github/workflows/nix-cache.yml]
  schedule:
    - cron: "37 4 * * 2" # weekly, before the CI cache's 30-day expiry
  workflow_dispatch:
concurrency: # never cancel a run halfway through its uploads
  group: nix-cache-${{ github.ref }}
  cancel-in-progress: false
jobs:
  publish:
    if: github.ref == 'refs/heads/main'
    permissions:
      contents: read
      id-token: write # the OIDC token quest cache push authenticates with
    uses: kixel-ai/quest/.github/workflows/nix-cache-publish.yml@<sha> # vX.Y.Z
```

List in `paths` every file the published outputs are built from. All inputs are
optional:

- `runners` is a JSON array of runners, one job each (default
  `'["ubuntu-24.04", "ubuntu-24.04-arm"]'`). GitHub-hosted runners get Nix
  installed, and a self-hosted one must have it.
- `submodules` goes to `actions/checkout`: `'false'` (the default), `'true'`,
  or `recursive`.
- `verify: true` then copies every published output from `nix.kixel.quest` into
  a fresh store, failing on any path the cache lacks. It reads only the public
  cache, so leave it off in a private repository.

## Alert on CI failures

`.github/workflows/ci-alert.yml` sends a failed run of a protected
`main`, `stable` or `release` branch to an alert receiver, with the last 16 KiB of its
failed steps' log, and a tag's failed run to Discord. Call it from a
`workflow_run` workflow that lists by `name:` the schedules, pushes, releases
and deploys nobody watches, and none that prints pull request content, since the
receiver may act on the log:

```yaml
name: Alert
on:
  workflow_run: # zizmor: ignore[dangerous-triggers] never runs the failed run's code
    workflows: [Nightly, Weekly, Release, Deploy]
    types: [completed]
    branches: [main, stable]
permissions:
  contents: read
jobs:
  alert:
    # Skipped runs are not failures. A cancelled one alerts only if a job hit its time limit.
    if: >-
      contains(fromJSON('["failure", "timed_out", "startup_failure", "cancelled"]'), github.event.workflow_run.conclusion) &&
      contains(fromJSON('["schedule", "push", "deployment", "workflow_dispatch", "workflow_run"]'), github.event.workflow_run.event) &&
      github.event.workflow_run.head_repository.full_name == github.repository
    uses: kixel-ai/quest/.github/workflows/ci-alert.yml@<sha> # vX.Y.Z
    permissions:
      actions: read
      checks: read
      contents: read
    with:
      run_id: ${{ github.event.workflow_run.id }}
      alert_url: https://alerts.example/alerts
    secrets:
      ALERT_TOKEN: ${{ secrets.ALERT_TOKEN }}
      DISCORD_WEBHOOK: ${{ secrets.DISCORD_WEBHOOK }}
```

The workflow reads the run from GitHub and fails without sending anything when
its event is not one listed above, its code came from another repository, or its
ref is none of these:

- `main`, `stable` or `release`, while GitHub reports that branch protected and
  it still holds the run's commit. Add `release` to `branches:` if you use it.
- A tag that still names the run's commit, whatever its name. A tag can name code that never
  landed, so the receiver never gets its run: Discord gets a short embed without
  the log, and the job fails without `DISCORD_WEBHOOK`. GitHub gives a tag's run
  the tag as its branch, so add a pattern such as `"v*"` to `branches:`.

`branches:` alone does not stop a fork's branch named `main`. A run that is no
longer failed, such as one being rerun, sends nothing.

GitHub ends a job that passes `timeout-minutes`, or its own limit, as
`cancelled`. The workflow sends a cancelled run as `timed_out` when one of its
jobs did, or when it cannot tell, and nothing for any other cancellation.

It posts this JSON with `Authorization: Bearer <ALERT_TOKEN>`, following no
redirect and waiting 30 seconds:

```json
{
  "source": "ci",
  "key": "ci:<owner/repo, lowercase>:<workflow name>:<ref>",
  "title": "Nightly failure on owner/repo main",
  "repo": "owner/repo",
  "workflow": "Nightly",
  "conclusion": "failure",
  "ref": "main",
  "event": "schedule",
  "actor": "octocat",
  "url": "https://github.com/owner/repo/actions/runs/1",
  "body": "<log tail>"
}
```

The receiver takes the alert by answering `200` or `201` with a JSON
`{"action": "...", "threadId": "..."}`, and groups repeats by `key`. On any
other answer, without `ALERT_TOKEN`, or when `alert_url` is not HTTPS, a short embed without the log goes to
`DISCORD_WEBHOOK`. The job fails when neither takes it.

## Nightly batches

Copy [Windows](../.github/workflows/windows.yml) for the daily schedule, concurrency
group, manual inputs and matrix. Call [batch.yml](../.github/workflows/batch.yml)
with the JSON array of required suite ids. Give each architecture its own id.
Run [platform.yml](../.github/workflows/platform.yml) once per pending suite,
passing its id, a single OS, the same optional `head`, and its base from
the batch's `ranges` as `batch-base`. A named dispatch
tests a full SHA on main's first-parent history up to the workflow SHA.
An ordinary dispatch runs without checkpointing. For a bisect, dispatch
with `only` and one architecture to run just that task and its prerequisites.

- `paths` limits a scheduled suite to changes that match its patterns:
  a list to include, or `{include, exclude}`, each optional. Suites it
  leaves out take every change, and a suite never tested always runs. An
  unchanged suite stays skipped even when its last verdict was red.
  Dispatches ignore it, and `promote: true` rejects it.
- `all: true` selects every suite, even one unchanged or already tested
  at this head. Pass it to both workflows.
- `ranges` maps each pending suite to its `{base, head}`, where the base is
  `root` for a suite never tested and for an ordinary dispatch.

```yaml
    with:
      suites: '["linux", "macos", "gate"]'
      paths: '{"macos": ["swift/", "**/*.rs"], "gate": {"exclude": ["quest/"]}}'
```

On protected main, use `os: '["linux"]'` or `os: '["macos"]'` with
`no-cache: false`. Public batches use the flake's Nix caches, read-only
mbx and read-only access to the task cache configured in `quest.toml`.
Windows tests hold no OIDC token. Use a separate weekly
schedule with `tier: weekly` and no batch inputs for signal-only work.

Each selection, promotion check or suite recheck reads at most 60 GitHub REST
requests of history. A suite still missing at that limit runs from the root.
The next schedule can search again for its checkpoint.
So that a quiet suite doesn't cost a deep scan, a scheduled batch without
`promote` uploads every suite's last checkpoint as `quest-checkpoints-<attempt>`
whenever `pending` is non-empty (when nothing is pending, its `cancel` job
self-cancels the run, so callers without `promote: true` grant `actions: write`),
for the next schedule to read once job names no longer settle a suite. It never proves the current head. Call `batch.yml`
once per workflow run, since a second call would reuse that name. An expired
artifact falls back to scanning. A corrupt one fails the batch until you
delete it.

A suite rechecks history at startup. The post job's name records
`quest-v1 schedule <suite> <base>..<head> green <finished-ms>` (or `callback` and/or
`red`, with `root` for the first interval). The last field is the test completion time in Unix milliseconds. This keeps the tested commit
separate from the workflow SHA used for OIDC. The verdict covers release
tasks only. A failing signal-only task still fails its job. External suites
can use the same marker in a downstream job name once the test really ran.
Use the suite mode of [batch.ts](../scripts/nightly/batch.ts) on the selected
checkout for the fresh range and marker prefix. Never mark an ordinary
dispatch, a setup failure, a skipped test or a signal-only suite.

For promotion, set `promote: true` on the batch and call
[promote.yml](../.github/workflows/promote.yml) after all suite jobs, including
when they fail or skip. In this example the suite matrix job is `tests`.

```yaml
  promote:
    needs: [batch, tests]
    if: "!cancelled() && github.event_name == 'schedule' && needs.batch.result == 'success'"
    uses: kixel-ai/quest/.github/workflows/promote.yml@<sha>
    permissions:
      contents: read
      pull-requests: read
      actions: write # only the cancellation job
    with:
      suites: ${{ needs.batch.outputs.suites }}
      pending: ${{ needs.batch.outputs.pending }}
    secrets:
      PROMOTION_TOKEN: ${{ secrets.PROMOTION_TOKEN }}
```

Restrict the `promotion` environment to protected main and give it
`PROMOTION_TOKEN` with repository contents and pull request write access.
Only the publisher receives it. It rechecks the suite evidence and the
stable and bot tips before updating `quest-sync/main-to-stable`. Merge
manually. A failed refresh retries on the next schedule.

- Stock promotion uses the verified SHA without bumps. Repositories that
  version packages must pass `preview: ./path`. The executable receives
  main SHA, stable SHA and latest published release label (or `none`).
  Print a nonempty JSON array of `{name, version, breaking}` from the
  release tool's dry run. Each breaking flag is a boolean. A root
  `release-plz.toml` or `.release-plz.toml`, or a workflow calling
  `promote.yml` with `preview`, on either tip makes the preview mandatory.
  Use stock promotion in those repositories. The queue checks the generated
  block against the approved main commit, stable tip and current latest
  release, including its ID, on admission and again before landing. Refresh
  stale previews through the nightly and review the new version list before
  picking again. To retire version previews, backport the configuration
  removal directly to stable before removing it from main.
- For a cut, pass `cut: ./path`. The executable's `lookup MAIN STABLE`
  prints a JSON object mapping gitlink paths to full resolved SHAs.
  Its `build MAIN STABLE INPUTS_JSON` prints `{inputs, candidate, body?}`
  or `{inputs, noChange: true}`. The candidate is a local commit with
  stable and main as parents in that order. Keep diagnostics on stderr,
  exit nonzero on error and never push. Cuts start as drafts. Mark the PR
  ready after review to retain that tip on main or pin drift. A stable-only
  backport requires a fresh draft.

## Back-sync stable to main

Call [back-sync.yml](../.github/workflows/back-sync.yml) on every push to
protected `stable`, including a release App's version bump. Restrict the
`back-sync` environment to that branch. Give the bot contents and pull request
write access, including permission to carry workflow changes when necessary.
Only the pinned Quest checkout supplies code to the writer.

```yaml
on:
  push:
    branches: [stable]
permissions:
  contents: read
jobs:
  sync:
    uses: kixel-ai/quest/.github/workflows/back-sync.yml@<sha>
    secrets:
      BACK_SYNC_TOKEN: ${{ secrets.BACK_SYNC_TOKEN }}
```

The workflow compares the tip trees, then trial-merges stable into main
when they differ. A conflict or a changed tree opens or refreshes one
`quest-sync/stable-to-main` PR pinned to stable. An empty merge closes the
PR, even if main has moved ahead. If main moves during setup, the same run
fetches the new tip and repeats the trial merge. A newer stable push
supersedes the run.

Resolve conflicts with `/quest-iterate` on the bot branch. Merge main into
that branch so the pinned stable commit stays in its history. A rerun for
the same stable tip preserves that resolution even if the workflow has to
open a new PR from the surviving branch. When stable
advances, the workflow tests the new tip against main. If a sync is still
needed and the bot branch lacks the new tip, a leased push replaces the old
resolution with the new stable commit. Resolve any remaining conflict again
on that pin. If the merge would leave main unchanged, the PR closes.

For a cut with release-only pins, keep the call and set `with: {enabled: false}`.
The next stable push closes any existing bot PR and later pushes leave it
closed. The [queue](merge-queue.md#the-watchers-own-queue) keeps both parents
when a back-sync lands.

Run the full `release-gate` on stable queue candidates, including direct
cherry-pick backports. Check backports for breaking changes with
`cargo-semver-checks` or the repository's API diff. Publish from stable daily
or by manual dispatch. Keep signal-only weekly suites out of repositories
that still require the legacy `kixel.quest release` check.

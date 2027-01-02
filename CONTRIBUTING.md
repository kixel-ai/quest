# Contributing

Keep each change focused on an independently reviewable outcome. Plan durable
work in `quest/`.

Use the pinned Nix development shell, shared with CI:

```sh
nix develop
just install  # Install the locked dependencies
just check
just test
just gate  # Both, in parallel; `just check`, `just test`, and `just gate` take `--all` or `--base <ref>`
just fix  # Apply formatting and safe lint fixes
just build
```

For automatic shell loading, install direnv and approve this checkout with
`direnv allow`. No background garbage collection runs on entry.

`flake.lock` pins Bun and the developer tools; `bun.lock` pins the
dependencies. `packageManager` in `package.json` names the same Bun for CI
runners without Nix, and `nix flake check` fails when the two disagree. Without
Nix, install Git, that Bun, and the developer tools the dev shell in
`flake.nix` names yourself, then run `bun install --frozen-lockfile`,
`bun run check`, and `bun run test`. A Bun or Biome bump,
such as from `flake.lock`, also updates `mise.toml` and reruns `mise lock`.

`packages/cache` is outside the root workspace: it keeps its own `bun.lock`, so
the root install skips the Cloudflare toolchain. `just check` and `just test`
install and run it when a change reaches it. To run it directly, use Node 24
(`nix develop .#cache`):

```sh
bun install --frozen-lockfile --cwd packages/cache
bun run --cwd packages/cache check
bun run --cwd packages/cache test
```

On Unix, the cancellation tests also require GNU `time` on `PATH`. Use the Nix
shell for checks that need ClickHouse, nixfmt, or Nix itself and for the
commit-pinned token-max used by `quest records flush`.

`nix build` builds the package; `nix run -- --help` runs it. `nix flake check`
builds the Nix package and validates the repository's quest tree.

## Layout

Each package owns its `src/`, `test/` and `tsconfig.json`, and imports others
only by name (`@kixel-ai/quest-<name>`), from the packages its manifest lists:

| Package | Holds | Sources import |
| --- | --- | --- |
| `packages/protocol` | Wire types and codecs shared with the Worker and server | |
| `packages/core` | Quest tree, manifest, and policy logic | `protocol` |
| `packages/github` | GitHub API and PR state | `core` |
| `packages/cli` | The `quest` command, and in `assets/` the context, skills, and prices it ships | `core`, `github`, `protocol` |
| `packages/land` | `quest-land`, the merge queue | `cli`, `core`, `github` |
| `packages/server` | The kixel.quest server and dashboards | `core`, `github`, `protocol` |
| `packages/cache` | The Cloudflare cache Worker, with its own lockfile | `protocol` |
| `packages/test-support` | Test preload and fakes, for tests only | |
| `tests/e2e` | Suites that run the CLI against the server | |

`scripts/` and `test/live` (real agent CLIs, `just review-sandbox`) are not
packages and import sources by path, so workflows can run a script without
installing.

`tsc -b` type-checks every project but `packages/cache`, which has its own
`check` script. One Biome config at the root formats and lints, and `quest.toml`
declares each check. `quest test --only test-packages` runs the non-server
package suites a change reaches, while `quest test --only test-server-packages`
runs the server and end-to-end suites. `--unit @kixel-ai/quest-core` selects
exactly one in `test-packages`, and `quest test --tier gate --tag check` runs
the checks alone.

## Pull requests

Use conventional commit subjects. Keep PR descriptions concise: explain the
problem, resulting behavior, validation, and any limitations.

A PR lands once a maintainer's local `quest review` passes its head, or the
maintainer accepts its open findings with `quest review accept`, as
`/quest-merge` counts it.

The queue squashes ordinary PRs on both bases, including direct backports to
`stable`. Only two same-repository syncs land alone as two-parent merge commits.
`quest-sync/main-to-stable` promotes a verified main commit to stable, and
`quest-sync/stable-to-main` brings changes back to main. The base is the first
parent and the picked head is the second. Review and pick promotions manually.
Resolve back-sync conflicts on the bot branch with `/quest-iterate`.

Queue the reviewed head with `quest pr land <pr> <sha>` (`/quest-merge` does this).
No online reviewer's approval is required. PRs run no CI. Both protected
`quest-queue/<base>/candidate` refs call `queue-build.yml` from `main` and report
`Queue build / Build`. Main runs `just gate` against the base and selects Windows
by path. Stable runs `just release-gate --all` and the full Windows suite on
every candidate. A PR's edits to the reusable build take effect after landing
on main. The admin bypass of main's ruleset is for emergencies.

The package stays `private`; GitHub releases will ship the `quest` binary.

## When the queue drops a PR

[`quest-land`](docs/merge-queue.md) tries only deterministic repairs and retries:

- For conflicts or dangling quest links, it tries to merge the base with
  `quest resolve` and `quest check --fix`. It can regenerate outputs after
  a failed build or a conflict confined to generated files when the base
  declares `[land.generated]` and the host provides a sandbox.
- It retries the unchanged head once per pick for a recognized runner setup
  fault or a timeout before any job starts. If the same runner has setup
  faults on two different PRs within 30 minutes, the watcher pauses taking
  new dropped PRs for 30 minutes. Requeues already underway continue.

The watcher hands unresolved failures back to the author with a diagnosis
on the PR. On `landing-stopped`, a running `/quest-run`, `/quest-afk` or
`/quest-yolo` dispatches `/quest-iterate` for repairs or `/quest-review` for
`unreviewed` on the same head. Contributor clearance and maintainer decisions
still gate requeueing. A standing merge pick repairs and requeues automatically
across conflicts and distinct failures, asking only if the same failure repeats
twice with no new understanding or a repair hits an `Ask first`
gate or review lock.

## Releases

Only the Release workflow tags and publishes. Until the maintainer sets the
Actions repository variable `QUEST_RELEASE_BRANCH=stable`, use `--ref main` in
all commands below. An unset variable or `main` keeps both the daily cut and
manual recovery on main, even while stable is being tested. Check the variable
in Settings → Secrets and variables → Actions → Variables before dispatching.
Never rerun an old workflow across the switch. Start a fresh run on the active
branch.

The 04:23 UTC Windows nightly on main refreshes the promotion PR after green
suite evidence. Once switched, the 06:17 UTC schedule on main dispatches
Release on stable with `scheduled=true` and waits for that exact run, including
its install checks. Pushes never publish. For an urgent fix, promote it or land
a reviewed backport, then run `gh workflow run release.yml --ref stable`.

`scripts/release/release-plan.ts` compares the release commit with the latest
published release. A new release needs a net change to the binaries, flake
package, published files or workflows that build and check them. Open red-suite
quests on the release commit or main block it. Only a manual emergency dispatch
can override them with `-f allow_red_suites=true`.

The next release bumps the greatest `vX.Y.Z` tag's patch. For a breaking release
run `gh workflow run release.yml --ref stable -f bump=minor` (or `major`). This
fails when nothing unreleased ships. A `!` in a commit subject is informational.
Dispatch while no other Release run is in progress. If the run fails before
publishing or a newer run replaces it, dispatch the same bump again before the
next scheduled patch.

A run compiles `quest` with Bun for Apple Silicon macOS and for Linux and Windows
(arm64 and x64). It embeds the release version in each binary and runs the
lifecycle and archive install checks on each binary's native runner. Only then does it upload the
macOS/Linux tarballs, Windows ZIPs, `SHA256SUMS`, and `quest-installer.sh` to
a draft release and publish it, which creates the tag. A run that fails or is
cancelled needs no recovery: the next one sees the same unreleased range and
replaces its version's draft. After publishing, it checks that mise and the installer
install the release on every supported platform. A failure there ships its fix
as the next release.

`package.json` carries no version. A release binary reports its tag in
`quest --version`, a flake build its commit, and a checkout run from source
`dev`. `just compile` builds a binary for this machine; the Bun in the Nix
shell is the version releases use.

To contain a broken published release, run
`gh workflow run rollback-release.yml --ref stable -f bad_tag=vX.Y.Z`. It marks that
release `[yanked]` with `Rolled-back: true` and, when needed, restores the
latest pointer to a validated earlier release. If it fails partway, dispatch it
again with the same inputs. Scheduled release runs pause until a fixed release
is published. Once the fix reaches stable, run
`gh workflow run release.yml --ref stable` to resume the schedule. The publish
job checks for a rollback again after the build.

Do not push release tags or publish GitHub releases by hand.

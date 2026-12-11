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
just fix  # Apply formatting
just build
```

For automatic shell loading, install direnv and approve this checkout with
`direnv allow`. No background garbage collection runs on entry.

`flake.lock` pins Bun and the developer tools; `bun.lock` pins the
dependencies. `packageManager` in `package.json` names the same Bun for CI
runners without Nix, and `nix flake check` fails when the two disagree. Without
Nix, install Git and [mise](https://mise.jdx.dev/) and use the locked tools.

```sh
mise install --locked
mise exec -- bun install --frozen-lockfile
mise exec -- bun run check
mise exec -- bun run test
```

On Unix, the cancellation tests also require GNU `time` on `PATH`.
The lock covers Linux x64 and arm64, macOS arm64, and Windows x64. Use the Nix
shell for checks that need ClickHouse, nixfmt, or Nix itself and for the
commit-pinned token-max used by `quest usage`. After a flake
tool pin changes, run `bun run --silent quest mise` in `nix develop` and commit
both mise files. The merge queue checks for drift with cached Nix inputs.

`nix build` builds the package; `nix run -- --help` runs it. `nix flake check`
builds the Nix package and validates the repository's quest tree.

Use conventional commit subjects. Keep PR descriptions concise: explain the
problem, resulting behavior, validation, and any limitations.

A PR lands once a maintainer's local `quest review` passes its head, or the
maintainer accepts its open findings with `quest review --accept`, as
`/quest-merge` counts it.

PRs land on `main` through GitHub's merge queue, one PR at a time, as squash commits.
Queue the reviewed head with `quest merge <pr> --land <sha>` (`/quest-merge` does this).
No online reviewer's approval is required, and none is waited for.
The required `Queue` check skips on pull requests; the merge group runs `just gate` against the base on the self-hosted runner, which skips the tests in `quest.toml` that the change cannot affect.
That build lives in `.github/workflows/queue-build.yml`, which the merge group calls from `main`, so a PR's edit to it runs only after the PR lands.
The host runs one `quest land watch` daemon per base, here `main`'s; it runs the Claude Code fixer when the queue drops a PR for a failed build or a conflict, and re-enqueues healthy heads at the back of the queue.
The fixer resolves mechanical causes itself and pushes the fix onto the PR's branch: conflicts that keep both sides' intent, formatting and lint, generated files, lockfiles rebuilt from the base's copy, and build or test failures with an obvious fix, built and tested with registry access.
It hands back, with a diagnosis on the PR, anything that needs a behavior or design decision; a fix that edits protected paths (`flake.nix`, `.github/`, ...) or that GitHub refuses to push is handed back naming the refusal, for `/quest-iterate`, and a fixed head `RISK.md` rates high waits for a new `quest review` round.
The admin bypass of `main`'s ruleset is for emergencies.

The package stays `private`; GitHub releases will ship the `quest` binary.

## Releases

The Release workflow cuts every release; no person or agent tags one. A daily
schedule (06:17 UTC) and a manual run on `main` compare `main` with the latest
published release, and cut the next one when that range changes what ships, so
a day's merges become one release and a day with none cuts nothing. A push to
`main` cuts no release; an urgent fix ships early once it merges, with
`gh workflow run release.yml --ref main`. `scripts/release/release-plan.ts` judges the
range: everything the binaries and the flake package build from, every file
Release publishes, and the workflows that build and check them. Pull requests
don't run Release, and a failed run on `main` only emails, as GitHub does by
default. The next version bumps the greatest `vX.Y.Z` tag's patch, so tools
pinned to a minor version keep updating. A breaking release is an explicit
choice: `gh workflow run release.yml --ref main -f bump=minor` (or `major`)
cuts `0.(X+1).0` (or `(X+1).0.0`) and fails when nothing unreleased ships. A
`!` before a commit subject's colon is informational and no longer bumps the
version. Dispatch one while no other Release run is in progress: a run that
fails before publishing, or a pending one a newer run replaces, must be
re-dispatched with the same `-f bump=` before the next scheduled run, which
would cut a patch instead.

A run compiles `quest` with Bun for Apple Silicon macOS and for Linux and Windows
(arm64 and x64). It embeds the release version in each binary and runs the
lifecycle and archive install checks on each binary's native runner. Only then does it upload the
macOS/Linux tarballs, Windows ZIPs, `SHA256SUMS`, and `quest-installer.sh` to
a draft release and publish it, which creates the tag. A run that fails or is
cancelled needs no recovery: the next one sees the same unreleased range and
replaces the draft. After publishing, it checks that mise and the installer
install the release on every supported platform. A failure there ships its fix
as the next release.

`package.json` carries no version. A release binary reports its tag in
`quest --version`, a flake build its commit, and a checkout run from source
`dev`. `just compile` builds a binary for this machine; the Bun in the Nix
shell is the version releases use.

Do not push release tags or publish GitHub releases by hand.

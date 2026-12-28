# Caching

How `quest test` reuses passes, and how a repository publishes its Nix outputs.

## GitHub response cache

Quest keeps eligible GitHub GET responses by ETag in the private SQLite database
`$XDG_CACHE_HOME/quest/github.sqlite`, or `~/.cache/quest/github.sqlite` when
`XDG_CACHE_HOME` is unset. The WAL database has a 256 MiB bound and evicts the
least recently used responses when it exceeds that bound.

## Cached passes

A task that sets `cache` takes a pass recorded on this host for the same
inputs instead of running, and records each pass it runs. Its summary line
reads `cached (hit) <task>` or `ran <task> (<seconds>)`, and the closing
count says how many passes were cached. A hit writes the reports it recorded
to the task's `junit` and `metrics` paths and under `--report`. A pass with a
terminal JUnit failure or error is a cache miss.

`cache` is on by default for a Nix or mise test, with these exceptions:

- a test that others run `after`, since a cached pass restores none of the
  files it wrote
- a `nightly` or `weekly` test, such as a benchmark or live interop suite,
  which must run again on the same code; a deterministic nightly test may set
  `cache = true` so a `main` nightly's passes serve the release gate, but a
  weekly test cannot
- a test declaring `metrics`, which describe the run that wrote them
- a test declaring `outputs`, which must write its artifacts and cannot set
  `cache = true`
- a test reading another platform's outputs, which bypasses the cache even
  with `cache = true` because the digest doesn't cover those files

`cache` also says where a pass is reused:

| `cache` | Reused by |
| --- | --- |
| `"remote"` | every host, through the remote cache `[repo] task_cache` opts into, and this one |
| `"local"` | this host alone |
| `true`, or on by default | as `"remote"` for a Nix test, and as `"local"` for a mise test or one that runs after a mise task |
| `false` | nothing |

A mise test defaults to `"local"` because mise pins only its own tools: the
rest of the host's `PATH` stays in reach, and the digest names none of it. Set
`cache = "remote"` on one whose script uses nothing else.

A setup step is never cached.

A pass names the host's CPU architecture and OS. A task whose code picks
paths at runtime by CPU feature, such as SIMD dispatch, sets `cpu_features =
true` so its digest also names the host's instruction-set features: from
`/proc/cpuinfo` on Linux, and `sysctl hw.optional` and `machdep.cpu` on
macOS, less the kernel, hypervisor, and mitigation flags that vary across hosts
taking the same paths. Its pass then replays only on such hosts, and `quest
test` fails when it cannot read them. A host task cannot set it. Mise tasks may
set it because their pinned tools are part of the cache key.

A host task is never cached, since nothing pins the host's toolchain. A mise
task's cache key includes the resolved mise version and the root `mise.toml` and
`mise.lock`.
A cached task, and every task its digest covers through `after`, is keyed: it
runs with only the variables its digest names or the dev shell sets, so nothing
outside the digest reaches it, such as a `SECRET` the caller sets. A host task
has no digest, so a task after one is not cached.

List files the dev shells read in `[repo] shell`. Quest already includes
`flake.nix`, `flake.lock`, and for derivation lookup, the root files
`mkFlake` probes. It checks that those tracked inputs alone reproduce each
shell before reusing its derivation in every worktree of the same clone;
other clones verify their own. If the check fails,
declare missing inputs or avoid embedding the whole flake in the shell.
For relative path inputs rooted in the checkout, such as `path:./sub` naming a
submodule, Quest keys and copies the input's whole tracked working tree, so
existence checks of literal relative paths inside it are covered. Nix reads a
submodule's working tree only while the checkout's own tracked files differ
from its commit, so a clean checkout leaves the lookup to Nix's evaluation
cache. If the filtered copy can't reproduce a shell with a path input, Quest
keeps evaluating it live. External paths, nested or uninitialized submodules,
links out of an input, missing lockfiles and other custom existence probes also
keep evaluation live.

Quest evaluates each distinct shell of the selected tasks, cached or not, once per run. The
run's shell evaluation and capture times sum the work across those shells.
When the cache has no environment for a shell's derivation, `quest test`
captures its environment with `nix develop --command env -0`, after the shell's
hook runs, starting from only the stable non-secret inputs below, less the
temporary directories `nix develop` removes when it exits. It persists only the
non-secret environment delta under `$XDG_CACHE_HOME/quest/dev-shell-env` (never
secrets or session IDs), keyed by the derivation path and the stable non-secret
inputs but `PATH`, and merges live carried credentials and session variables
from the caller's environment at runtime. `QUEST_DEV_SHELL` and each output
variable, such as `out`, which `nix develop` points at the checkout's
`outputs/out`, are set again for the checkout that applies the delta, so every
checkout of the same shell, such as each agent's worktree, shares one capture. A
delta that names the checkout anywhere else, or replaces the caller's `PATH`
rather than only putting the shell's tools in front of it, is keyed by the
canonical repository root and the caller's `PATH` too. A repository whose
custom `shellHook` reads mutable untracked files outside the derivation, acts on
the checkout (such as installing dependencies), names the checkout other than by
its path (such as `basename "$PWD"`), or reads caller variables besides those
inputs opts out
with `[repo] shell_env_cache = false` or `QUEST_NO_SHELL_ENV_CACHE=1`, and
`--no-local-cache` neither reads nor writes it;
those options capture fresh with the original carried inputs. Quest also captures
fresh when the cached Nix shell has been collected or the stock hook's mbx Cargo
shim changes. A capture that exports live-only variables, or receives an inline
`NIX_CONFIG`, uses the original carried inputs and stays in memory; a shell
whose hook exports live-only variables is marked so later runs capture it that
way at once.
`--no-cache` bypasses all caches. Each keyed task, and `cargo metadata` while
the run uses the cache, runs directly in that merged environment, without
entering the shell again, so it gets the toolchain its digest names even inside
a stale entered shell. A keyed task gets:

- its `environment` and `--env` variables, `QUEST_TIER`, `QUEST_PLATFORM`, `QUEST_BASE`, and, for a workspace task,
  `QUEST_UNITS` and `QUEST_CARGO_PACKAGES` or `QUEST_BUN_FILTERS`
- the caller's `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `CI` (unless `ci = false`), `RUSTFLAGS`,
  `RUSTDOCFLAGS`, `CARGO_ENCODED_RUSTFLAGS`, `CARGO_ENCODED_RUSTDOCFLAGS`,
  `CARGO_INCREMENTAL`, `CARGO_NET_OFFLINE`, and `CARGO_PROFILE_*`,
  `CARGO_BUILD_*`, `CARGO_TARGET_*`, `CARGO_RESOLVER_*`, and `NEXTEST_*` variables, over the
  dev shell's; the digest records each of these variables the task ends up
  with by value, whether the shell or the caller set it (when a hook reads
  flags from an untracked file, set `shell_env_cache = false` so each run
  re-captures them)
- the rest of the captured dev shell's environment, such as its `PATH` and
  whatever its hook exports
- unrecorded, `QUEST_WORKERS`, which changes how long a suite takes, not its result
- unrecorded, the caller's `PATH`, behind the dev shell's tools, `HOME`,
  `CARGO_HOME`, `CARGO_TARGET_DIR`, `CARGO_BUILD_TARGET_DIR`,
  `CARGO_BUILD_JOBS`, `USER`, `LOGNAME`, `TERM`, `TMPDIR`, `SSH_AUTH_SOCK`,
  `GH_TOKEN`, `GITHUB_TOKEN`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`,
  `DBUS_SESSION_BUS_ADDRESS`, `XDG_CONFIG_DIRS`, `XDG_DATA_DIRS`, Nix's `NIX_CONFIG`, `NIX_USER_CONF_FILES`, `NIX_REMOTE`,
  and certificate settings, an agent session's ID, the `QUEST_GATE_*`,
  `MBX_*`, and `AWS_*` variables, and what Windows needs to start a program
- unrecorded, each variable its `pass` list names, such as
  `GITHUB_STEP_SUMMARY` or a proxy, which locates or authorizes rather than
  changes a result

A task with `ci = false`, its own or `[repo] ci`'s, never gets the caller's
`CI`, cached or not, and its digest records none, so a pass on a CI runner
(`CI=true`) serves a host without `CI` on the same commit; set it only on a task
whose result `CI` cannot change, such as one without snapshot tests that `CI`
makes strict. Such a task cannot name `CI` in `pass` or `environment`; one that
sets `ci = true` keeps it over `[repo] ci = false`. Its digest covers those of
the tasks it runs after, so they need `ci = false` too for its pass to be
shared.

Every `QUEST_TASK_CACHE_*` variable and the Actions OIDC request variables
(`ACTIONS_ID_TOKEN_REQUEST_URL`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`) stay in
`quest test` and never reach task subprocesses, cached or not. `--no-cache`
runs every task and records nothing.

The digest a pass is recorded under covers:

- the derivation of the task's `dev_shell`, from `nix path-info --derivation`
- the task's `run`, `environment` with its `--env` variables, and report paths, and the host's OS and CPU
- the caller's keyed variables above
- for a task that may run Cargo, the name and text of each Cargo configuration file, keyed by its origin at
  the repository root, its distance above the root, or its place in Cargo
  home. Relative paths and opaque compiler flags can tie the key to the
  checkout and config directory.
  Unreadable configs and configs that include other files leave the task uncached.
  A Cargo lockfile override also leaves such a task uncached. A task may run Cargo when it sets
  `workspace = "cargo"` or `caches = ["mbx"]`, its `run` names `cargo`, `rustc`, or `mbx`, its `environment` or `pass`
  names a `CARGO_*` variable, its `paths`, `inputs`, or workspace packages name or hold Rust sources or a `Cargo.toml`,
  or it reads the whole tree of a repository with a `Cargo.lock`, a root `Cargo.toml`, or a root `.cargo/config.toml`.
  Any other script that runs Cargo through another declares one of these.
- the digests of the tasks it runs after, since it may read what they wrote,
  which for a workspace task's units are its `after` and their own `unit_after`
- the Git ids and tracked state of the files it reads: its `paths` and `inputs`, or every file
  when it declares no `paths`, less `exclude`, plus `invalidate_all`

A modified or untracked file counts as its own bytes, unfiltered, as does a
clean one whose bytes checkout may convert: through a `filter` driver, such as
Git LFS, whose smudge a checkout can skip, a `working-tree-encoding`, or to
CRLF endings by its attributes and `core.autocrlf` or `core.eol`. An untracked nested repository, such as an
agent's worktree, counts as nothing. Git flakes omit untracked files, so
`git add` on a new file or `git rm --cached` changes the digest even when
the file's bytes stay the same.
A pass is recorded only if the task's inputs, and those of the tasks it runs
after, are unchanged once it finishes, so an edit saved while it ran is never
filed under the old contents: the run `lstat`s each file Git listed as it
started, before Git compared or hashed it, and once a batch finishes, checks
that each one the digest read is unchanged, hashing again only those whose
`lstat` moved, and that no file it reads was added since, staged or not, rather
than hashing the tree again. A repository with
submodules hashes the tree again, since a submodule's commit can move with
nothing it `lstat`s changing. A task
reading a submodule with uncommitted changes runs uncached, as do the tasks
after it.

When two hosts miss each other's passes, run `quest test --explain-key <task>`
on each and `diff` the output. Without running a task, reading a pass, or
installing a mise tool, which must already be there, it
prints `<unit> <part> <hash>` for the digest and each part of it, with a line
for each keyed variable (`variables:RUSTFLAGS`), `environment` or `--env`
variable (`environment:NEXTEST_PROFILE`), and Cargo configuration file
(`cargoConfig:home:config.toml`), and `<unit> uncached <reason>` for each reason
it is not cached. When `after` differs, explain the tasks it runs after. Pass `--all`
or the same `--unit`s, and the same `--env`s, on both, since a Cargo batch's digest covers its
selection. It prints no value, but a short one can be guessed from its hash.

The digest leaves out `QUEST_TIER` and `QUEST_BASE`, so a pass holds across
tiers and rebases; a task whose outcome depends on either sets `cache = false`.

A task with `workspace = "cargo"` has a unit per crate of the Cargo workspace
at the repository root, less the crates its `exclude_units` patterns match,
such as `*-fuzz`. `quest test` reads the workspace with `cargo metadata
--locked --all-features`, so a stale `Cargo.lock` fails the run and optional
dependencies count.

A change selects the crates it reaches: those whose files it touches, and the
crates that depend on them. A crate's own `benches/`, and examples, tests, or
binaries whose source lies outside its directory (such as
`test/interop/clients/rust/`), reach that crate alone, under `--only` too.
`--all` and a change to the task's own table or `[repo]` in `quest.toml`, an `invalidate_all` path, the dev shell (`flake.nix`,
`flake.lock`, or a `[repo] shell` path), or the root `Cargo.toml` take every
crate. A `Cargo.lock` change selects the crates whose resolved packages it
adds, removes, or changes, with their dependents, and every crate when the base
has no lockfile, either side does not parse as format 3 or 4, tables besides
the packages differ, or the lockfile and `cargo metadata` disagree. So
does a task another task runs after, which needs all its work, and a task a
change reaches through a task it runs after, such as generated code no crate's
files hold. One it reaches only through a [`unit_after`](ci.md) task selects the
crates that inherit that entry, their own or a dependency's.

The cache reuses passes only for the same complete selection and build inputs.
Cargo unifies dependency features across the crates it builds together, so a
miss for any selected crate runs the entire selection in one invocation, with
`QUEST_UNITS` naming them, space-separated, and `QUEST_CARGO_PACKAGES` holding
a `-p <package ID>` for each, such as `cargo nextest run
$QUEST_CARGO_PACKAGES`. A package ID names a workspace crate even where a
registry package shares its name. The command, or a script it runs, must test
exactly those crates. When that run exits 0 and its `junit` report is valid
and records no failure, each crate passes and records its pass under its own
digest, with the testsuites of the report whose nextest test binary names it
(`crate`, or `crate::target`), which `--report` copies to
`<dir>/<task>/<crate>/junit.xml`; nextest setup-script suites
(`@setup-script:<id>`) stay out of crate caches and are copied to
`<dir>/<task>/junit.xml` under `--report`. A report naming a crate the run was not
given fails every crate of the run. A failed run records no pass, so its
crates all run again, though `--report` still gets each crate's share of its
report and any setup-script suites. The task's declared report holds the last run's whole
report, while a hit replays its pass's share under `--report` alone. A
workspace task cannot declare `metrics`, which no crate could own.

The batch digest reads:

- each selected crate's directory and those of its path dependencies, without
  those dependencies' dev-dependencies or `benches/`, plus the directories of
  targets they build outside them
- the registry and Git packages the selected crates resolve to, with their features
- the full `Cargo.lock`, the root `Cargo.toml`, and every local package manifest
  discovered by Cargo
- `.cargo/config.toml`, `rust-toolchain.toml`, and `.config/nextest.toml`
- files outside the member crates that the task's `paths` select
- the commit of a submodule holding any of those crates
- the task's `inputs` and the selected crates' and their dependencies' `unit_inputs`
- the digests of the tasks it runs `after`, and of the selected crates' and their
  dependencies' `unit_after` tasks, so a batch without such a crate keeps its passes
  when those change

A batch runs uncached if any selected crate's closure declares a path crate
that `cargo metadata` lists nowhere, such as an optional one enabled only by
a task's `--features` on a crate outside the workspace.

A task with `workspace = "js"` selects and caches individual packages the root
`package.json`'s `workspaces` lists, by directory or with `*` and `**` globs,
less those its `exclude_units` patterns match. Each package's name must be a
valid lowercase npm name, and `bun.lock` must hold every package's
dependencies as its `package.json` declares them, as `bun install
--frozen-lockfile` checks. A change selects the packages whose files it
touches, and the packages that depend on them through any kind of dependency,
by name or through a `workspace:` path under an alias;
a package's own `bench/` and `*.test.*` files reach that package alone, unless
the task's `inputs` or `unit_inputs` name them. A change to the root
`bun.lock` selects the packages whose locked closure it changes, resolving each
again through the base's `bun.lock`, and takes every package when the base has
no `bun.lock`, either does not parse, or they differ outside their packages and
workspaces (such as overrides or patches), as does a change that takes every
crate above. Each package that misses runs at
once in a run of the task of its own, with `QUEST_UNITS` naming it and
`QUEST_BUN_FILTERS` holding its `--filter=<package>`, such as `bun run
--elide-lines=0 $QUEST_BUN_FILTERS test`, which runs the package's `test`
script, so a package that exits 0 records its pass whatever its siblings do,
and only the failed ones run again. The runs start together, so a package's
script must not need a workspace dependency's script to have run first, as a
cached or diff-skipped dependency never runs either. The command, or a wrapper script reading
either variable, must test exactly that package; Bun skips a filtered package
without the script, so leave such packages out with `exclude_units`. A task
that declares a `junit` report, which concurrent runs would write over, runs
its misses in one run instead, naming them all, and a failed run records none
of their passes. That report, written from the repository root as `bun test
--reporter=junit` and Vitest write it, gives each package the testsuites whose
file lies in its directory, which `--report` copies to
`<dir>/<task>/<package>/junit.xml`, a scoped name's `@` escaped as `%40`; a
testsuite outside the run's packages fails them all.

Each package's digest reads:

- its own directory, and those of the workspace packages it depends on, without
  their dev-dependencies, their `bench/`, or their `*.test.*` files, though with
  the helpers and fixtures beside those
- the files its sources, and those of the workspace packages it depends on
  but their `bench/` and `*.test.*` files, name outside their directories by a
  relative path, such as `../../cli/src/bin.ts` or a fixture directory, and each source file those
  import by a relative path in turn, wherever it lies, a `.js` specifier
  loading its TypeScript source, but no other package's `*.test.*` file
- the `bun.lock` packages its closure resolves to, and those of the root
  package and of each workspace package whose source it reaches that way, since
  any package may load them
- the root `package.json`, `bunfig.toml`, and `.npmrc`
- files outside the member packages that the task's `paths` select
- the task's `inputs`, such as a preload `bunfig.toml` names, and the package's and
  its dependencies' `unit_inputs`, including their owners' runtime resolutions
- the digests of the tasks it runs `after`, and of the package's and its dependencies'
  `unit_after` tasks

A file a test reads only through a path its source builds at runtime, such as
`join(dir, "..", "cli")`, is no literal, so name it in `inputs` or spell it as
one relative literal. A package whose tests read another's `*.test.*` file, even
through a literal, must name it, and what it reads outside its package, in
`inputs` or `unit_inputs`.

Leaving dependencies' `*.test.*` files out of these digests changed the key of
each package whose workspace dependencies hold any, so such packages miss the
cache once after upgrading.

Passes live in `$XDG_CACHE_HOME/quest/tasks`, or `~/.cache/quest/tasks`, at
most 256 MiB, least recently used first out. Shell derivation paths and
sanitized environment deltas live beside them in `dev-shell-drv` and
`dev-shell-env`, at most 16 MiB each. A cached pass is trusted as if the task ran, so these directories
are trusted only as far as the user account that holds them, and `quest test`
refuses a directory another user owns or can write. When `quest.toml` sets
`[repo] task_cache = "public"` or `"private"`, a disk miss looks for the same
digest in Kixel Quest by GitHub repository, OS, and CPU, and a remote hit
replays its reports and warms the disk cache. `--no-local-cache` skips
all disk caches and uses the remote cache for reads only. A
Cargo task's selection hits remotely only when every crate in it does.
Unconfigured repositories stay on disk. Public repositories allow anonymous
reads or reads with `QUEST_TASK_CACHE_TOKEN`; private repositories read with a
read-only org token in `QUEST_TASK_CACHE_TOKEN` or trusted Actions OIDC, and
skip remote lookup cleanly with neither.

Public misses on a configured host can be checked at `fallback_url` without a
credential. For example, a host described by `task-cache.json` can miss on its
primary cache and then query `https://kixel.quest` anonymously when
`QUEST_TASK_CACHE_TOKEN` is absent. The CLI marks these anonymous Kixel Quest
lookups with `X-Quest-Cache-Caller`. Its bounded values are `fallback` for a
fallback URL, `gha-no-oidc` for a GitHub Actions run without a usable OIDC or
cache token, and `local` for a direct local public checkout. The header is
omitted for authenticated lookups, uploads, and non-Kixel servers.

The Worker writes a `task_cache_lookup` entry to Cloudflare Workers Logs for
each completed lookup. It includes `auth_kind`, `allowed_org`, and numeric
`lookups`, `hits`, and `misses`. Anonymous entries also include the allowlisted
`anonymous_caller` value, with `none` for a missing or empty header and `other`
for every unknown value. Filter Workers Logs by `event = task_cache_lookup`
and then `auth_kind = anonymous` with `anonymous_caller = gha-no-oidc`,
`fallback`, or `local` to distinguish those traffic classes. Authenticated
entries never include `anonymous_caller`.

To share passes across accounts or hosts, first set `task_cache = "public"`
or `"private"` under `[repo]` in the client repository’s `quest.toml`. Without
it, Quest skips remote lookups and uploads even with `QUEST_TASK_CACHE_URL` set.

Start one server with a dedicated
directory and two files, each holding a different random base64url token.

```sh
quest cache serve --listen 127.0.0.1:0 --dir ~/.cache/quest/served-tasks \
  --read-token-file /run/secrets/cache-read --write-token-file /run/secrets/cache-write
```

Port `0` selects a free port. Use a direct loopback or Tailscale IP in `--listen` and set
`QUEST_TASK_CACHE_URL` on clients to the URL the server prints. Both files are required
outside loopback. Tokens apply to all repositories on this server. It keeps
the most recently used passes up to `--max-bytes` (256 MiB by default).
A pass larger than that budget is evicted immediately. SIGINT, SIGTERM and
SIGHUP drain uploads before exit.

Lookup hits from `quest cache serve` use root-relative `/tasks/pass/...` URLs. Each
client resolves the URL against its own `QUEST_TASK_CACHE_URL`, so one listener
works through an HTTPS reverse proxy, such as `tailscale serve --https`, and for
direct loopback or tailnet clients at the same time. The proxy can rewrite its
scheme, host, or URL prefix without any server URL configuration.

`QUEST_TASK_CACHE_URL` replaces `https://kixel.quest`. It must use HTTPS,
or plain HTTP to `127.0.0.1`, `[::1]`, or a Tailscale address (`100.64.0.0/10`,
`fd7a:115c:a1e0::/48`). Use `QUEST_TASK_CACHE_URL_TOKEN` for reads or
`QUEST_TASK_CACHE_URL_WRITE_TOKEN` to read and upload passes. `--no-local-cache`
disables uploads. A local disk hit skips execution and never uploads the cached pass.
Without a token, private repositories skip the lookup. Public repositories read
anonymously on `https://kixel.quest` or a loopback `quest cache serve` without
`--read-token-file`. Any server started with `--read-token-file` requires a token
for all reads, including public repositories. Give a write token only to
accounts that never run unreviewed code. Only the configured server gets its
token. A presigned Kixel Quest storage URL gets none.
`QUEST_TASK_CACHE_FALLBACK_URL`, such as `https://kixel.quest`, is looked up
read-only for what the first server misses, and its hits are not copied back.
It accepts only `https://kixel.quest` or a loopback `quest cache serve` without
`--read-token-file`, which gets no token. Other fallback URLs are rejected
because a non-loopback `quest cache serve` requires authentication. Over plain HTTP,
name the loopback server `127.0.0.1` or `[::1]`, not `localhost`, in either variable.

Instead of the variables, a host can keep these settings in
`$XDG_CONFIG_HOME/quest/task-cache.json` (`~/.config/quest/task-cache.json`),
readable only by its owner (`chmod 600`):

```json
{
	"url": "http://100.64.0.7:8080",
	"fallback_url": "https://kixel.quest",
	"read_token": "...",
	"write_token": "..."
}
```

Only `url` is required. Each run rereads the file, so replacing it atomically
rotates tokens without restarting runners. Any non-empty
`QUEST_TASK_CACHE_URL`, `QUEST_TASK_CACHE_FALLBACK_URL`,
`QUEST_TASK_CACHE_URL_TOKEN`, or `QUEST_TASK_CACHE_URL_WRITE_TOKEN` makes the
environment the only source and the file is ignored, so a read-only setup
never picks up the file's write token. `QUEST_TASK_CACHE_TOKEN` and Actions
OIDC stay in the environment. Mount the config directory, not the file, into
a container, so a replaced file shows on the next run.

Plain HTTP does not authenticate the server: while it is down, another local
account could bind its port and collect the token. A privileged port prevents
this on Linux but not on macOS, where any account may bind one, so there serve
loopback only on hosts whose accounts you trust. Keep the cache host in
`NO_PROXY`, or a configured HTTP proxy receives its requests and token.

Protected GitHub Actions pushes and schedules on `main`, `nightly`, and
`stable`, and protected pushes to `quest-queue/<main|nightly|stable>/candidate`,
publish valid new passes for their checked-out commit when the
repository opts in with `[repo] task_cache` and the caller grants
`id-token: write`. A cache server that refuses a request (HTTP `4xx` other
than a miss or `429`) or names a download outside its storage stops the run. One that
does not answer (transport error, timeout, or HTTP `429` or `5xx`) logs one skip line
and is skipped for the rest of the run: lookups fall back to
`QUEST_TASK_CACHE_FALLBACK_URL` or miss, and passes still land on disk. A
public repository whose owner Kixel Quest does not serve (as on a fork)
likewise logs one skip line, misses remotely, and uploads nothing. Use
`--no-remote-cache` offline to keep disk caching, or `--no-cache` to bypass
all caches. A host's merge queue keeps its passes under its runner's own user,
and runs `--no-local-cache` (remote reads only) or `--no-cache` when that user
also runs code no one reviewed.

## Publish to the Nix cache

List each task shell in `[repo] cache` to publish it, for example
`cache = ["devShells.default", "devShells.js", "devShells.lint"]`.
`quest cache push` builds the flake outputs `[repo] cache` lists, each named
without its system (`devShells.default` builds
`devShells.<system>.default`, through `nix develop --profile` so the closure
holds everything the dev shell needs), and publishes every path of their
closures that `nix.kixel.quest` lacks. Up to four outputs build at once, and
the first failure stops the rest. It holds no storage key and no signing
key: each request carries the job's GitHub Actions OIDC token for the audience
`kixel.quest` (without one, the push fails before building), each NAR goes straight to storage through a URL Kixel Quest
presigns, and Kixel Quest signs each narinfo.

Given store paths instead (`quest cache push /nix/store/...`), it builds
nothing and publishes their closures: outputs the job built itself, such as
with `--override-input` or from a flake outside the repository root, which
`[repo] cache` cannot name. The job keeps each one rooted until the push ends.

Once the push succeeds, it prints each output store path it built or was given
to stdout, one per line, including those the cache already held, so a job can
read them back from the cache. Progress goes to stderr.

Run the job from the repository's `.github/workflows/nix-cache.yml`, either by
calling Quest's
[reusable workflow](github-actions.md#publish-to-the-nix-cache) or directly, as
below. The cache checks that the run started in that file at the run's ref, and
that the job is defined there or in the reusable workflow.

```yaml
jobs:
  cache:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # the OIDC token quest cache push authenticates with
    steps:
      - uses: actions/checkout@<sha>
      - uses: kixel-ai/quest/.github/actions/setup-nix@<sha>
      - run: nix run github:kixel-ai/quest/<sha> -- cache push
```

Kixel Quest picks the cache from the token, and refuses every other run:

- a public repository's protected `main` or `stable` run writes the CI cache,
  which drops a path 30 days after its last upload, so each push also copies
  every path it reused onto itself when its NAR or narinfo is over 7 days old,
  keeping each one at least another 23 days, and fails if the cache no longer
  holds one;
- its protected tag run writes the release cache, which keeps every path,
  uploading each one the release lacks even when the CI cache holds it, for a
  `v*` tag or another tag whose rulesets let only admins, maintainers, or Apps
  create or move it;
- a private repository's run writes only the private cache.

Quest retries requests to Kixel Quest on `500` or `503` and uploads to R2 on
`429`, `500` or `503`. It retries twice at most, after one and five seconds.
Other failures stop the push immediately.

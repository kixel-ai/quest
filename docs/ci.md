# Run CI tests and development tasks from quest.toml

A repository declares its CI tests, the setup steps they need, and its caching
in a root `quest.toml`, and `quest test` runs the tests a change affects, in
place of a dispatch script of its own. Interactive development recipes use
`[tasks.*]` and `quest run`.

```toml
[repo]
merge = "main"                    # the branch PRs merge into; main unless set
stable = "stable"                 # the branch main promotes into and releases publish from; stable unless set
cache = ["devShells.default", "devShells.rust"]  # outputs `quest cache push` publishes
task_cache = "public"             # optional: "public" or "private" to opt into Kixel Quest's remote task cache
invalidate_all = ["package.json"] # a change here runs every task, and every digest reads it
shell = ["nix/", "bun.lock"]      # files the dev shell reads; a change here selects every Nix task
shell_env_cache = true            # set false if a custom shellHook reads untracked local files outside drvPath
ci = true                         # set false to strip CI from every task that sets no ci of its own
auto_merge = true                 # set false so every PR into this branch waits for a person to pick it
decisions = "maintainer"          # set "orchestrator" on low-blast-radius non-prod repos so coordinators decide waits, stalls, breaking/migration, and non-trust-boundary Ask first gates directly
platforms = ["linux/aarch64", "linux/x86_64", "macos/aarch64"]  # what a task that names none targets
primary = "linux/aarch64"         # the platform the portable gate runs on; this unless set
include = ["rs/quest.toml"]       # additional tasks, tests and setup steps
toolchain = "nix"                 # what pins the tools of a task that does not say: nix, mise, or host; nix unless set

[tests.lint]
dev_shell = "rust"
tier = "pr"                       # pr, gate, nightly, release-gate, or weekly
phase = "fast"                    # a pr or gate run finishes fast tests first; main unless set
tags = ["check"]                  # optional labels for quest test --tag
run = "cargo clippy --locked"     # a Bash script, run from the repository root
paths = ["rs/", "Cargo.*"]        # run when a change touches one; any change when unset

[tests.test]
tier = "gate"
run = 'cargo nextest run --profile ci $QUEST_CARGO_PACKAGES'
after = ["codegen"]               # starts once codegen passes, and pulls it in
paths = ["rs/", "Cargo.*"]
exclude = ["rs/**/*.md"]          # never selects the task
inputs = ["test/vectors/"]        # read outside paths, so selects it too
caches = ["mbx"]                  # shared build caches a runner provisions
os = ["linux", "macos"]           # see Platforms; or arch = [...], or platforms = [...]
capabilities = ["kvm"]            # what a dispatcher routes the task's host on
environment = { RUST_BACKTRACE = "1" }
pass = ["GITHUB_STEP_SUMMARY"]    # the caller's, which a cached task also gets
ci = false                        # never gets CI, so hosts and CI runners share its passes
cpu_features = true               # key passes on this host's CPU instruction-set features too
dev_shell = "rust"                # use devShells.<system>.rust (default: "default")
workspace = "cargo"               # cache the selected Cargo batch; or "js"
exclude_units = ["*-fuzz"]        # crates or packages it never runs
cache = true                      # reuse a pass for the same inputs: true, false, "local", or "remote"; see caching.md
junit = "target/nextest/ci/junit.xml"

[tests.test.unit_inputs]
parser = ["fixtures/parser/*.json"]  # read by parser and crates that depend on it

[tests.windows]
tier = "nightly"
run = "cargo build --target x86_64-pc-windows-msvc"
nix = false                       # runs on the host's own tools
os = ["windows"]

[tests.soak]
tier = "nightly"
run = "cargo soak"
release_gate = false              # signal only: runs nightly, never holds a release

# Runs uncached when a selected test needs it to execute, or --only requests it.
[setup.codegen]
dev_shell = "rust"
run = "cargo run -p codegen"      # writes files the tests after it read
inputs = ["schema/"]              # a change here reaches only those tests
```

```sh
quest test                                 # this host's pr tests the branch affects
quest test --tier gate --fail-fast         # the merge gate
quest test --tier gate --no-phases         # start main-phase tests without waiting for fast ones
quest test --tier nightly --all            # every nightly test for this host
quest test --only test                     # one test, whatever its tier
quest test --only test --all               # every unit of a workspace test
quest test --only test --unit parser --unit cli  # exactly these two crates
quest test --all --unit test:parser        # every pr test, with one of them narrowed to one crate
quest test --only test --env test:NEXTEST_PROFILE=ci   # a variable for one task alone
quest test --tier gate --skip e2e          # the affected gate tests but one
quest test --only test --units-empty       # an empty selection from a change router
quest test --tier gate --tag check         # the affected gate tests tagged check
quest test --no-cache                      # run every test, taking no cached pass
quest test --no-remote-cache               # use only this user's disk cache
quest test --no-local-cache                # use only remote cache reads
quest test --tier gate --json --os linux --os macos   # a runner's matrix, on every architecture
quest test --json --platform linux/armv7  # what one platform runs, and what it needs from others
quest test --explain-key test --all        # a hash of each part of its cache key
```

## Run interactive tasks

`quest run` lists the built-in shorthands and every `[tasks.*]`, `[tests.*]`, and
`[setup.*]` entry. A task name runs its `after` prerequisites first and forwards
all remaining arguments to the task script as `"$@"`. Use `desc` to describe a
task in the listing. A `[tasks.*]` script inherits the terminal by default.
Set `interactive = false` to use the test runner. Naming a workspace test
directly runs every unit, even when the diff affects only one.

```sh
quest run
quest run install
quest run fast -- packages/cli/src/main.ts
quest run test
quest run --json
quest schema run
```

The built-in `check`, `test`, and `gate` names run the corresponding gate-tier
selection. `fix` and `fmt` invoke `quest fmt`. An explicit `[tasks.check]` or
other task entry takes precedence over a shorthand with the same name. On
Windows, where no Nix test runs, `check`, `test`, and `gate` run the nightly
tests instead when no gate-tier test targets the host.

A Nix task needs `nix` on `PATH`, or a shell that already holds its tools:
`quest run` fails rather than run it on the host's own. An interactive one
reuses the shell environment [`quest test` captured](caching.md#cached-passes),
except under `[repo] shell_env_cache = false`. Set that if the shell hook acts
on the checkout, such as by installing dependencies, or reads the caller's
variables, since reuse skips the hook.

Repositories can opt into portable language checks with explicit `[recipes]`
values. `lint`, `rust`, `ts`, and `python` accept `true`, `false`, or a table
with platform, tier, shell, and per-check overrides. Recipe entries expand into
ordinary read-only tests, so `quest test --json` and `quest run` show them.
Declare a test of the same name to replace one generated check.

```toml
[recipes]
lint = { quest_check = false }
rust = { doc = false }
ts = { platforms = ["linux/x86_64", "windows/x86_64"] }
```

The lint recipe checks formatting with `quest fmt --check`. The default
`treefmt` then runs in a temporary Git worktree, while a `[fmt]` script gets
`--check` as an argument and must write nothing itself. When the repository has
a quest tree, it also generates an uncached `quest-check` test unless
`quest_check = false`. Rust includes `cargo doc` by default and passes
`-D warnings` to Clippy.

Only a recipe that names Windows in `platforms` or `os`, or that has no other
platform in a repository targeting only Windows, generates Windows tests. The
example creates `tsc` for Linux and `windows-tsc` for Windows. Windows variants
default to the nightly tier and use host tools in place of Nix. An explicit
recipe tier applies to both variants. Formatting is checked on Windows only
when a `[fmt]` that runs there without Nix is declared.

## Selecting tests

By default `quest test` diffs the working tree, untracked files included, against the
merge base of `HEAD` and a base ref: `--base`, else [the first one found
offline](#changed-paths). A changed path selects a test when it matches one of
its `paths`, `inputs`, or `unit_inputs`, each a path from the root where `*` and `?` stay within
one segment, a whole `**` segment spans any number, and a matched directory
covers everything under it, and none of its `exclude` patterns. A changed path can also select tests that
depend on an affected test or setup step through `after`, as long as it
survives the exclusions of each one along the chain in the selected tier and
platform. With `paths = []`, inputs and affected producers can still select
a test. `--only` selects the named tests or setup steps and their
prerequisites, though the change still picks a workspace task's units. A test
can declare `tags`, a non-empty list of distinct labels. Setup steps cannot.
`--tag` filters the selection (including `--only`) to tests matching any
requested tag, then adds their prerequisites even if untagged. Repeat
`--tag` to match more labels. Each tag must appear on at least one test in
`quest.toml` or the command fails. `--skip` leaves a named test or setup step
out, with `--json` too. The command fails if `--only` also names it, or if
another selected task runs after it. A change to `quest.toml`'s
`[repo]` table, other than its `include`, or to a path `invalidate_all` matches, selects every test of the
tier, as does any change to `quest.toml` when the base has no valid one. A change to a `[tests.<name>]`
or `[setup.<name>]` table selects that task and those that run after it, whatever their
exclusions, and a comment or `[fmt]` or `[land]` edit only the tests whose paths match
`quest.toml`. An edit to an included manifest selects only the tasks it declares
and those that run after them. Included manifests never match task input or
workspace patterns, even an explicit `**/quest.toml`. A change to `flake.nix`, `flake.lock`, or
a path `[repo] shell` matches selects every Nix test and tests that depend
on Nix tasks. Only tasks whose own paths or inputs match the change read its
bytes. The rest name the dev shell by its derivation, so a change that leaves
the shell alone takes their cached passes. So `[repo] shell` suits files the
flake evaluates, whose effect reaches the derivation; a file the shell's hook
reads as it runs belongs in `invalidate_all` or the tasks' `inputs`. `--all` skips the diff. A run of `pr`,
`gate`, `nightly`, or `release-gate` also runs the tiers before it, so the gate
repeats the PR's checks and a nightly on macOS runs the Linux gate's tests
there. `weekly` stands alone: `--tier weekly` runs only weekly tests, and no
other tier's run includes them, so a weekly suite never holds a release. A
weekly test runs `after` only other weekly tests and setup steps.

When a change router already knows the crates or packages to test, repeat
`--unit <name>` to select that exact set without a diff. Each name must belong
to every selected workspace task and pass its `exclude_units` filter.
Duplicates count once. Use `--only` to target specific tasks if the tier
also includes non-workspace tests. Prerequisites still run in full when needed,
so don't also name them with `--only`. For an empty set, pass `--units-empty`
with the same workspace targets. Quest validates the targets, then exits
successfully with `no unit to run`, skipping prerequisites too.
Neither form combines with `--all`, `--base` or `--json`.

To narrow some tasks of a larger run, repeat `--unit <task>:<name>`. Each named
task runs exactly its units, and every other task keeps its usual selection by
diff or `--all`, so one invocation can own every setup step:

```sh
quest test --only rs --only app --unit rs:ops --env rs:NEXTEST_PROFILE=ops
```

The run must already select the task, so name it with `--only` when the change
may not reach it. It must be a workspace task that no other selected task runs
after. This form combines with `--base` and `--all`, but not with a bare
`--unit <name>`, `--units-empty`, or `--json`.

`--env <task>:<NAME>=<VALUE>` sets a variable over that task's `environment`
for this run, following the same rules. Only that task's process and cache key
see it, plus the keys of tasks that run after it, while a variable
exported to `quest test` can reach every task. A task the run doesn't select
ignores its variables. `cargo metadata`, which tasks share, doesn't see them
either. The value is visible in the host's process list, so pass credentials
through `pass` instead.

On a workspace task, `unit_inputs` maps exact member names to extra
repository-relative patterns. A matching file selects that unit and its
dependents and enters their cache digests, subject to `exclude`. Keep shared
inputs in `inputs`. Quest checks the names when it loads the workspace.
For example, a docs build may read libraries through a tool's dev-dependencies,
which the default JS dependency traversal skips. Declare the sources it reads
to include both those files and their owning packages' runtime resolutions
from `bun.lock` in the docs package's digest.

```toml
[tests.build.unit_inputs]
"@site/docs" = ["packages/lib-*/src/"]
```

Include every source tree the build reads, even a library's own workspace
dependencies. If the tool also uses dev-dependencies whose versions affect
the build, add `"bun.lock"` to this list. Any lockfile change will then
invalidate the docs package and its dependents.

A `nightly` test that sets `release_gate = false` gives signal only: a
nightly run runs it, but a `release-gate` run skips it, so its failure never
holds a release. Only a nightly test takes the key, and no test that gates a
release may run `after` such a test, directly or through others, since a
release-gate run would pull it back in.

A `[setup.<name>]` step, such as code generation or a dependency install, is a
prerequisite rather than a verification: it takes no `tier`, `paths`, or
`cache`. It runs when a selected test that depends on it needs to execute,
or when `--only` requests it or a setup step that depends on it. These
dependencies can be direct or through other tasks. Its `inputs`, less its
`exclude` patterns, select and key only the tests after it. A setup step runs
after only other setup steps. Tests and setup steps share one name space, so
each `after` entry names one. On this page, a task is either.

Tests and setup steps can set `dev_shell = "rust"` to run in
`devShells.<system>.rust`. Use a single attribute name starting with a letter
or `_`, followed by letters, digits, `_` or `-`. Omit it for the default
`nix develop` shell. A missing named shell fails the run. Tasks with
`nix = false` cannot set `dev_shell`.

Each task's digest includes its own shell derivation and the digests of its
`after` prerequisites. A Rust upgrade can therefore leave a JS pass intact
unless that task also depends on a step using the Rust shell. `[repo] shell`
still selects every Nix task when the flake's inputs change.

Each task runs as if through [`quest gate`](gate.md), inside `quest test`'s own process,
so independent tasks start together and wait only for the host's room. A run
asks for room for one task at a time: first `fast` tests and JS packages of at
most 16 test files, which take seconds, then larger JS packages from the most test files
down, then the rest as declared. A `fast` test or a small JavaScript suite with at most
16 test files reserves 1 GiB instead of a full command's memory. Cargo workspace tasks
and tasks using the `mbx` cache keep the full reservation. "started" and a task's
seconds count from its admission.

Each task gets `QUEST_WORKERS`, its weighted share of the host's workers beside the tasks
running and ready as it starts, from 1 to the CPU count. JS packages share by their number of
test files, and any other task counts as four. Pass it to the test runner, such as
`bun test --parallel=$QUEST_WORKERS`, so concurrent suites do not each start a
worker per CPU. It never enters a digest. A caller's own `QUEST_WORKERS` replaces
the CPU count for the whole run, and a task's `environment` can pin its own.

The effective toolchain determines the task's tools. A task with
`toolchain = "host"` (or `nix = false`) runs on the host's own tools. A task
with `toolchain = "mise"` runs with the versions in the repository's
`mise.toml` and `mise.lock`. A Nix task needs the repository's `flake.nix`, a
regular file, and runs in the task's selected shell. An uncached task runs directly when `quest test` is already inside
that shell, or inside one that holds all of it, such as a default shell with every
task's tools. Otherwise it uses the environment [the cache](caching.md#cached-passes)
captured for that shell over the caller's whole environment, even when no
task in it is cached. When there is no reusable capture, including with `--no-cache`, each such task starts
its own `nix develop --command`. The shell names the checkout by setting
`QUEST_DEV_SHELL` to its root, as [`quest.lib.mkFlake`'s](nix.md) does, and
`quest test` checks that it holds every variable `nix derivation show` gives for
the task's `dev_shell` (all but its name and outputs), where it may list more packages and run
more in its hook. Each of the task shell's tools must still come first among the
entered shell's own packages. Other `PATH` entries are not compared. It reuses
[the cache's](caching.md#cached-passes) evaluation of it or makes one. Without `nix` on
`PATH`, the variable alone counts, as a task can set it to run host tools. A shell without
`QUEST_DEV_SHELL`, or another flake's, such as `nix develop ../other` run from
the repository, or one entered before a toolchain change, is not inside it either. A task [the cache](caching.md#cached-passes) keys runs in the dev shell's captured
environment instead. Each task gets `QUEST_TIER`, `QUEST_PLATFORM` (the `<os>/<arch>` it runs as), `QUEST_BASE` (the merge base,
only when diffing), and its `environment`, exported inside the dev shell, and every line
it prints is prefixed with its name. When `MBX_CARGO_SHIM_DIR` is set, as
[Quest's setup-mbx action](github-actions.md#shared-github-actions) sets it, a task in the dev
shell runs with that directory back in front of the shell's tools, so mbx's
Cargo shim, not the shell's Cargo, builds.

A failed task skips the tasks that run after it, while independent ones finish;
`--fail-fast` stops them too.

For [generated-file recovery](merge-queue.md#regenerated-files), the base
commit's `[land.generated]` can set `on_failure_units = ["check-hashes"]`.
Use distinct, non-empty names as reported in `quest: <unit> failed`, including
the full `task:member` name for workspace units. Failed checks trigger
regeneration only if the queue finds at least one failing unit and every
reported unit is listed. An omitted or empty list allows regeneration only
for conflicts confined to the declared paths.

A `pr` or `gate` run runs in two phases: the tests that set `phase = "fast"`,
such as format, lint, and type checks, and the setup steps they run after,
finish before any other task starts, and once one of them fails, the run starts
no other task. So a typo fails a run in seconds instead of beside minutes of
builds it would throw away. A fast test runs `after` only setup steps and other
fast tests. The phases only order tasks: neither adds to any digest, so a cached
fast pass starts the rest at once. `--no-phases` starts every task together, as
`nightly`, `release-gate`, and `weekly` runs always do, so a format failure never
costs a nightly or release its other signal. A task that passes must write each `junit` and
`metrics` file it declares; a file left from an earlier run is deleted before
the task starts, and two tasks may declare the same file, compared without
case, only when one runs after the other. `quest.toml` and each manifest it
includes must be a regular file, not a symlink. `--report <dir>` copies them to `<dir>/<task>/junit.xml` and
`<dir>/<task>/metrics.json` for [`quest ci post`](github-actions.md#post-ci-results); `<dir>`
must not exist yet.

Each report must pass Kixel Quest's reader, which refuses a malformed one along
with the whole run it came in: UTF-8 JUnit XML whose root is `testsuites` or
`testsuite`, with no DTD and a named `testcase` only inside a `testsuite`, and
a `metrics.json` of `units`, each measure's unit, and a non-empty list of
`samples` in the [Bencher Metric Format](https://bencher.dev/docs/reference/bencher-metric-format/),
each with an optional full `commit` ID. A malformed report is named, left out
of `--report`, and fails the run once its tasks finish, while its task still
passes, so the tasks after it run; that pass is not cached.

A terminal JUnit failure or error fails the task even if it exits 0. The run
names the failed testcases and keeps the valid report under `--report`.
Failures from retries that eventually passed do not fail the task.

## Pin tools with mise

Set `[repo] toolchain = "mise"` or `toolchain = "mise"` on a task to run it with the versions in the repository's
`mise.toml` and `mise.lock`. Use `toolchain = "host"` (or `nix = false`) only for tasks that intentionally use the
host's own tools. Mise tasks run on every supported operating system and reuse passes keyed by the two files, on the
host that recorded them unless the task sets [`cache = "remote"`](caching.md#cached-passes).

Before a run, Quest installs what the lock names, one process at a time for each mise data directory. mise then reads
only those two files: no other configuration, and no version file such as `.node-version`. `quest check` and every run
refuse what would let a tool depend on more than they pin:

- a `mise.toml` table besides `min_version`, `settings`, `tasks`, `tool_alias`, and `tools`
- a setting that does more than shape how mise downloads, verifies, or prints, such as `experimental` or `jobs`
- a template, which can read variables and run commands, in `settings`, `tool_alias`, or `tools`
- a tool's `postinstall` or `virtualenv` option, or one taken from the host with `system` or `path:`
- a backend whose downloads `mise.lock` holds no checksum for, such as `npm:`, `cargo:`, or `pipx:`, even behind a bare
  name: `mise.lock` lists each tool's `backend`. Rust is allowed, since rustup verifies what it downloads.

Install such a tool in a `[setup.*]` step instead.

## Platforms

A task targets each platform, an `<os>/<arch>` pair, that `platforms` lists:
`linux/aarch64`, `linux/x86_64`, `linux/armv7`, `macos/aarch64`,
`windows/x86_64`, or `windows/aarch64`. Or it sets `os`, `arch` (`aarch64`,
`x86_64`, or `armv7`), or both, for every supported pair they form. A table
can't mix the two forms, and naming both `os` and `arch` fails on a pair that is
not supported, such as `macos/armv7`. Setting even one of `os` or `arch`
replaces the repository's platform list. A task that sets none takes
`[repo]`'s, and without those every platform but `linux/armv7`, which few hosts
execute, so nothing targets it unasked. A task that runs in Nix leaves out the
Windows platforms it inherits.

`[repo] primary` must be one of the repository's platforms. If you exclude
the default `linux/aarch64`, set `primary` to a platform you include.

`quest test` runs the tasks of one platform, this host's. `--platform
linux/armv7` runs that one's instead, on 64-bit Arm Linux whose CPU and kernel
execute 32-bit programs, which `setarch linux32 true` must confirm. Those
tasks still use the 64-bit `quest` and the `aarch64-linux` dev shell, so a task
that builds for more than one platform picks its target from `QUEST_PLATFORM`.
Their passes are cached apart from the host's own, and only on that host.

A task can run after one on another platform when that one declares `outputs`,
the files and directories it leaves, as path patterns:

```toml
[tests.build-armv7]
tier = "gate"
platforms = ["linux/aarch64"]     # a fast cross-compile
run = "cargo test --no-run --target armv7-unknown-linux-gnueabihf"
outputs = ["target/armv7-unknown-linux-gnueabihf/debug/deps/"]

[tests.armv7]
tier = "gate"
platforms = ["linux/armv7"]       # run natively
run = "ci/run-armv7.sh"
after = ["build-armv7"]
```

`quest test` never runs the other platform's task or copies its files. Each
output must already be in the working tree, or the run fails before starting
anything, so whoever dispatches the tasks carries them over. No digest names
such files, so the task that reads them is never cached, nor is one that
declares `outputs`, since a reused pass would not write them. A workspace task
that declares `outputs` runs every unit unless `--unit` narrows it.

`--json` prints the picked tasks without running them, evaluating Nix, or
asking Cargo, so a CI runner can plan its legs from the diff and the manifest
alone before installing a toolchain. It accepts any platform: repeat
`--platform`, or `--os` and `--arch`, which keep every platform matching both.
Its JSON is one entry per task and platform (`tier` is null for a setup step),
under `include` for a GitHub Actions matrix, whose fields
`quest schema test` prints. `primary` marks the entries on `[repo]
primary`, and `scoped` those of a task whose own table names its platforms, so
a dispatcher can run portable tasks on the primary platform alone. What a task runs after is planned on the same platform, or if it
doesn't run there, on the primary platform, or else on its first, even when
the query didn't ask for that platform:

```json
{"include":[{"task":"build-armv7","os":"linux","arch":"aarch64","platform":"linux/aarch64","primary":true,"scoped":true,"tier":"gate","tags":[],"after":[],"toolchain":"nix","capabilities":[],"caches":[],"outputs":["target/armv7-unknown-linux-gnueabihf/debug/deps/"]},{"task":"armv7","os":"linux","arch":"armv7","platform":"linux/armv7","primary":false,"scoped":true,"tier":"gate","tags":[],"after":["build-armv7"],"toolchain":"nix","capabilities":[],"caches":[],"outputs":[]}]}
```

## Included manifests

`[repo] include` lists paths to other files named `quest.toml` under the
repository root. They can hold `[tasks.*]`, `[tests.*]` and `[setup.*]`
tables. Paths and commands still resolve from the repository root.

Each included `[tasks.*]` name starts with all directories in its path,
separated by colons. Run `[tasks.dev]` in `a/ci/quest.toml` with
`quest run a:ci:dev`. A local `after = ["build"]` resolves to `a:ci:build`
if that file declares `[tasks.build]`. Use the full name from another
file. Tests and setup steps keep their repository-wide names.

## Validation

`quest check` validates `quest.toml` beside the quest tree: every key and
value, that each `after` names a test a run of the task's tier includes (the
same or an earlier tier, or for a weekly test another weekly one) or a setup
step that runs on every platform the task does or declares `outputs`, without a cycle, that no
release-gating test runs after a `release_gate = false` one, and any root `flake.nix` it needs, as below.
`@kixel-ai/quest-core/manifest` exports the parsers, `loadQuestManifest`, which
reads included manifests through a callback, and `parseQuestManifest`, for one
file's text, with no Node or Nix dependency, so a service such as Kixel Quest can validate a
manifest straight from a git tree. `quest check --no-stubs` skips this check.

`quest check` and `quest pr land` ask for Nix only where `quest.toml` declares a
feature that uses it:

| `quest.toml` declares | Root `flake.nix` | Kixel Quest's binary cache in `nixConfig` |
| --- | --- | --- |
| Only host or mise tasks, or settings such as `[repo] auto_merge` | Not needed | Not needed |
| A Nix task or a `[fmt]` using Nix, or `[repo] shell` | Required | Only with `[repo] task_cache` |
| `[repo] cache` | Required | Required |

A required `flake.nix` must be a regular file. Where the binary cache is
required, `nixConfig` must substitute from it and trust the key that signs it,
as below. Nix reads `nixConfig` only from the
top of `flake.nix`, and asks before using it unless the user trusts flake
configuration (`accept-flake-config = true`). A `substituters` or
`trusted-public-keys` setting replaces what its `extra-` form adds, so when
`nixConfig` sets one, the cache or key must be listed there:

```nix
nixConfig = {
  extra-substituters = [ "https://nix.kixel.quest" ];
  extra-trusted-public-keys = [ "nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=" ];
};
```

## Changed paths

`quest changed` prints the paths `quest test` picks tasks from, for a script that
scopes its own work to a change, replacing a copied `sh/changed.sh`:

```sh
quest changed                       # paths changed since the merge base, one per line
quest changed origin/release        # against another base
quest changed -z | xargs -0 wc -l   # NUL-terminated, for a path holding a newline
quest changed --base                # only the base ref, resolved or not
quest changed --merge-base          # only the merge base's commit SHA
quest changed --offline             # without the open PR lookup
```

Paths are sorted, relative to the repository's root, and include deleted files,
both sides of a rename, and untracked files Git does not ignore. The base and
count go to stderr. It exits 1 when `HEAD` and the base share no merge base, as
in a shallow clone. It needs no `quest.toml`.

Both commands diff against the first of these, where an empty value counts as none:

1. The base given: `[base]` for `quest changed`, `--base` for `quest test`.
2. `$QUEST_LAND_BASE`, for a landing or CI job that knows its exact base commit.
3. `origin/$GITHUB_BASE_REF`, which GitHub Actions sets on a pull request.
4. `quest changed` only: the base of the branch's open PR, else that of the PR
   whose head the branch tracks under another name. It asks `gh`, for at most 3
   seconds each, and says so on stderr when `gh` fails. `--offline`, or no `gh`
   on `PATH`, skips it. A PR from `main`, `stable`, or `release`, such as a
   promotion, never counts.
5. The branch's upstream, when that is a `main`, `stable`, or `release` branch.
6. `origin/` and `quest.toml`'s `[repo] merge`, or `origin/main` without a `quest.toml`.

`quest test` never asks GitHub, so on a branch stacked on another PR, pass the
base: `quest test --base "$(quest changed --base)"`.

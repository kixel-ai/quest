# `quest run` without a host fallback, and mise passes local by default

Status: Current

Supersedes:

- [Direct fleet CI execution, native multi-platform hardware, `quest run`, and `mise` Windows toolchains](2026-12-25-fleet-ci-and-quest-run.md), only its non-Nix host fallback on Unix and its remote-by-default `mise` passes

## Record

Decided 2026-12-27 (maintainer, `/quest-plan` of the December 27 audit of [#2769](https://github.com/kixel-ai/quest/pull/2769), [#2689](https://github.com/kixel-ai/quest/pull/2689), [#2807](https://github.com/kixel-ai/quest/pull/2807), and [#2687](https://github.com/kixel-ai/quest/pull/2687)):

- **No host fallback on Unix:** ✅ `quest run` fails when a Nix task has no Nix, instead of claiming the host is the dev shell and skipping tasks by name. Only Windows, where no Nix test runs, stands nightly tests in for the gate (rejected: keeping `hostFallback`, which ran the gate on unpinned tools and hid this repository's `package-*` tasks from every other one).
- **Passes name where they are reused:** ✅ Extend `cache` to `"local" | "remote" | true | false`. A `mise` task defaults to `"local"`, since the host's other tools stay on its `PATH` unpinned, and a Nix task to `"remote"`. `cache = "remote"` opts a self-contained `mise` task into the remote cache (rejected: `mise` passes remote by default; a separate `remote_cache` key; local-only with no opt-in).
- **`quest fmt --check` isolates only treefmt:** ✅ Run the default `treefmt`, which has no `--check` and writes files even under `--fail-on-change`, in a detached worktree, and pass `--check` straight to a `[fmt]` script (rejected: dropping `--check` for `treefmt`; isolating `[fmt]` without the `node_modules/` or `target/` its formatter needs).

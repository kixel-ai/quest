# [M] Quest pin bumps

## Goal

Within the hour of each quest release, every repository the Kixel Quest App is installed on whose `flake.lock` locks quest through exactly one root input gets a bump PR to that release, and the merge queue lands it with no tap once its checks pass.
A bump whose `quest check --fix` leaves a finding stays a draft, its findings under `## Waiting` for the maintainer, and never enters the queue.
Once a repository's bumps come from here, its `quest land watch` retires.

## Plan

Decided 2026-11-12 (maintainer, `/quest-plan` in kixel-ai/quest, [kixel-ai/quest#688](https://github.com/kixel-ai/quest/pull/688)): quest pin bumps land without a click once their `quest check` passes, and the repositories are every one the bot is installed on whose `flake.lock` locks quest through exactly one root input, other than quest itself.
Decided 2026-11-14 (maintainer, `/quest-run`, the earlier change): ✅ the bump runs as a host job (rejected: a library call the queue makes in the Worker, which can run only the `quest` it was built with, never the release's `quest init` and `quest check --fix`, and cannot lock a flake input without reimplementing Nix's NAR hash; dropping this quest).

- Port `packages/cli/src/land-bump.ts` from kixel-ai/quest, which the watcher's bump pass runs today, including its release keying from `quest/m0/pin-bumps/follow-release.md` there.
- The host computes the bump in a scratch checkout (lock the input to the release's commit, `quest init`, `quest check --fix`) and sends the changed files and any findings to the control plane, which commits them through GitHub's API on the bump branch and opens or updates the PR as the App. No GitHub token reaches the host.
- The control plane writes the PR's `own_pulls` row, kind `quest pin bump`, with the head it pushed, and pokes the base's queue. That row is the only thing that lets a bump land without a pick; a push that changes the head takes it out of the queue.
- Learn of a release from GitHub's `release` webhook on kixel-ai/quest, which the App's manifest does not subscribe to yet.

Tests: with a host, a stub `quest`, and a fake GitHub, a release opens one bump PR per repository that locks quest and none elsewhere; a clean bump gets its `own_pulls` row and lands through the queue; one with findings is a draft with them under `## Waiting` and no row; and a second release updates the open bump rather than opening another.

## Required

- [Hosts](/quest/m1/host.md) - the machine that runs Nix and `quest`

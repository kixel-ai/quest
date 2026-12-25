# [S] Rank quest next --hosts in the order the caller lists them

## Goal

`quest next --hosts` ranks hosts with room in the order the caller lists them (counting both CPU slots and memory when assigning a batch), and `yolo.md` passes only the repository's allowed hosts in placement order, so preferred hosts fill first without Quest storing any host or placement config.

Non-goals: a `fleet.toml` reader, repository or user placement config, or a `--forbid` flag.

## Plan

Decided 2026-12-25 (maintainer, `/quest-import`): ✅ make listed order the preference in `quest next --hosts`, counting CPU slots as well as memory, and update `packages/cli/assets/skills/yolo.md` to pass allowed hosts in order (rejected: a CLI-only change without `yolo.md`; keeping load-first ranking and closing; adding `fleet.toml`, repo or user config, or `--forbid`).

Implementation:

- **Sort (`packages/cli/src/pr/fleet.ts:246-254`, `rankFleet`)**: probe answered, then `ready`, then model `entry`, then `--hosts` order. Drop `agy` quota, load, and memory headroom as sort keys, and the `quota` field `place` returns only for sorting. An `agy` account at 0% still passes its entry over. `load` stays in the output for information.
- **Batch accounting (`packages/cli/src/pr/fleet.ts:259-264`)**: an action assigned to its first host already takes memory and adds to `pending`. Also mark the host not ready once running, queued, and pending work (`COMMAND_CPUS` each) reaches `cpu.budget`. Without load as a sort key, this is what keeps one large host from absorbing a whole batch.
- **Exclusion**: omitting a host, `local` included, from `--hosts` already excludes it. Keep "Quest ships no host list and keeps none" (`docs/pull-requests.md:497`).
- **Docs**: the ranking in `docs/pull-requests.md:494-535` (including "so a batch spreads out"), `quest next --help` (`packages/cli/src/commands/quest.ts:388,400`), and the `rankFleet` doc comment.
- **`packages/cli/assets/skills/yolo.md:9-10`**: the maintainer authorized this edit. First audit transcripts across hosts, as root `AGENTS.md` requires, and record the result in the PR's `## Validation`. Then have coordinators pass only the hosts placement rules allow, in preference order, instead of always starting with `local`, and pick the first ranked host.
- **Tests (`packages/cli/test/next.test.ts:806,876,914`)**: listed order beats load, memory, and `agy` quota; `ready` and `entry` still beat listed order; a batch fills the first host until its CPU slots run out with memory to spare, and until its memory runs out with slots to spare, then moves to the next.

## Waiting

- kixel-ai/quest: https://github.com/kixel-ai/quest/pull/2454 merges (edits packages/cli/src/pr/fleet.ts and packages/cli/assets/skills/yolo.md)

## Closes

- [#2611](https://github.com/kixel-ai/quest/issues/2611)

## Related

- [Cut shipped agent prose by about two thirds and encode its rules in the CLI](/quest/m1/cut-shipped-agent-prose.md) - its PR [#2454](https://github.com/kixel-ai/quest/pull/2454) edits `fleet.ts` and `yolo.md`, and drops the placement sentence from `yolo.md`, which this quest restores by passing allowed hosts in order

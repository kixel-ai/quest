# [S] Retain early exits of queue generators

## Goal

A `[land.generated]` command that finishes during spawn still reports its exit status and drains both output pipes before the queue interprets its result.

## Plan

The [December 12 audit](https://github.com/kixel-ai/quest/pull/1892) found the same Bun race in the [locker](https://github.com/kixel-ai/quest/pull/1348), [reviewer](https://github.com/kixel-ai/quest/pull/1577) and [merge oracle](https://github.com/kixel-ai/quest/pull/1861). The [generator](https://github.com/kixel-ai/quest/pull/1792) landed after the first two fixes. Its `regenerate` function in `packages/cli/src/land-fix.ts` installs a `close` listener after `spawn` returns. No queue hang was confirmed.

- Use `Bun.spawn`'s retained `exited` promise and forward both output streams concurrently. Preserve multicall `argv0`, signal handling and the generator's environment.
- Exercise an already-exited child with output still pending. Verify success, nonzero exit and signal handling, including that a failed generator never publishes a result. Control the ordering in a fixture and run a real short command on macOS.

## Related

- [Split the queue package](/quest/m1/slim-quest/split-and-trim-land.md) - keeps deterministic regeneration and deletes the agent fixer, which is out of scope here

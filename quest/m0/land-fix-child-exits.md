# [M] Retain early child exits in both queue fixer paths

## Goal

`quest land fix` finishes when a generator or fixer exits during spawn, including on macOS. It drains both output pipes before interpreting the result and reports a failed command even when it produced no output.

## Plan

The [December 12 audit](https://github.com/kixel-ai/quest/pull/1892) found the same Bun race in the [locker](https://github.com/kixel-ai/quest/pull/1348), [reviewer](https://github.com/kixel-ai/quest/pull/1577) and [merge oracle](https://github.com/kixel-ai/quest/pull/1861). The [generator](https://github.com/kixel-ai/quest/pull/1792) landed after the first two fixes. Both it and the agent path in `packages/cli/src/land-fix.ts` install a `close` listener after `spawn` returns. No queue hang was confirmed.

- Use the retained exit promise in `program.ts`'s `spawnPiped` for these piped commands. Preserve the generator's multicall `argv0`, signal handling, environment separation and output forwarding. Keep the agent's stdin, plugin refusal and init parsing intact.
- Exercise both paths with an already-exited child whose last output is still pending. Verify success, nonzero exit and signal handling, including that a failed generator never publishes a result. Use a controlled fixture for the ordering and run the real short command on macOS.

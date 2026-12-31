# [S] Pass through quest review and quest check ungated in quest gate

## Goal

Stop `quest gate` from reserving CPUs/memory or waiting in the admission queue when invoked around Quest's own documented non-CPU subcommands (`quest review`, `quest check`, and `quest wait`), passing them through ungated with a stderr notice instead of holding 4-CPU/4-GiB leases or burning admission wait time (1,558 gated `quest check` calls waited 15,120 agent-seconds in one week; 31+ direct gated `quest review` calls in Dec 19–27 plus 16 more in the last 5 days).

Non-goals: restricting or auto-classifying general user/repo workloads (`cargo`, `just`, `bun`, etc.), which stay the agent's call under the November 22 decision in `/quest/m1/mistake-audit.md`.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after cross-host context audit): ✅ have `quest gate` pass `quest review`, `quest check`, and `quest wait` through ungated with a stderr notice when no explicit `--cpus`/`--memory` override is set (rejected: leaving `quest gate` to queue and reserve 4 CPUs / 4 GiB for `quest review` and `quest check`; overriding general workload-gating policy).

- **Detect non-gatable `quest` subcommands in `packages/cli/src/ci/gate.ts`:**
  - Before opening `LeaseLedger`, `MemoryProfile`, or calling `admit()`, inspect `command` via `unwrap()` (`@kixel-ai/quest-core/wrappers`, handling `bun run --silent quest ...`, `env`, etc.) and `questCommand()` to detect `quest review`, `quest check`, and `quest wait`.
  - When matched and neither `options.cpus` nor `options.memory` was explicitly passed, print a one-line stderr notice (`quest gate: running \`quest <subcmd>\` ungated (not CPU-bound)`) and execute the command directly without acquiring a lease, waiting for admission, recording a `MemoryProfile` sample, or logging a gate wait run.
  - Preserve full execution parity on the ungated path: streams, `--tail`, default (55-minute) and explicit `--timeout` deadline (exiting `124`), parent-exit watcher, signal forwarding, descendant cleanup, and exit code parity (respecting `options.run` when called programmatically).
- **Document behavior in `docs/gate.md`:**
  - Add one sentence noting that `quest gate` automatically passes `quest review`, `quest check`, and `quest wait` through ungated unless explicit `--cpus` or `--memory` reservations are supplied.
- **Verification:**
  - Add unit tests in `packages/cli/test/` verifying `quest gate quest review ...`, `quest gate quest check`, `quest gate bun run --silent quest check`, and `quest gate quest wait ...` skip `LeaseLedger` admission, emit the stderr notice, preserve exit status, `--tail`, and `--timeout` (exit `124`) / parent-exit termination, honor explicit `--cpus`/`--memory` overrides if given, and never pass through general commands (`cargo test`, `just gate`, `bun test`).
  - Run `just gate`.

## Related

- [Fix gate/admission memory races, LeaseLedger bugs, and supervise.ts hangs](/quest/m0/ci/fix-gate-admission-ledger-and-supervise-hangs.md) - sibling `gate.ts` reliability work
- [Mistake audit](/quest/m1/mistake-audit.md) - weekly `v_host_gate_runs` tracking and November 22 workload-policy decision

# [S] Add on-demand perf context pack and benchmark hook triggers

## Goal

Ship an on-demand `perf` context pack at `assets/context/perf.md` (`quest context perf`) covering a 7-question benchmark vetting checklist, cheapest-first performance mantras, and the frozen-harness hillclimb loop; register it in `packages/cli/src/context.ts` with lazy `PreToolUse` hook triggers for benchmark paths and commands; reference `quest context perf` from `assets/audits/cost.md` and `assets/audits/ci.md`; keep `README.md` consistent with `quest context --help`; and cover the new pack and hook triggers with unit tests.

Non-goals: modifying `assets/CONTEXT.md` (handled in [Add steering hooks to CONTEXT.md and blast-radius proof rules](/quest/m1/pstack/context-and-blast-radius.md)), adding benchmarking tools to the flake, or changing merge-queue checks.

## Plan

Decided 2026-12-05 (maintainer, `/quest-plan`):

- Delivery of benchmark and perf guidance: ✅ Add `assets/context/perf.md` to `CONTEXT_PACKS` (explicit `quest context perf`, referenced from `CONTEXT.md` and `cost`/`ci` audits) plus lazy hook triggers on benchmark paths and commands (rejected: explicit pack only without hook triggers; fold into `assets/audits/cost.md` only; drop).

This decision authorizes the `AGENTS.md`-gated instruction edits in `assets/context/perf.md`, `assets/audits/cost.md`, and `assets/audits/ci.md`, alongside the code, doc, and test changes in `packages/cli/src/context.ts`, `packages/core/src/core/wrappers.ts`, `README.md`, and `test/`.

Implementation guidance:

- **`assets/context/perf.md`** (keep brief, around 15-20 lines following `quest guide prompting`):
  - **7-question benchmark checklist** (vet every reported speedup, regression, or perf choice): (1) *Why not double?* Name the profiled limiter, not a source guess; a CI or cost regression read only from recorded forge history (which carries timings and cache metrics but no profiles) states that no limiter was profiled instead of naming one. (2) *Was it tuned?* Match production builds, flags, and cache state on both sides except the variable under test (such as cold versus warm cache when measuring caching). (3) *Did it break limits?* Sanity-check against Amdahl's law, cores, and disk/network bandwidth. (4) *Did it error?* Print error counts and verify output correctness. (5) *Does it reproduce?* For controlled benchmarks, run at least 5 alternating A/B trials through `quest gate` and report median and range (gaps inside noise are inconclusive); for CI and cost audits that read recorded forge history (`assets/audits/ci.md`, `assets/audits/cost.md`), compare historical runs instead of rerunning and mark insufficient samples or noisy spreads inconclusive. (6) *Does it matter?* Report microbenchmark impact as a share of the end-to-end path. (7) *Did it even happen?* Confirm lazy work, promises, or JIT dead-code elimination did not skip the timed region.
  - **7 performance mantras** in cheapest-first order (stop once an earlier mantra meets the target): don't do it, don't do it again, do it less, do it later, do it when nobody is looking, do it concurrently, do it cheaper.
  - **Hillclimb loop** for sustained optimization: freeze a repeatable harness emitting the metric, error count, and work count; test one grounded hypothesis per iteration; keep only wins past noise with regression tests green (one commit per accepted win), reverting everything else in full.
- **`packages/cli/src/context.ts`**:
  - Import `assets/context/perf.md` and add `{ name: "perf", ... }` to `CONTEXT_PACKS` in alphabetical order (between `nix` and `pr`).
  - In `packsForPath`, trigger `perf` on benchmark paths (such as `benches/` directories and `*.bench.*` files) without false positives on ordinary source files.
  - In `packsForCommand`, trigger `perf` when `shellCommands` finds `hyperfine`, `perf` (as a command name, not an arbitrary substring), or `cargo bench` (and `flamegraph` / `cargo flamegraph` if clean).
  - Teach `unwrap` in `packages/core/src/core/wrappers.ts` the `taskset` wrapper (options plus the CPU list or mask) so pinned benchmarks such as `taskset -c 2 hyperfine ./bin` resolve to `hyperfine` rather than `taskset`; `unwrap` also feeds the shell rules in `packages/cli/src/rules.ts` (including the gate check) and command naming in `packages/core/src/core/command.ts`, so check `taskset -c N <cmd>` there too.
- **`assets/audits/cost.md` and `assets/audits/ci.md`**: add a brief pointer to `quest context perf` when vetting measured speedups or regressions, repeating checklist item (1)'s history-only rule (state that no limiter was profiled); in `cost.md`, also narrow "Compare like with like (same target, profile, cache state" to matching everything except the variable under test, so it agrees with checklist item (2).
- **`README.md` & tests**: keep `README.md` examples matching `quest context --help`, and add unit tests in `test/hooks.test.ts` (the existing `CONTEXT_PACKS` loop in `test/skills.test.ts` already covers registration) verifying positive benchmark path/command triggers (including pinned `taskset -c 2 hyperfine ./bin`), and negative non-benchmark paths/commands.

## Related

- [Add steering hooks to CONTEXT.md and blast-radius proof rules](/quest/m1/pstack/context-and-blast-radius.md) - points `assets/CONTEXT.md` at `quest context perf`
- [Mistake audit](/quest/m1/mistake-audit.md) - tracks hot-path perf escapes

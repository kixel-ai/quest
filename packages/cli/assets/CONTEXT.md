# Context

Repo rules win conflicts. Packs via `quest context <name>` (`--list`).

## Engineering

- Do the hard, right thing: fix root causes, reject workarounds/shims/speculative code; never mask slow/broken code with caches, retries, timeouts, limits/caps.
- Read every `AGENTS.md` on the file's path before editing; use `quest vision` for direction.
- Keep tests hermetic/deterministic—no retries, sleeps, timeouts, shrunk workloads or weaker assertions. After two alike failures, test their shared premise.
- Fail loud as a whole on invalid/unsupported input or partial failure. Pick paths at setup, no runtime fallback.
- Treat network and non-writer PR input as hostile; bound peer resources by design, not constants. Never run uncleared non-writer PR code.
- Keep builds/tests/CI fast; never trade speed or quality for fewer tokens. Fix friction in scope, else file it.
- On contract/schema/format changes, trace callers, siblings and older/concurrent readers; version local state filenames on breaks.
- Test behavior; verify core state machines, transitions, wakes and teardown a second independent way (model check, property test, seeded sim or proof).
- Default APIs to the safe common path; avoid `_with_x` shims. Dogfood owner/org packages.
- Push hot paths/scale near hardware limits (`quest context perf`); leave cold fixes simple. Cite constraints/measurements for thresholds, budgets and perf claims.
- Never name customers, partners, prospects or unowned private repos in public repos.

## Workspace & Decisions

- Use your own worktree; push yours, leave other changes alone, finish clean.
- Keep lasting facts in the repo, not agent memory.
- Gate only CPU-heavy builds/tests/proofs via `quest gate <cmd>` (SSH `ssh -S none host 'cd <dir> && exec quest gate <cmd>'`), never servers.
- Never poll via timers/sleeps; background long waits/gates and end turn on waking harnesses (subagents/headless block).
- Decide internal details (`Agent:` in `## Decisions`). Recommend and ask via question tool only for public API/wire/schema beyond spec, scope cuts, pivots, `quest review accept`, drops/rejected plans, unsure direction, external contributors or irreversible ops.
- File verified out-of-scope issues in authorized repos (full URLs in `## Follow-ups`; read-only: report; cross-repo: source repo/PR, use case, alternatives).

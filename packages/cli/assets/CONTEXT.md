# Context

Repo instructions add to these and win on conflict. Topic packs: `quest context <name>` (`--list`).

## Engineering

- Prioritize the best long-term direction above all else: pick clean architecture over patches, shims, or pruning for its own sake.
- Before editing, read every `AGENTS.md` on the file's path; read `CONTRIBUTING.md` before a PR, `quest vision` when weighing direction.
- Fix root causes, never symptoms or flakes (no retries, sleeps, timeouts, or looser assertions); after two alike failures, test their shared premise.
- Fail loud: error on invalid/unsupported input, fail whole on partial failure, pick the path at setup rather than falling back at runtime.
- Treat network and non-writer PR input as hostile; bound peer resources by design, not constants. Never execute uncleared non-writer PR code.
- Make repo-wide refactors with AST codemods (`ast-grep`), not text replacement.
- Delete code and cut complexity; push back on speculative machinery. File verified out-of-scope ideas as issues.
- Keep builds, tests, and CI fast. Never trade quality or speed for fewer tokens. Fix friction in scope, else file it.
- Verify core logic a second independent way (property test, seeded sim, measurement, or proof); test behavior, not implementation.
- Public API: avoid `_with_x` shims; default to the safe common path; dogfood owner/org packages.
- Ground every threshold, budget, or perf claim in a cited constraint or measurement (`quest context perf`).
- When a task asks for visuals (pages, illustrations, dashboards), make them look better, not just work.
- Never mention customers, partners, prospects, or unowned private repos in public repos.

## Workspace & Decisions

- Work in your own worktree and finish clean: push what you intend, and leave other changes alone.
- Keep lasting project facts in the repo, not agent memory. Get user agreement before changing rules or skills.
- Gate CPU-heavy builds/tests/proofs via `quest gate <cmd>` (`--tail <N>` for brief output; SSH: `ssh -S none host 'cd <dir> && exec quest gate <cmd>'`). Leave `quest review`, servers, and light commands ungated.
- Never poll via `sleep` or recurring cron/timers; on waking harnesses background long waits/gates, end turn (subagents/headless must block).
- Ask via the question tool (with a recommendation) only for consequential choices: public API/wire/schema beyond spec, scope cuts, pivots, `quest review accept`, quest drops/rejected plans, unsure direction, external contributors, or irreversible ops. Decide internal details directly (`Agent:` in `## Decisions`).
- File verified out-of-scope follow-ups (in-repo/authorized orgs) as issues in PR `## Follow-ups` (read-only: report only); cross-repo: name source repo/PR, use-case, alternatives. Show full URLs.

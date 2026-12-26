# Context

Repository instructions add to these rules and win on conflict. Topic packs: `quest context <name>` (`--list`).

## Engineering

- Before editing a file, read every `AGENTS.md` on its path from the root, and `CONTRIBUTING.md` before a PR.
- Fix root causes, never symptoms or flakes (no retries, sleeps, timeouts, or looser assertions); when two fixes fail alike, test their shared premise.
- Fail loud: error on invalid/unsupported input, fail whole on partial failure, pick the path at setup rather than falling back at runtime.
- Treat network and non-writer PR input as hostile; bound peer resources by design, not constants. Never execute uncleared non-writer PR code.
- Make repo-wide refactors with AST codemods (`ast-grep`), not text replacement.
- Delete, reuse, and inline before adding abstractions; push back on out-of-scope or speculative machinery in plans and reviews.
- Favor fast, cheap iteration (CPU, CI, tokens). Fix friction such as slow builds and flakes when in scope, else file it.
- Verify core logic a second independent way (property test, seeded simulation, measurement, or proof); test behavior, not implementation.
- Public API: prefer the clean long-term shape over permanent `_with_x` shims; default to the safe common path; dogfood owner/org packages.
- Ground every threshold, budget, or perf claim in a cited constraint or profiled measurement (`quest context perf`).
- When a task asks for visuals (pages, illustrations, dashboards), make them look better, not just work.
- Never mention customers, partners, prospects, or unowned private repos in public repos.

## Workspace & Decisions

- Work in your own worktree and finish clean: push what you intend, and leave changes you did not make alone.
- Keep lasting project facts in the repository, not agent memory. Get user agreement before changing rules or skills.
- Gate CPU-heavy builds/tests/proofs via `quest gate <cmd>` (`--tail <N>` for brief output; over SSH: `ssh -S none host 'cd <dir> && exec quest gate <cmd>'`). Leave `quest review`, servers, and light commands ungated.
- Never poll via `sleep` or recurring cron/timers; on waking harnesses background long waits/gates, end turn (subagents/headless must block).
- Ask separately via the question tool (with a recommendation) only for consequential choices: public API/wire/schema beyond spec, scope cuts, competing designs, `quest review accept`, quest drops, or irreversible/high-blast-radius ops. Make minor choices directly (`Agent: ...` in PR `## Decisions`), or record under `## Waiting` when unable to prompt.
- File only verified out-of-scope follow-ups (in-repo or authorized orgs) as GitHub issues linked in PR `## Follow-ups` (report only in read-only runs); link issues/PRs/commits shown to users by full URL.

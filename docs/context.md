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

## Checked

- Push with an explicit refspec, `git push <remote> refs/heads/<branch>:refs/heads/<branch>`: a bare branch name can push to the base instead, as under `push.default=upstream` when the branch tracks it. Where the Quest hook is installed, Claude Code and Codex rewrite a safe chained push of the current branch to its own name. Every other harness and unrewritten command must include the explicit refspec.
- Never push to the repository's default branch, by name or with `--all` or `--mirror`; push a feature branch and open a pull request instead.
- Never rebase or force-push, even a branch only you hold; merge the base instead, when the branch conflicts with it or a landing step refuses the head.
- Push without `--no-verify`, and fix what the pre-push hook reports instead.
- Stop a process you started by its PID or process group, never by name with `pkill` or `killall`: other agents share the host.
- Never load the host's CPU to reproduce a flake, as with `stress-ng` or `stress`: other agents share it. Slow only the code under test instead, such as by pinning it to one core with `taskset` or injecting delays.
- Fetching logs per job with `gh run view --job` (`-j`) and `--log` or `--log-failed` drains the shared GitHub REST quota. Download once with `gh api repos/<owner>/<repo>/actions/runs/<id>/logs > run.zip` and search locally, or use `gh run view <run-id> --log-failed`. Prefix with `QUEST_USER_ASKED=1` only if the user explicitly requested one job's log.
- Ask before writing GitHub issues or pull requests outside the checkout's `origin` owner and the `authorizedOrgs` in `$XDG_CONFIG_HOME/quest/config.json`.
- Use `quest pr land` for automatic landing. Only the user can authorize `--pick`, `--direct`, `--allow-unreviewed`, `gh pr merge`, `review accept --user-asked`, `pr hold --interrupt-queue`, or recording a maintainer decision (including settling AFK choices and posting `Maintainer decision:` comments).
- `gh` reads `--body-file <path>` from that file and ignores stdin, so a here-document or `<` beside it is lost and whatever the file held is posted. Pass `--body-file -` to post stdin, or drop the redirection to post the file.
- Do not rewrite a pull request body with `gh pr edit --body`, `--body-file`, `-b`, or `-F`: use `quest pr edit` so governance sections and concurrent edits are checked, or use `quest pr decide`, `quest pr caused-by`, or `quest pr ready` for their dedicated sections.
- Never install packages globally with `apt`, `dnf`, `brew`, `npm -g`, `pip --user`, or `nix profile`. With a `flake.nix`, use its dev shell, adding tools builds need, or `nix shell nixpkgs#<tool>` for a one-off; otherwise use the repository's local toolchain, or ask the user first.
- Never clone into a system temp directory such as `/tmp` or `$TMPDIR`; put a throwaway clone under your checkout's `.tmp/`.
- In a question dialog, start or end each option you recommend with `(Recommended)`, and recommend one in every question with two or more options, except a yes/no question of fact such as "Is the screen on?".
- Do not poll with `sleep` or `Start-Sleep` for 5 seconds or more, or from a shell loop. Use a blocking command, `quest wait`, or background the long wait or gate and end the turn so the harness wakes you.

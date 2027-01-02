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

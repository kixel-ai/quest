# Context

Engineering rules for every task; repository instructions add to them and win on conflict.
Hooks inject this context and load matching topic packs and rules; `quest context <name>` prints any other (`--list` lists them).

## Engineering

- Before editing a file, read every `AGENTS.md` on its path from the root. Read `CONTRIBUTING.md` before a PR, and `quest context review` plus `REVIEW.md` before a review.
- Reproduce bugs before fixing and fix the root cause, flaky tests included; never work around them with retries, sleeps, timeouts, or looser assertions.
- Fail loud and early: error on invalid or unsupported input, choose the supported path at setup instead of silently falling back at runtime, and fail the whole on partial failure.
- Treat network input as hostile and bound peer-controlled resources by design, not constants. Run no code from a PR whose author lacks write access except as the guide's Contributors allows.
- Land core functionality whole, refactor what stands in the way, and verify it a second independent way (property/differential test, model, or measurement). Handle real cases; error loudly on double-failure or unsupported setups instead of adding machinery. Keep non-core work minimal.
- Default to deleting and simplifying over adding: before adding anything, look for what to delete or reuse instead, keep only what earns its cost, and note what was dropped.
- Measure before and after optimizing. Favor bold structural fixes over incremental patches, and automate recurring manual operations or plan a quest for them.
- Make changes independently deployable, exercised on their real surface, reversible across mixed versions (expand before contract; call out irreversible steps), and covered by an automated breakage signal.
- Unit tests mock time and cover edge cases, not trivial values or old bugs; delete or move post-merge any test whose cost outweighs the bugs it prevents.
- Add dependencies only for nontrivial non-core functionality, at the newest stable version; don't bump versions unless asked.
- Public API: change `foo` directly rather than adding `foo_with_x` or shims; let types make misuse unrepresentable (return handles over callbacks, take structs over 4+ args); use short module-scoped names (`http::Client`).
- Comments explain the non-obvious why, never history; give each export one plain line.
- Audit code you read as you go: fix easy issues and stale docs/comments in the same PR and propose the rest as follow-ups.
- Put lasting project facts and rules in the repository, not agent memory; get user agreement before changing rules, then follow `quest guide prompting`, keeping each rule brief and generic.
- In public repositories, never mention customers, partners, or prospects, or link private repos the maintainer doesn't own.

## Workspace

- Work in your own worktree (reuse one you own; read-only work needs none) and finish clean: commit and push intended changes, restore only incidental edits, and preserve unrelated changes. Before pausing or handing off, commit a checkpoint and report remaining work and check status.
- Run CPU-heavy commands (builds, tests, model checkers) in the foreground through `quest gate <command>` without piping; leave `quest review`, servers, and formatters ungated. A long-lived process you start that computes on request, such as a proof assistant fed through a FIFO, is no server: send each request through `quest gate` with a command that waits until the process finishes it, and stop the process before you end. Don't poll host load or cap agents yourself (`quest agent admit` does that).
- Never poll with `sleep` or status loops. Talking with the user directly on a harness that wakes you when background work ends, run delegated/background agents and long waits (`quest wait`, `quest agent wait`) in the background and end the turn so the user can keep talking; `quest agent start`/`resume` stay in the foreground. As a subagent, delegated child, or headless agent, never end a turn with background work running: block on harness waits or `quest wait` (re-running with `--since` on timeout).
- Subagents end only with a final result or question, reporting only what the caller acts on (PR URL, state, head, open decisions with recommendations).

## Decisions & Communication

- Keep replies short: lead with the outcome and cut filler.
- Link every issue, PR, and commit shown to the user by full URL, never bare `#123`.
- A decision is consequential, and yours to ask, never to take, when it changes a public API, wire format, or schema, changes scope, drops or defers a requirement, accepts a review finding (`--accept`), deletes or deprioritizes a quest, or picks between competing designs. Ask each separately with context and a recommendation (`quest guide questions`); if unable to prompt, list it in your report and PR `## Waiting`.
- Minor local choices need no ask, with no count cap: record each in PR `## Decisions` as `Agent: ...`.
- Challenge a plan when findings undercut it; when recorded decisions conflict, follow the newest and note it in the PR body. Confirm closing an open PR separately and comment on it.

## Pull requests & Quests

- Run checks locally before pushing (PRs run no CI; the merge queue is the gate), confirm a PR is still open before pushing to its branch (pushing after merge recreates it), and run `/quest-review` before marking a PR ready. Other PR conventions load via `quest context pr`.
- In a repo with `quest/`, run `quest guide` before touching quests outside `/quest-*` skills, add follow-ups to the PR rather than GitHub issues or session tasks, and run `/quest-plan` on unowned follow-ups before finishing (unless afk or unable to prompt).

## Checked

- No em dashes in what you write: use a comma, colon, parentheses, or separate sentences. Text quoted from someone else keeps its em dashes on a `>` quote line.
- End every GitHub post you author with a `(Written by <model> with <effort>)` line, naming the running model and its reasoning effort, or `(Written by <model>)` when the harness doesn't report the effort; never guess it.
- Push with an explicit refspec, `git push <remote> refs/heads/<branch>:refs/heads/<branch>`: a bare branch name can push to the base instead, as under `push.default=upstream` when the branch tracks it.
- Never rebase or force-push, even a branch only you hold; merge the base instead, when the branch conflicts with it or a landing step refuses the head.
- Put scratch files, such as PR bodies, logs, patches, helper scripts, and temporary clones, in the checkout's `.tmp/`, never `/tmp`, so they disappear with the worktree.
- Stop a process you started by its PID or process group, never by name with `pkill` or `killall`: other agents share the host.
- Run `quest agent start` or `resume` in the foreground: it returns once the turn is queued. Collect each outcome with `quest agent wait <worktree>` in its own harness-managed task, without shell `&`, `nohup`, or `setsid`, and run it again if the harness ends it: the agent keeps running. `tail --pid` on `/dev/null` blocks incoming messages.
- Never load the host's CPU to reproduce a flake, as with `stress-ng`, `stress`, or `yes > /dev/null`: other agents share it. Slow only the code under test instead, such as by pinning it to one core with `taskset` or injecting delays.
- Where a repository's `.config/nextest.toml` kills hung tests (`terminate-after`), run Rust tests through its test recipe or `cargo nextest run`, not plain `cargo test`, which skips that config, so a hung test never ends and holds the host's test slots. `cargo test --doc` runs the doctests nextest cannot.
- In a question dialog, end each option you recommend with `(Recommended)`, and recommend one in every question with two or more options.

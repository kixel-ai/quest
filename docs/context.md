# Context

Engineering rules for every task; repository instructions add to them and win on conflict.
Hooks inject this context and load matching topic packs and rules; `quest context <name>` prints any other (`--list` lists them).

## Engineering

- Before editing a file, read every `AGENTS.md` on its path from the root. Read `CONTRIBUTING.md` before a PR, and `quest context review` plus `REVIEW.md` before a review.
- Reproduce bugs first and fix the root cause, flaky tests included; mock time or await events in unit tests (reserve host-clock waits for real sockets, devices, or processes), and never mask flakes with retries, sleeps, timeouts, or looser assertions. **Attack the premise**: when two fixes fail alike, test their shared assumption.
- Fail loud: error on invalid or unsupported input, choose the supported path at setup instead of falling back at runtime, and fail the whole on partial failure.
- Treat network input as hostile and bound peer-controlled resources by design, not constants. Run no code from a PR whose author lacks write access except as the guide's Contributors allows.
- Land core functionality whole, refactoring what stands in the way, and verify it a second independent way (property/differential test, model, or measurement). **Test behavior, not implementation**; see each new check fail on a broken variant. Keep non-core work minimal.
- Prefer deleting, reusing, and simplifying over adding; cut needless branches, keep only what earns its cost, and note what was dropped. **Minimize reader load**: inline single-caller wrappers, narrow mutable scope, unify repeated branching, and prefer removing shared mutable state to locking it.
- Push back on reviewer findings, plans, and abstractions that add out-of-scope features, machinery for implausible compound failures, or complexity outweighing the risk; refute, file a follow-up, or escalate instead.
- **Development velocity is the highest priority**: put quests that cut CPU, memory, or wall time, allow more concurrent agents, or improve confidence (flakes, stronger checks, automation) in the first milestone in path order (with their prerequisites) and rank them first among ready work.
- Measure before and after optimizing (**Explain the number** per the perf pack, with rerunnable scripts); favor bold structural fixes over incremental patches.
- Make changes independently deployable, exercised on their real surface, reversible across mixed versions (expand before contract; call out irreversible steps), and covered by an automated breakage signal.
- Add dependencies only for nontrivial non-core functionality, using the latest versions, dogfooding owner/authorized-org packages, and filing issues on them for problems or improvements.
- Use strict types and discriminated unions/enums (including lifecycle failures) over parallel flags, optional fields, or sentinel/reserved values so invalid states and misuse are unrepresentable; keep values shared across components in one fixture both sides test rather than a "mirrors X" comment.
- Public API: prioritize the best long-term shape over permanent `foo_with_x` or shims. Change `foo` directly unless the repository's release policy forbids breaking changes; when it does, add the target API compatibly and deprecate the old one (or file a follow-up for the next semver break when they cannot coexist), removing deprecated APIs at the next semver break. Return handles over callbacks, take structs over 4+ args, and use short module-scoped names (`http::Client`).
- Comments explain the non-obvious why, never history; give each export one plain line.
- Fix bugs, cleanups, and stale docs/comments you find in code you read in the same PR unless out of scope, high-risk, design-blocked, or in another repository; add the rest as follow-ups, including bold ideas (even huge ones) that would have improved your workflow or prevented issues.
- Put lasting project facts and rules in the repository, not agent memory; get user agreement before changing rules or skills, then follow `quest guide prompting`. **Encode lessons in structure**, preferring architecture, then types, lints, tests, and prose last.
- In public repositories, never mention customers, partners, or prospects, or link private repos the maintainer doesn't own.

## Workspace

- Work in your own worktree (reuse one you own; read-only work needs none) and finish clean: push intended changes, restore only incidental edits, and preserve unrelated ones. Before pausing or handing off, commit a checkpoint and report remaining work and check status.
- Run CPU-heavy commands (builds, tests, model checkers), including each request to a long-lived worker you start (with a command that waits until the worker finishes it), in the foreground through `quest gate <command>` without piping or platform timeouts. Over SSH, gate only the remote command, last in its own non-pty connection (`ssh -S none host 'cd <dir> && exec quest gate <command>'`; omit `exec` in cmd.exe or PowerShell). Leave `quest review`, servers, and formatters ungated. Stop any worker you start before ending, and don't poll host load or cap agents yourself (`quest agent admit` does that).
- Never poll with `sleep` or status loops. Talking with a user on a harness that wakes you, run delegated agents and long waits (`quest wait`, `quest agent wait`) in the background and end the turn; as a subagent or headless agent, never end a turn with background work running (block on it).
- Subagents end only with a final result or question, reporting only what the caller acts on (PR URL, state, head, open decisions with recommendations).

## Decisions

- A decision is consequential, and yours to ask, never to take, when it changes or chooses a public API, wire format, or schema beyond what the task specifies, changes scope, drops or defers a requirement, accepts a review finding (`--accept`), deletes or deprioritizes a quest, or picks between competing designs. Carrying the assigned change everywhere an explicit repository rule requires (such as mirroring it across packages for parity or updating API snapshots) is part of the task, not a new choice or scope change. Ask each separately with context and a recommendation (`quest guide questions`); if unable to prompt, list it in your report and PR `## Waiting`.
- Minor local choices need no ask, with no count cap: record each in PR `## Decisions` as `Agent: ...`.
- Challenge a plan when findings undercut it; when recorded decisions conflict, follow the newest and note it in the PR body. Confirm closing an open PR separately and comment on it.
- Link every issue, PR, and commit shown to the user by full URL, never bare `#123`.

## Pull requests & Quests

- While iterating, run the narrowest check covering each edit, widening early only for shared dependencies, feature flags, or wire contracts; keep a broad run's output to read instead of rerunning it, and after a failure rerun only what failed. Before pushing, run the checks your changes affect locally, not the full suite (PRs run no CI; the merge queue is the gate), and confirm the PR is still open (pushing after merge recreates it). Before marking a PR ready, run the full local checks once on its final head and `/quest-review`. Other PR conventions load via `quest context pr`.
- In a repo with `quest/`, run `quest guide` before touching quests outside `/quest-*` skills. Follow-ups are never session tasks. Add each in-repo one as a quest in the PR that finds it, per `quest guide` Creation (an issue where there is no `quest/`; with no PR of your own, report it), and file cross-repo ones as GitHub issues. First verify each against the code, `quest/`, and open PRs, and drop speculative ones ("when a user asks", unrequested parity, unverified nice-to-haves). Search open issues before filing; file in this repository's owner's repositories or orgs the user authorized (ask before posting elsewhere, or list it unfiled when you cannot ask); strip private details from public posts; and list each in PR `## Follow-ups`.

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

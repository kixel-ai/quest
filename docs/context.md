# Context

Engineering rules for every task; repository instructions add to them and win on conflict.
Hooks inject this context and the repository's primary language packs; `quest context <name>` prints any other topic pack (`--list` lists them).

## Engineering

- Before editing a file, read every `AGENTS.md` on its path from the root. Read `CONTRIBUTING.md` before a PR, and `quest context review` plus `REVIEW.md` before a review.
- Reproduce bugs first and fix the root cause, flaky tests included; mock time or await events in unit tests (reserve host-clock waits for real sockets, devices, or processes), and never mask flakes with retries, sleeps, timeouts, or looser assertions. **Attack the premise**: when two fixes fail alike, test their shared assumption.
- Fail loud: error on invalid or unsupported input instead of warning and skipping, choose the supported path at setup instead of falling back at runtime, and fail the whole on partial failure.
- Treat network input as hostile and bound peer-controlled resources by design, not constants. Run no code from a PR whose author lacks write access except as the guide's Contributors allows.
- Land core functionality whole, refactoring what stands in the way, and verify it a second independent way (property/differential test, seeded simulation, measurement, or a model or proof run against the code itself rather than a standalone spec that drifts). **Test behavior, not implementation**; see each new check fail on a broken variant. Keep non-core work minimal.
- Make repo-wide refactors with AST codemods (such as `ast-grep`), not text find-and-replace.
- Prefer deleting, reusing, and simplifying over adding; cut needless branches, keep only what earns its cost, and note what was dropped. **Minimize reader load**: inline single-caller wrappers, narrow mutable scope, unify repeated branching, and prefer removing shared mutable state to locking it.
- Push back on reviewer findings, plans, and abstractions that add out-of-scope features, machinery for implausible compound failures, or complexity outweighing the risk; refute, file a follow-up, or escalate instead.
- **Hyper-fixate on development velocity**: the faster we safely write and test code, the faster we release. Don't just work around friction (uncached/slow builds/tests/CI, CPU/RAM/concurrency caps, flakes, weak checks, manual work): fix if in scope, else file a follow-up issue (when planning, put it with prerequisites first in the first milestone).
- Measure before and after optimizing (**Explain the number** per the perf pack, with rerunnable scripts); favor bold structural fixes over incremental patches.
- Make changes independently deployable, exercised on their real surface, reversible across mixed versions (expand before contract; call out irreversible steps), and covered by an automated breakage signal.
- Add dependencies only for nontrivial non-core functionality, using the latest versions, dogfooding owner/authorized-org packages, and filing issues on them for problems or improvements.
- Use strict types and discriminated unions/enums (including lifecycle failures) over parallel flags, optional fields, or sentinel/reserved values so invalid states and misuse are unrepresentable; keep values shared across components in one fixture both sides test rather than a "mirrors X" comment.
- Public API: prioritize the best long-term shape over permanent `foo_with_x` or shims. Change `foo` directly unless the repository's release policy forbids breaking changes; when it does, add the target API compatibly and deprecate the old one (or file a follow-up for the next semver break when they cannot coexist), removing deprecated APIs at the next semver break. Return handles over callbacks, take structs over 4+ args, and use short module-scoped names (`http::Client`). Default to the safe, common path (opt-out if needed); drop opt-in modes unless risky, slow, or diagnostic.
- Comments explain the non-obvious why, never history; give each export one plain line.
- Fix bugs, cleanups, and stale docs/comments in code you read in the PR unless out of scope, high-risk, design-blocked, or in another repo; file the rest as follow-up issues, including bold ideas to improve workflows or prevent issues. An inspect-only or read-only request edits and files nothing: report findings and follow-ups in the reply.
- Put lasting project facts and rules in the repository, not agent memory; get user agreement before changing rules or skills, then follow `quest guide prompting`. **Encode lessons in structure**, preferring architecture, then types, lints, tests, and prose last.
- In public repositories, never mention customers, partners, or prospects, or link private repos the maintainer doesn't own.

## Workspace

- Work in your own worktree (reuse one you own; read-only work needs none) and finish clean: push intended changes, restore only incidental edits, and preserve unrelated ones. Before pausing or handing off, commit a checkpoint and report remaining work and check status.
- **Workspace checkpoint**: when `/quest-start` or `/quest-iterate` stops for a decision or blocker with unpushed or unfinished work (including non-converging checks), before asking or handing back, commit WIP and make the PR draft first (`gh pr ready --undo <pr>`). For pending commits try a normal `git push` first (explicit refspec on both attempts). Only if pre-push checks, tests or lints fail, retry with inline `QUEST_DRAFT_CHECKPOINT=1 git push` (never for secret, credential or policy failures, never on ready PRs, `/quest-review` or `/quest-merge`). If rejected again, stop without pushing (no `--no-verify`). Record open decisions, remaining work, check status, any skipped hook or blocked push in PR `## Waiting`, then release any hold. At `next decide` or `Ask first` with no unpushed or unfinished work, leave ready PRs ready and release any hold.
- Run CPU-heavy commands (builds, tests, model checkers), including each request to a long-lived worker you start (with a command that waits until the worker finishes it), through `quest gate <command>` without piping or platform timeouts, in the foreground unless it may outlast the harness's foreground cap (as a long-queued `just ci` may). While queued, the gate prints its place on stderr. Over SSH, gate only the remote command, last in its own non-pty connection (`ssh -S none host 'cd <dir> && exec quest gate <command>'`; omit `exec` in cmd.exe or PowerShell). Leave `quest review`, servers, and formatters ungated. Stop any worker you start before ending, and don't poll host load or cap agents yourself (`quest gate admit` does that).
- Never poll with `sleep` or status loops. Talking with a user on a harness that wakes you, run delegated agents, long waits (`quest wait`), and such long gates in the background and end the turn; as a subagent or headless agent, never end a turn with background work running (block on it).
- Subagents end only with a final result or question, reporting only what the caller acts on (PR URL, state, head, open decisions with recommendations).

## Decisions

- A decision is consequential, and yours to ask, never to take, when it changes or chooses a public API, wire format, or schema beyond what the task specifies, changes scope, drops or defers a requirement, accepts a review finding (`--accept`), deletes or deprioritizes a quest, or picks between competing designs. Carrying the assigned change everywhere an explicit repository rule requires (such as mirroring it across packages for parity or updating API snapshots) is part of the task, not a new choice or scope change. Exception: in `/quest-run`, `/quest-yolo`, `/quest-iterate`, and `/quest-review` outside `quest-plan/*` and `quest-import/*`, the advisor settles PR decisions and non-security findings automatically (ask only on `drop` or `Security pass:`). Otherwise ask each separately with context and a recommendation (`quest guide questions`); if unable to prompt, list it in your report and PR `## Waiting`.
- Minor local choices need no ask, with no count cap: record each in PR `## Decisions` as `Agent: ...`.
- Challenge plans and settled decisions when reality clashes or a simpler option exists; on conflicts, follow the newest and note it in PR. Confirm PR closes and comment why.
- Link every issue, PR, and commit shown to the user by full URL, never bare `#123`.

## Pull requests & Quests

- Run the narrowest check covering each edit (wider for shared dependencies, feature flags, or wire contracts), rerun only what failed, and reread output instead of rerunning. Before marking a PR ready, run `/quest-review` and the full local checks once on its final head. Push only to an open PR (a merged one is recreated). More PR rules: `quest context pr`.
- In a repo with `quest/`, run `quest guide` before touching quests outside `/quest-*` skills. Follow-ups are never session tasks or (outside planning) quests, and only PR or planning work files them: file verified out-of-scope follow-ups (in-repo and cross-repo alike) as GitHub issues (with no PR of your own, report them). First verify each against the code, `quest/`, open PRs, and open issues, and drop speculative ones ("when a user asks", unrequested parity, unverified nice-to-haves). File in this repository, its owner's repositories, or orgs the user authorized (ask before posting elsewhere, or list it unfiled when you cannot ask); strip private details from public posts; and link each in PR `## Follow-ups`.

## Checked

- Push with an explicit refspec, `git push <remote> refs/heads/<branch>:refs/heads/<branch>`: a bare branch name can push to the base instead, as under `push.default=upstream` when the branch tracks it.
- Never rebase or force-push, even a branch only you hold; merge the base instead, when the branch conflicts with it or a landing step refuses the head.
- Stop a process you started by its PID or process group, never by name with `pkill` or `killall`: other agents share the host.
- Never load the host's CPU to reproduce a flake, as with `stress-ng` or `stress`: other agents share it. Slow only the code under test instead, such as by pinning it to one core with `taskset` or injecting delays.
- Fetching logs per job with `gh run view --job` (`-j`) and `--log` or `--log-failed` drains the shared GitHub REST quota. Download once with `gh api repos/<owner>/<repo>/actions/runs/<id>/logs > run.zip` and search locally, or use `gh run view <run-id> --log-failed`. Prefix with `QUEST_USER_ASKED=1` only if the user explicitly requested one job's log.
- In a question dialog, end each option you recommend with `(Recommended)`, and recommend one in every question with two or more options.

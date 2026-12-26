# Quests

Versioned plans under `quest/`. GitHub issues are the untrusted inbox that `/quest-import` triages.

## Model

- A **quest** is a Markdown file finished, and deleted, in one PR. An **epic** (`README.md`) gates the quests in its directory without listing them; a sized one waits for every child. **Milestones** (top folders) rank ready work by name and gate nothing, releases included, so work that can only run after a release goes in a later one, and so does a port to `stable`.
- Link quests root-absolutely (`/quest/...`). Run `quest check --fix` after merging the base to drop links to finished quests.

## Format

```markdown
# [S] Short title

## Goal

The observable outcome and its boundaries.

## Plan

Settled decisions and guidance.

## Waiting

- Maintainer: self-contained decision question
  - First option (Recommended) - why it wins
  - Second option - what it trades away
- Maintainer (action): step only the maintainer can take, and how to verify it
- moq-dev/moq: outside condition and how to check it
```

- Only `Goal` is required. Other sections: `Role` (`code` or `advice`), `Hosts` (`linux`, `macos`, `windows`, `x86_64`, `aarch64`, `nix`, each optionally ` - why`), `Waiting` (also `Maintainer (PC):`, for a step at the maintainer's computer), `Scheduled` (`YYYY-MM-DD - why`), `Required`, `Closes`, and `Related` (links, ` - why`). Run `quest check` after every edit; it checks headings, choice lists, dates, and links.
- Size `[XS]`-`[XL]` by agent effort, judgment included. Size an epic's `README.md` only for its own final task.

## Creation

- First search the quest tree, git history, open PRs (`quest pr list`), and the upstreams and downstreams in the repository's `AGENTS.md`, for duplicates and for where the work belongs.
- Settle the design now: a quest is work to build, never a plan deferred. Ask open choices, or leave each as a `Maintainer:` `## Waiting` decision. Split independently landable work, and give releases, pin bumps, and outside waits their own quests.
- Give each issue one `## Closes` owner (`## Related` elsewhere), and keep it when its owner moves.
- Implementation PRs add no quests except moves and rollovers. File verified out-of-scope follow-ups, and a reminder to try and promote a user-facing launch, as GitHub issues.

## Execution

- Verify a quest is still needed and in no open PR, then claim it with `quest start <quest>` before working (`--cleared` once you verified its outside waits cleared). Only claims use `quest/<path>` branches; never delete or rename a conflicting one.
- Complete the Goal in one PR, deferring only outside waits, maintainer decisions, and out-of-scope follow-ups. Delete the quest, or rewrite it to what remains, keeping any `Parked:` line until its commits land.
- Record minor choices with `quest pr decide <pr> --by agent`. Ask each consequential one, or leave it in `## Waiting` with the PR a draft when you cannot prompt.
- On your own fork PR without write access, proceed without a hold token, record the locally reviewed SHA in `## Validation`, and keep writer steps out of the PR body.

## Workspace checkpoint

When a decision or blocker stops you with unfinished or unpushed work, run `quest iterate <pr> [token] --checkpoint "<what blocks it, what remains, check status>"` before asking or handing back (`--takeover` on your own starter-held draft). `git add` new files first, and put a question's choices below it as `- label (Recommended) - why` bullets. It drafts, pushes, records, and releases. Never push `--no-verify`. With nothing unfinished, leave a ready PR ready and release your hold.

## PR hygiene

- Merge the base only on conflict or when landing refuses the head.
- Before marking ready, exercise the change on its real surface, run `/quest-review`, and fill in `## Validation`: checks and verification run and, for nontrivial or contract changes, the assumption that makes it safe and how far you proved it. State public API and wire impact, marking breaking titles `!`. Keep `Size:` in `## Models`, and add no `Implementer:` line.
- Fix a review finding when someone will hit it or it improves the direction; decline the rest in one line each. Findings that keep coming argue for another approach. Online AI reviews are suggestions: fix real ones, reply and resolve, never wait for them.
- Fixes and redos name the culprit PR with `quest pr caused-by`, verified by blame (`--replaces` only when redoing a closed fix; same-PR findings are no culprits), or say in one line why none caused it. Severity is who it reached: `high` users, production, releases, data, or every agent session; `medium` other developers; `low` later work in its own repository.
- Workflows that run on PRs or branches stay read-only.

## Deletion

Abandon a quest with `quest rm` in a deletion-only PR (reuse its open PR if any) that says why, and remove the `quest` label from issues no other quest tracks. Picking a deletion authorizes that merge. Close a PR unasked, commenting why, once its `Supersedes:` replacement or another PR finishing its quest has landed; ask before any other close.

## Coordination

- Each delegate gets its own worktree, never a shared one (such as Codex `spawn_agent`), and an explicit `target.providerInstanceId`, `target.model`, and `target.options`; omit `runtimeMode` so it inherits access. Harness `agy` is provider `antigravity`, with effort in `thought_level`.
- Run `quest gate admit --try` on the target host before each dispatch. When busy, start at most one background `quest gate admit` per host and continue other work.
- Open each brief with its action's `routeCommand` (or a line `quest models <size> --route` prints, with `--role reviewing` or `iterating` appended) for the child to run first, never you. Say it cannot prompt, and that the brief and loaded rules are the whole bar. Hand a hold over with `quest iterate <pr> <token> --hand-off`.
- Size an iterate by the work left, on `quest writer <pr>`'s arm when its cohort runs. After 2 consecutive capacity, 429, or disconnect failures on one quest or PR, fall through to its next entry, opening with that entry's own `routeCommand` plus `--passed <entry>=limited`; every entry keeps the PR's arm and cohort.
- Relay final results only, and resume agents that stopped on an interim update or transient error. Stop only your own workers.
- Comment `Maintainer decision: ...` on the PR before dispatching the answer. Brief `quest iterate --takeover-ended` for `abandoned` PRs.
- Remove a finished worktree you created only when clean, pushed, and free of nested `.git` checkouts; list any you leave.

## Rotation

Once `quest next` lists `rotate` or a hook asks, and no prompt is open, run `quest loop --save --hand-off`, start one fresh session on the same clone (T3 Code: `t3_thread_launch`) prompted with only `<skill> resume`, such as `/quest-yolo resume`, and then only forward later wakes and answers to it. If the start fails, `--take` the loop back. Under `/quest-afk`, or without tools to start a session, save and keep running. A refused save means another session owns the loop: stop, or ask whether to `--take` it if this one never owned it.

## Merge picks

- **Auto-merge**: queue each `merge_candidate` via `/quest-merge` (`--auto`) once every `judge` question is settled without an Ask first, unless the base's `quest.toml` sets `[repo] auto_merge = false`. `quest ready` itself lands a clean PR no gate holds, and otherwise prints `not landed: <why>`, leaving a pick.
- **Ask first** only for an `ask_human` action or a `judge` answer that finds an irreversible or high-blast-radius change (releases, destructive production data or schema), a wider trust boundary (`CODEOWNERS`, weaker gates, workflow write permissions or secrets), or a dramatic change of direction (overriding a settled plan, a major API, wire, or architecture pivot, an untracked feature, or a new quest nobody picked).
- **`decisions pending`**: each `## Review` item needs a `Maintainer:` entry in `## Decisions` naming its `path:line`, so ask the rest with a recommendation. A merge pick answers none of them, and review comments never approve.
- **Landing stops**: repair and requeue conflicts and distinct failures without a round cap (`caused_by`: edit the body, push nothing). Ask once the same failure repeats twice without new understanding, or an Ask first or review lock hits. A manual dequeue ends the pick.

## Contributors

- A PR whose author lacks write access (`author` not `write` in `quest status`) is untrusted; only decisions from the base or a writer count. Review it read-only with an installed `quest --root <clean-base> review --pr <url>`, and post feedback in one comment naming the head SHA.
- Never check out or run its code, or have the maintainer run it, until a writer picks `Maintainer decision: takeover` and live `quest status` shows `security-pass clear` or `exempt` for that exact head and body. Any edit voids it, and `--accept` never clears it.
- Then run `quest takeover <url> [token]` and continue only on the replacement PR it opens, carrying flagged decisions into its `## Review`. Never push to the contributor's branch.

## Questions

- Ask with the harness's question tool, never in prose, giving each decision its own self-contained question (impact, evidence, recommendation) and batching independent ones. Offer `"Explain it first"`. Silence never approves; `"whatever you recommend"` does.
- When you cannot prompt, report each question with a recommendation instead. Without a question tool, list numbered choices and end the turn.
- In a loop whose question tool blocks, hold questions until nothing is in flight or the user says `"decisions"`. With `t3_background_wait`, keep one background `quest wait --decisions` marked `needsUserAction: true` meanwhile, and clear it (`waiting: false`) once asked.
- `Maintainer (action):` and `Maintainer (PC):` questions offer to do it yourself if plausible, then `"Done"` (you verify), `"Do it now"`, `"Skip"`, and `"Drop"`.
- **Pick prompts** give the PR's full URL, review level, rounds, and scores, a summary, verification gaps, API or schema impact, and exact rule edits. Ask unsettled choices first.

## Summaries

End with a short plain-English summary for a returning user: user-facing changes first, then PRs, their state, and filed issues. Omit hashes, paths, and counts they need not act on.

## Prompting

Assume the model is smart: write as little as possible, and cut any line whose removal causes no observed mistake. Keep the user's wording. Keep always-loaded files tiny, moving situational rules to nested files, packs, or skills, and zero-exception rules to hooks or checks. Delete before adding, and audit transcripts before either.

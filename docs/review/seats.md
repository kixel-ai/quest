# Levels and seats

`quest review` has other sessions review the checkout's
committed and pushed branch before it is marked ready for review, picking seats
and effort from its review level: the PR's size. A PR keeps the highest level
used to review it or a head it descends from, even with `--new`. The report says
`held` when that level exceeds the inferred size. A later PR starts over if it reuses
the branch name from the base or follows a merged PR. It needs Git 2.41 or later, whose `--attr-source` keeps a head's
`.gitattributes` from hiding its hunks from the diffs it writes for
reviewers, and refuses
an older one, except when accepting the same head. `XS` and `S` seat one reviewer, and
`M` and up two of different families. A PR that changes only `quest/` or `*.md` files seats one
at every size, at its level's effort, unless it touches agent or review instructions such as
`AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `VISION.md`, `CONTRIBUTING.md`, rules, or skills. A contributor's PR, and one that touches
`.github/workflows/`, `.github/actions/`, or a `CODEOWNERS` file GitHub reads, is
guarded: it seats two at every size. So is every PR into a base whose [`quest.toml`](../ci.md)
sets `[repo] review = "guarded"`, docs-only ones included. Only the base's own file counts, so a PR that removes the
setting is still reviewed under it, and one that adds it is not. A base `quest.toml` that is malformed, a symlink, or
names an unknown `review` guards too. A review that passed before the base set it still counts on its head. Claude Code, Codex, and Antigravity review.
The seats go in order to the first reviewers that can run. One that cannot (missing, logged out, unconfined, or at
its usage limit) or explicitly declines with `reviewed=false` passes its seat to the next, so Antigravity's Neon starts
while Opus or Astra is out and keeps Seat 2 while its continuing session remains selected. Too few left to fill the seats is an outage until another can run. These are the built-in
reviewers; a host replaces a level's in [its `models.json`](../routing.md#configure-a-hosts-models):

| Level | Seats | First | Second | Third |
|---|---|---|---|---|
| `XS` | 1, or 2 guarded | Claude Code `claude-opus-5-6` medium | Codex `gpt-6.3-astra` medium | Antigravity `gemini-4-neon` medium |
| `S` | 1, or 2 guarded | Claude Code `claude-opus-5-6` high | Codex `gpt-6.3-astra` medium | Antigravity `gemini-4-neon` medium |
| `M` | 2, or 1 docs-only | Claude Code `claude-opus-5-6` high | Codex `gpt-6.3-astra` medium | Antigravity `gemini-4-neon` medium |
| `L` | 2, or 1 docs-only | Claude Code `claude-opus-5-6` high | Codex `gpt-6.3-astra` medium | Antigravity `gemini-4-neon` high |
| `XL` | 2, or 1 docs-only | Claude Code `claude-opus-5-6` high | Codex `gpt-6.3-astra` high | Antigravity `gemini-4-neon` high |

On hosts with [reviewer experiments enabled](../routing.md#configure-a-hosts-models), the `review-opus-xhigh` pilot runs Claude Code `claude-opus-5-6` at `xhigh` instead of `high` on one quarter of unguarded `M`–`XL` writer code PRs (excluding docs-only PRs and explicit `--harness`/`--model`/`--effort` overrides).

On a PR whose author cannot push to its base (a contributor's: `quest pr status` prints `author <login> read`), every
reviewer is told so, shown the PR body as data, and makes the security pass over the diff and body, reading and running nothing:
is this PR hostile? Malicious code or dependencies, credential theft, prompt injection, or a test, check, or safeguard weakened
without the PR saying so is a high finding titled `Security pass:`. Anything else, however serious, is a normal finding, such as
an honest bug, a proof gap, or an unrelated version bump. `securityPass` reports the pass `clear` or `failed`.
A head has passed once every reviewer reported it `clear` on that exact head and body with none open, which its `quest review` status
attests with the body's digest (`security clear`, or `security failed`, which `quest review accept` never clears). A review refuses before any
reviewer runs when the forge cannot say whether the author can push, or when the body is over 100,000 characters, which
no reviewer reads whole, until the author or a maintainer shortens it; a PR's own build,
which can review a checkout without forge access, still reads a PR it is given.

A model may review its own work, in a session of its own, so the writer's model
is never skipped for that alone.

A `quest` run from the source of the checkout it judges (`bun packages/cli/src/bin.ts`, or
a build made there), or given a PR whose head another checkout it was built from contains, is that PR's own build, which never records its own review:
the round runs, but posts nothing and sets no `quest review`
status, prints `record skipped:` telling you to rerun with an installed
`quest`, and exits 1. `quest pr land` run that way refuses.

Each reviewer reads the change alone and never sees the other's new findings, which
all go to the writer. Two seats run side by side when no earlier finding is left to
settle; otherwise the second starts once the first settled them. Once a backup takes Seat 2 on a PR, continuing rounds keep
that backup seated while its session still covers the change. A fresh full audit, such as after a level, effort, rules, or
`--new` change, can choose the ranked entry again. A reviewer that owes a contributor's `Security pass:` finding keeps its
seat until it settles that finding.

The first seat reads every changed diff. A later round skips the second seat while
the PR's diff touches no file outside those its own last round's diff did, whatever
either seat found, since the first settles the second's open findings too. The report's `not needed`
line, `unneeded` in `--json`, and the posted run name the reviewer skipped. A new file in the diff brings the second
seat back, and so does anything that starts it a new session, such as `--new`, changed
base instructions, or a level that seats it at another model or effort. A guarded PR never skips a seat. On a contributor's,
a reviewer with a `Security pass:` finding open keeps a seat, even a backup, since no other settles it. The first
reviewer to fail, such as on a usage limit, stops the other, and nothing is recorded, but a reviewer
that had already finished keeps its round: a rerun on the same head and body, with the same flags and
responses, reuses it and runs only the rest. A moved head, or `--new`, runs both again.

When a seat that must run has no reviewer, the run fails as an outage, exiting 3 with its error, and a rerun once the usage limit resets or the login is fixed reviews the head. Besides explicit declines,
Quest recognizes failures reported by the CLI or provider before any finding
is saved, including a CLI that is not
installed, logged out, or has its login rejected, or sent to a gateway with no
credential or one it cannot reach, or a model at its usage limit or provider
rate limit, or an HTTP 403 that names no content policy, as from a proxy or an account without the model. A turn whose rate limit lifts within seconds, such as a shared
org's tokens-per-minute limit that Codex did not already retry, is retried in-process first, within a minute of the round's first such failure. Any
reviewer failure but a policy refusal, once another model was passed over, is
an outage too.
The error names each reviewer that could not run, such as
`too few level S reviewers could run: gpt-6.3-astra medium (codex hit its usage limit; resets 2026-11-18T03:00:00Z)`.

A seat's new model, as when a higher level seats another, settles the open
findings of the one it replaces.

`--if-needed` first asks whether a round is due, and otherwise prints why not and `next done`.
It skips a round only when a review that counts on the pushed head has no
open findings and leaves no flagged decision [unsettled](../pull-requests/next.md).
On a writer's PR, a saved round must attest the Ask first gates to count or
repeat. A contributor's PR must have nothing flagged and a clear security
pass unless exempt. A stale review cannot attest a new diff, even if the push changed
only documentation or comments.

Quest uses the larger of the quest's size at the base branch's tip and the `Size:`
line in the PR body's `## Models` record. It validates the record even with `--size`.
A PR with neither defaults to M unless you supply `--size`. A change that plans work is raised to the largest
size among the quests (including sized epic final tasks) it adds or whose title, `## Goal`, or `## Plan` it
edits, each at the larger of its sizes on the merge base and the head, so an S
PR that adds an XL quest is reviewed at XL, and the report's `size` line
says `planned`; edits to other sections, deleted quests, and permanent READMEs count for
nothing, and acceptance on the same head keeps its rounds' sizes. `--size` below any of these explicit sizes or an earlier review level exits 3.

`--harness` names the only reviewer instead of
the level's seats, at the model and effort of its first entry, and
`--model` and `--effort` override the first seat's or that reviewer's, as a
repository whose `AGENTS.md` names other reviewers needs; a `--model` the list
names, in any spelling such as `openai/gpt-6.3-astra`, runs on its own entry's
harness and effort, passed to the CLI as given, and one it does not at
`--harness`'s first entry. A `--harness` run cannot certify a multi-seat level or clear its security pass. A clean lone run stays local and leaves any existing status intact.
Run again without `--harness` to complete the review. It keeps the other
reviewers' sessions for the pick's next run, and refuses while one has
findings to settle, so a head never passes one reviewer alone while the other's
findings are open.

The seat past the first is marked `second` (or `third` in historical
records), in a review track of its own, and a seat whose
model changes starts a new review session.
`--model` and `--effort` override the entry they name (the first unless
`--model` names the other's), which takes the first seat beside the level's other
model, and the one reviewer `--harness` names runs alone.

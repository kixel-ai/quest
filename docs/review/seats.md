# Levels and seats

`quest review` has other sessions review the checkout's
committed and pushed branch before it is marked ready for review, picking seats
and effort from its review level: the PR's size. A PR's level never lowers: a smaller `--size` or `--new` keeps the highest
level a run on the PR, or on a head it descends from, reviewed at, while a
later PR that reuses the branch's name from the base, or any PR after one whose earlier PR merged, starts over, and the report's `level` line ends in
`held` when that is why. It needs Git 2.41 or later, whose `--attr-source` keeps a head's
`.gitattributes` from hiding its hunks from the diffs it writes for
reviewers, and refuses
an older one, except when accepting the same head. `XS` and `S` seat one reviewer, and
`M` and up two of different families. A PR that changes only `quest/` or `*.md` files seats one
at every size, at its level's effort, unless it touches agent or review instructions such as
`AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `VISION.md`, `CONTRIBUTING.md`, rules, or skills. A contributor's PR, and one that touches
`.github/workflows/`, `.github/actions/`, or a `CODEOWNERS` file GitHub reads, is
guarded: it seats two at every size. Claude Code and Codex are the only reviewers.
On a single seat, Astra fills in for an Opus that cannot run (missing, logged out, or at
its usage limit) or explicitly declines with `reviewed=false`. Two seats need both, so
either one failing that way is an outage until it can run again. These are the built-in
reviewers; a host replaces a level's in [its `models.json`](../routing.md#configure-a-hosts-models):

| Level | Seats | First | Second |
|---|---|---|---|
| `XS` | 1, or 2 guarded | Claude Code `claude-opus-5-6` medium | Codex `gpt-6.3-astra` medium |
| `S` | 1, or 2 guarded | Claude Code `claude-opus-5-6` medium | Codex `gpt-6.3-astra` medium |
| `M` | 2, or 1 docs-only or drawn | Claude Code `claude-opus-5-6` high | Codex `gpt-6.3-astra` medium |
| `L` | 2, or 1 docs-only | Claude Code `claude-opus-5-6` high | Codex `gpt-6.3-astra` medium |
| `XL` | 2, or 1 docs-only | Claude Code `claude-opus-5-6` high | Codex `gpt-6.3-astra` high |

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

The `review-m-single-opus` A/B asks whether an `M` PR needs its second reviewer. A hash of the PR's
repository and number draws a quarter of writers' `M` PRs, never a guarded or docs-only one, to seat Opus `high`
alone, with Astra `medium` as its fallback. A PR two seats already reviewed keeps both. Every round of an
enrolled PR records its arm. Other `M` PRs, and every one on a host whose `models.json` keeps it out, record `excluded`. A branch review without a PR records
neither. The experiments panel counts a PR under its earliest recorded arm even if another head was excluded.

A model may review its own work, in a session of its own, so the writer's model
is never skipped for that alone.

A `quest` run from the source of the checkout it judges (`bun packages/cli/src/bin.ts`, or
a build made there), or given a PR whose head another checkout it was built from contains, is that PR's own build, which never records its own review:
the round runs, but posts nothing and sets no `quest review`
status, prints `record skipped:` telling you to rerun with an installed
`quest`, and exits 1. `quest pr land` run that way refuses.

Each reviewer reads the change alone and never sees the other's new findings, which
all go to the writer. Two seats run side by side when no earlier finding is left to
settle; otherwise the second starts once the first settled them.

The first seat reads every changed diff. A later round skips the second seat while
the PR's diff touches no file outside those its own last round's diff did, whatever
either seat found, since the first settles the second's open findings too. The report's `not needed`
line, `unneeded` in `--json`, and the posted run name the reviewer skipped. A new file in the diff brings the second
seat back, and so does anything that starts it a new session, such as `--new`, changed
base instructions, or a level that seats it at another model or effort. A guarded PR never skips a seat. The first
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
None is when a review with nothing open counts on the pushed head, and nothing it flagged awaits a `Maintainer:`
entry in `## Decisions` naming each `## Review` item's `path:line` or a code span or link around the path for a whole-file decision
(a contributor's PR must have nothing flagged), or when such a
writer's PR has since gained only edits proven inert: documentation (`docs/`, a README, a
changelog, none of them under a fixture or template directory), or whole-line prose comments and blank lines in a script whose compiled output is
unchanged. Anything else runs the round, such as a comment a tool reads (`@ts-ignore`,
`biome-ignore`), another language's comments, whitespace, rules, skills, quests, and agent instructions such as `docs/AGENTS.md`, and every
edit to a PR that touches `.github/workflows/` or `.github/actions/`, and any edit after a later round failed. `quest next` takes the
same proof as a `merge_candidate`.

A quest branch takes its quest's size, read from the base branch's tip so a
change cannot lower its own review; any other PR, such as a skill's own, takes
the `Size:` line of the `## Models` record in its open PR's body, and a PR with
neither gets M's reviewers. A change that plans work is raised to the largest
size among the quests (including sized epic final tasks) it adds or whose title, `## Goal`, or `## Plan` it
edits, each at the larger of its sizes on the merge base and the head, so an S
PR that adds an XL quest is reviewed at XL, and the report's `size` line
says `planned`; edits to other sections, deleted quests, and permanent READMEs count for
nothing, and acceptance on the same head keeps its rounds' sizes. `--size` overrides all of
them. `--harness` names the only reviewer instead of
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

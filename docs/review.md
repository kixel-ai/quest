# Review locally

Before you start, you need:

- Git 2.41 or later
- on Linux, `bwrap` (bubblewrap) and `socat` on `PATH` for [Claude Code's sandbox](#claude-codes-sandbox)
- a logged-in Claude Code or Codex for a writer's `XS`, `S`, or docs-only PR, and both for any guarded PR and any other `M` and up outside the single-seat pilot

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
`AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `CONTRIBUTING.md`, rules, or skills. A contributor's PR, and one that touches
`.github/workflows/`, `.github/actions/`, or a `CODEOWNERS` file GitHub reads, is
guarded: it seats two at every size. Claude Code and Codex are the only reviewers.
On a single seat, Astra fills in for an Opus that cannot run (missing, logged out, or at
its usage limit) or explicitly declines with `reviewed=false`. Two seats need both, so
either one failing that way is an outage until it can run again:

| Level | Seats | First | Second |
|---|---|---|---|
| `XS` | 1, or 2 guarded | Claude Code `claude-opus-5-6` medium | Codex `gpt-6.3-astra` medium |
| `S` | 1, or 2 guarded | Claude Code `claude-opus-5-6` medium | Codex `gpt-6.3-astra` high |
| `M` | 2, or 1 docs-only or drawn | Claude Code `claude-opus-5-6` high | Codex `gpt-6.3-astra` high |
| `L` | 2, or 1 docs-only | Claude Code `claude-opus-5-6` high | Codex `gpt-6.3-astra` xhigh |
| `XL` | 2, or 1 docs-only | Claude Code `claude-opus-5-6` high | Codex `gpt-6.3-astra` xhigh |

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
alone, with Astra `high` as its fallback. A PR two seats already reviewed keeps both. Every round of an
enrolled PR records its arm.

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
`too few level S reviewers could run: gpt-6.3-astra high (codex hit its usage limit; resets 2026-11-18T03:00:00Z)`.

A seat's new model, as when a higher level seats another, settles the open
findings of the one it replaces.

`--if-needed` first asks whether a round is due, and otherwise prints why not and `next done`.
None is when a review with nothing open counts on the pushed head, and nothing it flagged awaits a `Maintainer:`
entry in `## Decisions` naming each `## Review` item's `path:line` (a contributor's PR must have nothing flagged), or when such a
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
findings are open. The reviewer reaches its model as the user's own CLI does:
Claude Code keeps `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, and its
cloud providers' `CLAUDE_CODE_USE_*` switches and settings, so a gateway such
as CLIProxyAPI, Bedrock, Vertex, or Foundry works, and Codex keeps
`CODEX_CA_CERTIFICATE` and sends its requests to the gateway set by
`OPENAI_BASE_URL`. Without it, Quest reads Codex's `config.toml` (in
`CODEX_HOME`, else `~/.codex`), using active profile settings over top-level
settings. A selected custom `model_provider` is carried into every turn with
the variables its `env_key` and `env_http_headers` name. Codex runs its auth
command from the config's directory with the reviewer's explicit environment allowlist and the selected provider's named credential variables.
Codex skips its login check unless the provider sets `requires_openai_auth`.
For Codex's default OpenAI provider, Quest carries the config's
`openai_base_url` as it does `OPENAI_BASE_URL`. The config setting requires
an HTTP(S) URL without userinfo.
Since the provider travels in Codex's arguments, a field that may hold a
literal credential, such as `experimental_bearer_token`, `http_headers`, or a
query parameter other than `api-version`, is an error, as are an auth command,
directory, or argument in the checkout under review and an unset `env_key`. It uses the CLI's own stored login; the credential the
CLI reads from the environment (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or
`CLAUDE_CODE_OAUTH_TOKEN` for Claude Code, `CODEX_API_KEY` or
`CODEX_ACCESS_TOKEN` for Codex) passes only when the CLI has no stored login or
a gateway or provider is set. A provider's own keys (`ANTHROPIC_AWS_API_KEY`,
`ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_AUTH_TOKEN`) pass only while a
gateway or provider is set. Claude Code never sends its stored login to a
gateway: with `ANTHROPIC_BASE_URL` set and no cloud provider, it needs
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or an `Authorization` header in
`ANTHROPIC_CUSTOM_HEADERS`, else it cannot run. Codex needs `CODEX_API_KEY`
or `CODEX_ACCESS_TOKEN` with a gateway set by `OPENAI_BASE_URL` or
`openai_base_url`. It skips its login check, which never asks the gateway. Under
`CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`, as in a T3 Code session, `quest review` drops every
Claude Code gateway, provider, and credential in the environment, since the
host set them, and reviews on the stored login.
Variables that would change the reviewer's plugins,
permissions, model, or configuration stay stripped.
A logged-out error names the profile the CLI checked, `CLAUDE_CONFIG_DIR` or
`CODEX_HOME`, or the default when unset, and any gateway or provider.
```sh
quest review                                  # round 1 against origin's default branch
quest review --responses .tmp/responses.md    # round 2: the new head, with fixes and refutations
quest review 42                               # an open PR, without checking it out here
quest review --base origin/release --new      # a new session against another base
quest review --size S --harness claude         # an S PR, with no record in its body, that only Claude reviews
quest review --branch quest/m1/foo --responses .tmp/responses.md  # a detached checkout of that branch's head
quest review accept 42 --reason "Out of scope." --user-asked      # the findings the user picked to accept
quest review range --base v1.2.0 --head v1.3.0 --seat claude/claude-opus-5-6/high  # an audit that records nothing
```

`quest review`, `quest review accept`, and `quest review range` each take only their own flags, after their name.

Every turn reviews only the branch's own change, from the merge base of `HEAD`
with the base's tip, so a branch behind its base draws no findings on code the
base gained since, which a diff against its tip shows as reverted.
The first round explores the change once. Each reviewer gets the range and a file
of its diff, written with flags that keep the checkout's config and the head's
`.gitmodules` and `.gitattributes` from hiding a change, the base's agent instructions for the
subdirectories it touches, and any earlier findings and responses up front.
What stays the same across PRs goes in the system or developer instructions instead, where the
prompt cache keeps it from one review to the next: Quest's shared review rules
(`packages/cli/assets/REVIEW.md`), the rating scales, the base's root `AGENTS.md` and `CLAUDE.md`, and its
`REVIEW.md`, if any (which adds to the shared rules and takes precedence). They
also ask the reviewer to name each contract the change alters and search past
the diff for the dependents left on the old one. `codex exec --output-schema`
reads the change and reports the verdict in the same turn. Claude Code runs
`/code-review <effort> <merge-base>...HEAD`, which Claude Code (2.1.261 or later) runs in a sub-agent given the
same instructions, then reports in the same session without reading the change again. Both must confirm they reviewed this head.
Quest rejects empty output and JSON verdicts with missing, invalid or negative
confirmation or a zero score without findings. Only an explicit `reviewed=false`
lets another reviewer take over for an incomplete verdict. The local `skipped` line
and `--json` skip detail include the refusal rationale when supplied. Nonempty prose and
other schema errors get one repair turn in the same session. That turn must
confirm review under the same rule and preserve any refusal.
Each review includes a score from 0 to 10 for how ready the
head is to land and one sentence on why: 10 lands as is, 9 leaves only low mechanical nits, 7 to 8 lands after the
findings are fixed, 4 to 6 needs rework, and 0 to 3 is the wrong approach.
Notes never lower the score. A reply without a valid score fails like any
malformed reply. Each finding is high, medium, or low severity, and its body
ends with the fix the reviewer recommends. A high or medium finding holds the
head until a round settles it or the maintainer accepts it. A low one is a
note, printed and recorded for the author to take or leave, never numbered,
answered, or carried to a later round, so a round with only notes passes the
head. A reviewer that would
build the change another way reports that approach as its recommendation, which
informs the author's choice but holds nothing. A score of 9 or 10 with a medium or high finding is invalid.
A clean review passes at any valid score. Later rounds take `--responses`,
the author's fixes and refutations, required after a round with open findings.

Each round with open findings prints `next respond`, and the writer fixes or
refutes them. Once the review stalls it prints `next escalate` with the reason
instead: the writer stops and asks the maintainer to change the approach, accept
the findings, or drop the PR. Where GitHub does not attest the round, `next stop` gives the same reason and advice. A review stalls when a seat has had findings open for
3 rounds in a row in its session, or when a finding is carried forward 2 rounds in a
row. Only rounds finished since the newest PR comment, review, or inline comment by an account with
write access, or the last acceptance, count, so a maintainer's answer restarts the
count, as does `--new`. A token without write access reads no comments, so on your own
fork PR only `--new` restarts it. Nothing locks: an attested round still exits 0 with the usual failing status, and
another round or an acceptance runs without a flag to unlock it. [`quest next`](pull-requests.md#plan-the-next-actions)
asks for the same PR as `review_stall`.

With an ingest token, Quest keeps the highest level any host posted for the PR, so
a fresh clone never reviews it lower. Only runs with verified push access for
the repository ID count. One request reads both that and the PR's writers. A
host that sets neither `QUEST_INGEST_URL` nor `ingest.json` uses local history alone. When
`QUEST_INGEST_URL` is set without a token, or the request times out, loses its connection,
or returns HTTP 5xx or 403 (a repository Kixel Quest does not serve, or one the
token's holder cannot push to), Quest warns and does the same. Other
failures, including any other HTTP 4xx, invalid configuration and malformed
results, stop the review.

The same answer carries what other hosts' reviews of the PR settled and left open.
A round drops this clone's findings that another host settled, and also settles those the
latest run on another host left open, posting each outcome to the round that raised
it. When either changes the list, the round first stops and prints every open
finding with its new number, and takes `--responses` only once it has. `--new` drops
the other host's findings too, and `quest review accept` takes none of them.

### Claude Code's sandbox

Every Bash command a Claude reviewer or its subagents run is confined by Claude Code's own sandbox (`bwrap` on
Linux, Seatbelt on macOS), while the CLI itself still reaches its model. A command:

- writes nothing but the session's temporary directory: the checkout, its shared
  Git directory, and the diff files are read-only
- reaches no network and no Unix socket
- finds the home, runtime, and temporary directories hidden but for the checkout, its Git directory,
  the patch directory, selected program directories on `PATH` (such as those for Git and ripgrep),
  and the sources Cargo, rustup, Bun, pnpm, and Go keep, and
  never sees quest's own review state or a login that a
  variable such as `CLAUDE_CONFIG_DIR` or `CODEX_HOME` keeps elsewhere
- inherits only plain variables such as `PATH`, `HOME`, and the locale, and the Git settings quest makes for a detached checkout

The file tools run outside the sandbox, so Claude Code's rules limit them to
the checkout, the diff files, those sources, `/usr`, and `/nix/store`, by where a symlink leads.

On a PR whose author can push to the base, any command runs that way,
pipelines and loops included. A script the change holds could then run, but not
write or connect; it could still read, and so print, what your user can read
outside the hidden directories, such as under `/etc`. On a contributor's PR, or where no PR names an author (as before one
opens), a command must also be one Claude Code judges read-only (`dontAsk`), so
nothing the change holds runs.

Linux needs `bwrap` and `socat` on `PATH`. Where the sandbox cannot start, or the checkout holds the home
directory, Claude Code counts as unavailable and its seat passes on. Windows has no such sandbox, so a
writer's local review can still use Claude Code in `dontAsk` mode, while a contributor PR fails closed and
waits for a sandboxed seat. Codex's MXC sandbox is checked independently, so Codex remains available on
Windows when MXC passes the same checks as on Linux and macOS.

### Settling earlier findings

The first seat's next round settles every open finding, the second's included. One it keeps
open still counts for the reviewer that raised it, and the report ends its line
with `(raised by codex second)`. On a contributor's PR, only the reviewer that
raised a `Security pass:` finding settles it, whatever seat it sits in, so no
reviewer dismisses a threat another found; both run every round
there. A run that cannot seat that reviewer stops, and `--new` reviews the whole
change again instead.

Every
prompt lists the findings the branch settled without a fix, those refuted and
those the maintainer accepted, with their reasons, so no reviewer reports them
again, but never a `Security pass:` one; `--new` keeps that list. A later round starts a fresh CLI session and checks only
what changed since the last round's head and its findings (with
earlier finding descriptions in the prompt) when nothing but the head changed: the same
model, effort, and base, a merge base the last round's covers, as when the base moved on,
the same applicable `AGENTS.md`, `CLAUDE.md`, shipped shared review rules, and `REVIEW.md`,
and the last round's head still in the clone, which an amend and a prune can remove.
Otherwise it starts a new review session that audits the whole change and still weighs the
responses. A round that would check the head the last round reviewed — or, on a local branch
or verified writer PR, a clean rebase or base merge whose raw
diff from its merge base is identical (with matching instructions and `REVIEW.md`) — when that
round found nothing, runs no reviewer and repeats that round, marked `unchanged` (contributor
PRs always run a fresh security pass on any moved head). A writer PR can also replay a passing run recorded by another host when its new head has the same raw diff from the merge base and the same review instructions and rules. Quest verifies the base branch, level, digests, and absence of open local findings before starting no reviewer turns. The replay carries the source head and preserves flagged decisions in the new status and review record, and `Ask first` gates in the new status. A pass that skipped its second seat repeats without it.
A refutation stands only
when it cites evidence the reviewer can check. Findings are numbered across the
reviewers, in the order the round printed them. The prompt numbers the last
round's findings, and the reply settles each by its number as fixed, refuted,
or still open, with a one-sentence reason; a reply that skips or repeats one,
or keeps more open than it reports, fails like any malformed reply. A first
round's schema has no such list. A seat that settles findings gets
`--responses`; one that settles none is never shown them. Each reviewer's state is kept per PR in the
clone's common Git directory, so a checkout of the same PR continues the
rounds of a review that named it. A takeover replacement starts its own writer review. Before a PR opens, checkout reviews use the branch name.
A review given its PR never inherits a same-named local branch's state.
`--new` starts new review sessions, but continues each reviewer's tally of its findings
on the branch, less those it drops unsettled, unless the saved state is one this
quest cannot read.
`--branch` names the branch instead of the checked-out one, which a detached
`HEAD` requires, such as a checkout of a branch another worktree holds, so its
rounds continue that branch's session.

Git needs the common `.git/config` to read the checkout. Before starting any reviewer,
Quest refuses the review if that file contains HTTP(S) URL userinfo (even a username
alone, which could be a token) or an HTTP `extraHeader`. Remove these entries from the
common config and use a credential helper. The check does not follow includes or inspect
submodule configs.

Codex uses a native permission profile with read-only access to selected paths,
`network.enabled = false`, and an explicit shell environment allowlist. It ignores
execpolicy rules. Before each review, the sandbox must start a command, read an
allowed file, block a write, hide a private file and strip a test variable. If any
check fails, Codex is unavailable. Claude Code uses only read tools and
[Bash in a sandbox](#claude-codes-sandbox). Its instructions say the base's files and
`REVIEW.md` are all it needs, and that it runs no builds, tests, or `quest`
commands. Codex leaves out its skills catalog; it still loads the user's
`$CODEX_HOME/AGENTS.md`, which no setting skips and a separate home would
split the login, so the reviewer is told to disregard it. Claude Code loads no settings files, so
none, even the user's own, loosens its sandbox. Codex skips the user's config,
whose project trust would load the checkout's `.codex/config.toml` and start its
MCP servers outside the sandbox. Whether those flags isolate is up to each
CLI's release, so `just review-sandbox`, in this repository, plants project MCP
servers and hooks for both CLIs on a head, and for Claude Code local settings,
an allow rule, an `env` shell prefix, an API key helper, and a status line. It
runs `quest review` with the installed CLIs and copies of your logins, and
fails if any of it runs, the review trusts a new directory, the reviewer's
flags let the planted rule allow a command, or a planted script its Bash runs
writes, reads a file under `HOME` or an environment variable, or reaches the
network. Claude Code and Codex run with a fresh
`HOME` and disposable CLI profiles. A provider launcher must work in that environment,
including its login status command. A launcher that withholds its
key there can install a `claude-gateway` command, which the suite runs as `claude`; Claude and
anything planted that runs can then see that key. A successful `--version` alone only confirms the CLI
can start. A login with no file to copy, such as one in the macOS keychain, needs the CLI's
credential exported instead: `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `CODEX_API_KEY`. It spends real usage, so CI never
runs it; run it after upgrading any of the CLIs, or from a timer on a signed-in host. It tests
Claude Code and Codex, and that Antigravity obeys the [hook](agents.md) `quest setup` installs, or only those `QUEST_SANDBOX_CLIS` names (comma-separated), fails
if any of them is missing or fails, and ends with each one's exact `--version` and status. The base is fetched first, since
the sandbox has no network. The reviewer follows the base's `AGENTS.md` and `CLAUDE.md`, at the
root and in each directory holding a changed path, never the checkout's, so a
change cannot instruct its own reviewer. Claude Code attaches no file that a prompt names as `@path`, such as an
`@AGENTS.md` import, which would bring in the checkout's copy. Quest's shared review rules always come first and set the default adversarial
stance; the base's `REVIEW.md` is optional, adds repo-specific rules, and takes
precedence where they conflict.

It prints the size and its source, base, and head; the `level`; a `not needed` line when the round skipped the second reviewer; then for each reviewer its
harness, model, and effort, session, round,
an `unchanged` line for a repeated round, or an `accepted` line for a round `quest review accept` repeats, a `usage` line per turn (input tokens, the part read from the prompt cache, and output),
the score, a `recommendation` line when the reviewer would build it another way, the
finding count, then each finding as its number, severity, `path:line`, and title over its
indented body, then `notes` and each note as `- path:line title` over its body, then `earlier` with the last round's head and its findings, each
as its number, disposition, severity, `path:line`, and title over its reason.
After the rounds, `decisions` lists each consequential choice the branch's
rounds flagged unasked (a public API, wire format, or schema beyond the quest's
Plan, a pick between competing designs, or a policy or default shift that no
base quest Plan or writer comment settles; with push access, quest reads the PR's comments,
review bodies, and inline review comments by accounts with write access before
any reviewer runs and gives them to every prompt) as `- <seats> path:line title` over
its body, the seats that flagged it comma-separated (`pick`, `second`).
Decisions take no number or answer and never fail the review; they stay listed
on later runs in this checkout, `--new` included. Another clone does not know
them, so keep them in a writer PR's `## Review`, which `quest next` holds until a
`Maintainer:` entry settles it. The maintainer settles each. Last
come a `record` line and a `next` line. `--json` prints one object, whose
fields `quest schema review` prints: `disposition`, `done`, `respond`, or `unrecorded` when GitHub does not attest the
round, `recordError`, why recording failed or null, `rounds`, one per reviewer, `tallies`, every reviewer's findings across the
branch's rounds, `level`, `skipped`, `unneeded`, the second reviewer the round skipped or null,
`decisions`, the branch's flagged decisions, `accepted`, the acceptance reason under `quest review accept` or null, `stalled` and
`stallReason`, whether and why the review stopped converging, so a `respond` waits for the maintainer, `record`, where the round went or null, and `next`.

Only GitHub validation is required for attestation. The records uploader
checks the host's ingest token and `GET /ingest/repositories` before posting.
A pass or acceptance with a decision hold tries to flush the choices and
reviewer seats before returning. The upload also includes author access,
and changes to agent rules and merge gates.
Given no PR, `quest review` finds the open PR from the branch into the base,
among the upstream's PRs: the one from the repository the base's remote pushes
to, else the only one from another repository whose pushed head the
checked-out `HEAD` contains, as in a maintainer's checkout of a contributor's
fork PR. On GitHub it first sets the `quest review` commit status on the head,
on the GitHub token (`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`), so push
the head first. It sets `failure` for open findings or `success` for a pass
or acceptance in one write. A passing outcome on a
branch with flagged decisions ends with `, decisions`, as in
`Review: passed, decisions`, which `quest pr status` prints as `decisions pending`
and the land gate accepts as a pass. On a writer's PR it then names the
`Ask first` gates the change trips, as in `Review: passed, asks none` or
`Review: passed, asks pivot+irreversible`: `plan_override`, `pivot`,
`trust_boundary`, and `irreversible`. Each reviewer reports them in `askFirst`,
the report prints them as `ask-first`, and one tripped in any round stays with
the branch's review state in that clone. The suffix is missing when a reviewer
of the head judged none, which attests nothing. The gates hold only what lands
with no pick, by [`quest pr ready`](pull-requests.md#land-without-a-pick), and
`quest pr status --json` gives them as `reviewRecord.askFirst`, null when
unattested. An older `quest` or `quest-land` reads no review in a status that
names them.
Open findings keep the unsuffixed failure
format. Choices first flagged in a failed round mark the next pass. The land gate still
reads the `Risk <tier>` descriptions an older `quest` set.
The status targets the diff from the head's merge base with the PR's base. The land gate counts it only from
someone who can push, and a failing one blocks `quest pr land` as any
failed check does. A token that cannot push sets none, printing `; status
skipped: <why>` after the record's URL, and the run exits 1.

It queues the run for `quest records flush` and prints `record
<url>`: the PR, its head, base branch, and merge base, its review level, the run's outcome as the status names it, the version of the `quest` that ran it as `rulesVersion`, and each reviewer's round
with its harness, model, effort, seat (`pick` for the first, then `second` on
two-seat levels, with `third` retained for historical records), session, round number, score and rationale, and findings and notes,
each with its file, line, severity, title, and body. A run names the reviewer it did not need as `unneeded`. Deploy the server with migration 0007 before releasing a CLI that sends it. The status's numeric ID orders one person's reviewer sessions in a seat across hosts.
Beside the run go the outcomes of the findings an earlier posted round
raised that this one fixed, refuted, carried forward, or dropped with `--new`.
A carried or dropped finding is marked `superseded`. Each outcome includes its reason,
names the earlier round's session and number and the finding's place in it,
and goes to the PR that held the finding, even after a replacement PR took
the branch. The queue retains failed uploads across checkout removal. Temporary
failures warn through the records log and wait for another `quest records flush`.
A 401 holds uploads until the ingest token changes, and a 403 backs them off from a minute to six hours.
Unserved repositories and permanent refusals are reported and skipped.
No retry writes a GitHub status. A fork's own PR records against the fork
and uploads only when the destination serves it. Without a destination,
the status alone records the run. Without an open PR, Quest prints
`record skipped: <why>`. If the PR changes during review, recording fails.
GitHub refusing the status prints `; status refused: <why>`.

The rounds are saved before the first GitHub request and marked recorded after the last, so a run whose recording
fails or is interrupted repeats a clean round without a reviewer when run again. Reviews of one branch or PR take turns, in
every worktree of the clone: a later one says who it waits for. On `SIGINT`, `SIGTERM`, or `SIGHUP` the
command stops its fetch or reviewers, removes its private checkout and refs, and exits 128 plus the signal's number. The next
review in the clone removes what a killed one left.

The command exits:

- 0 once GitHub attests the round, whatever it found: `next done` or `next respond`
- 1 when the round finished but GitHub does not attest it (`next stop`: no open PR, the PR's own build, a clean lone
  `--harness` run, a status refused or skipped, or a failed recording), and for other failures, such as a reviewer that crashed twice
- 2 for invalid arguments, which another command line fixes
- 3 when refused, as by a dirty checkout, an oversized contributor's body, a provider's content policy, or an acceptance
  whose conditions do not hold, and when too few reviewers could run to fill the level's
  seats, each not installed, logged out, its login
  rejected, forbidden the model (403), at its usage limit, a rate limit, or capacity, or unable to run on this host, or
  failing any other way but a policy refusal once another model was passed over

An error quotes the first and last lines of a failed CLI's stderr, with credentials removed.
A CLI that ends without a result is retried once, then reported by its phase and how it ended. A reviewer named with `--harness`, `--model`, or `--effort` that
cannot run prints its own error, such as
`error: <harness> hit its usage limit; resets <time>`, where `<time>` is the
reset as an ISO 8601 UTC timestamp, or `unknown` when the CLI named none,
`hit a rate limit` for a provider rate limit, `reported <model> at capacity`
for a model the provider has no capacity for, or `gave up retrying a 429, a
usage limit or throttle` for a gateway's 429 Codex gave up on;
otherwise it prints `error: too few level <level> reviewers could run: <model>
<effort> (<error>), ...`.
Through a gateway that pools accounts, such as CLIProxyAPI, the limit is the
pool's: Claude Code shows its "All credentials for model ... are cooling down",
and Codex counts the first 429 it gives up on, which may be the pool's limit or a
throttle, as passing the seat over for a gateway set by
`OPENAI_BASE_URL` or `openai_base_url`, or a custom `model_provider`, ending the
turn rather than sleeping through the pool's Retry-After.
`/quest-review` runs the rounds and marks the PR ready.

## Review a contributor's PR

Before checking out another contributor's PR, run an installed Quest from outside
any untrusted tree against a clean base checkout.

```sh
quest --root /path/to/base review 42
quest --root /path/to/base review https://github.com/owner/repo/pull/42
```

Given a PR, `quest review` reads any open GitHub one in a private detached worktree. It leaves your
branch, index and files alone, even with uncommitted changes. A number uses the
upstream of `origin` or of the remote in `--base <remote>/<branch>`. The PR's
base repository must have a matching fetch remote, and an explicit base must
match its branch too. Quest pins the verified head at `refs/quest/pr/<number>`
and removes the worktree after review. Use Git object reads such as
`git show <sha>:<path>` for feedback. On takeover, check out only the SHA that
live `quest pr status <pr>` shows as `security-pass clear` or
`exempt`. A new head or body needs a fresh check. Open a writer-owned replacement
PR from that SHA, copy flagged decisions and their reviewer seats into its
`## Review`, add a [`Supersedes: #<original>`](pull-requests.md#supersede-a-pull-request)
line, and link it from the original. Leave the contributor's branch untouched.
[`quest takeover`](pull-requests.md#take-over-a-contributors-pr) does all of it but the flagged decisions.

It takes no `--branch`. `quest review accept <pr>` verifies the PR
and uses its saved rounds without creating a worktree.

[`quest admit --probe`](gate.md) says whether each reviewing CLI can run on a host, with no model call.

## Audit a commit range

```sh
quest review range --base <sha> --head <sha> --seat <harness/model/effort> [--json]
```

One reviewer reads what the head changes from its merge base with the base, under the base's instructions and
`REVIEW.md`, in a private checkout. Both commits must already be in the clone, since nothing is fetched. No branch or
PR holds its findings: it resumes and saves no session, sets no status, and queues only the session's usage. The report names the
base, merge base, and head, then the reviewer's round, with no `record` or `next` line, and `quest schema review range` prints its
`--json` fields. It exits 0 once the reviewer finishes, whatever it found.

## Protected paths

A head's level comes from the PR's size alone, whatever it changes. A change to `.github/workflows/` or `.github/actions/`, on
either side of a rename, is protected, since workflows and actions run on a PR's
branch with the repository's secrets, where a mistake can leak them before any
check catches it. The land gate holds a protected head until a `quest review` of
its own diff passes, and two reviewers read it at every size. A `CODEOWNERS` change also seats two, but no other path is held, and no repository file changes the
list.

In an interactive `/quest-run` session (unless the base's `quest.toml` sets `[repo] auto_merge = false`), clean write-access and reviewed `security-pass exempt` bot PRs auto-merge without a pick unless they hit an `Ask first` gate (irreversible/high-blast-radius changes, dramatic changes in direction, or hard stops); `/quest-run` carries active picks and prompts only when maintainer attention is genuinely needed.

The seat past the first is marked `second` (or `third` in historical
records), in a review track of its own, and a seat whose
model changes starts a new review session.
`--model` and `--effort` override the entry they name (the first unless
`--model` names the other's), which takes the first seat beside the level's other
model, and the one reviewer `--harness` names runs alone.

## Accept open findings

`quest review accept [pr] --reason <text> --user-asked` records acceptance of the findings the
head's last rounds left open, as when the maintainer sides with the author. `--user-asked` attests that the user
picked acceptance, and leaving it out is a usage error. A checkout's own acceptance is for the PR into origin's default branch, so
name a PR into any other. It
runs no reviewer: it repeats each reviewer's last round of
the last reviewed diff against this base, sets the `quest review` status to
`success` with `findings accepted`, and queues the rounds with each finding
deferred for the given reason on every PR holding it. It is refused when no round
reviewed that diff, when a level that needs a second reviewer lacks its
round, when a round not run alone under `--harness` ran at a lower level than
the head needs, as after a resize or a lone `--harness` run that raised the
level, which takes another review, or when there is no open finding. Rounds that ran at `--size` are held to that size. A lone `--harness` run cannot stand in for the level's first seat.

After a base merge, `quest review accept` can attest the merged head directly. The
rounds stay on the reviewed commit and the merged head records their reuse. The last
rounds must meet the current review level, and each changed path must have
the same mode and object ID on both sides of the diff as before. The base
instructions and `REVIEW.md` must also match. Reviewers do not read a writer's
PR body, so editing `## Waiting` or `## Validation` does not invalidate their
rounds. A contributor's new head needs its own security pass on the current
PR body. If these checks fail, nothing is
accepted. Review the same target again, passing `--responses <file>` for
open findings.

Its status goes
first, so a token that cannot push records nothing, printing `next stop` and
exiting 1.

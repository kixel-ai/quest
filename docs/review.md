# Review locally

`quest review` has a model no weaker than the PR's writers review the checkout's
committed and pushed branch before it is marked ready for review, picking seats
and effort from its review level: the PR's size. A PR's level never lowers: a smaller `--size` or `--new` keeps the highest
level a run on the PR, or on a head it descends from, reviewed at, while a
later PR that reuses the branch's name from the base, or any PR after one whose earlier PR merged, starts over, and the report's `level` line ends in
`held` when that is why. It needs Git 2.41 or later, whose `--attr-source` keeps a head's
`.gitattributes` from hiding its hunks from the diffs it writes for
reviewers, and is a usage error
before it, except when accepting the same head. `XS` and `S` seat one reviewer, and
`M` and up two of different families. A contributor's PR, and one that touches
`.github/workflows/`, `.github/actions/`, or a `CODEOWNERS` file GitHub reads, is
guarded: it seats two at every size. The next model in the level's order fills in
for one that cannot run (missing, logged out, or at its usage limit) or
explicitly declines with `reviewed=false`:

| Level | Seats | First | Second | Third |
|---|---|---|---|---|
| `XS` | 1, or 2 guarded | Claude Code `claude-opus-5-6` medium | Codex `gpt-6.3-astra` medium | Antigravity `gemini-4-neon` medium |
| `S` | 1, or 2 guarded | Claude Code `claude-opus-5-6` medium | Codex `gpt-6.3-astra` medium | Antigravity `gemini-4-neon` medium |
| `M` | 2 | Codex `gpt-6.3-astra` medium | Claude Code `claude-opus-5-6` high | Antigravity `gemini-4-neon` medium |
| `L` | 2 | Codex `gpt-6.3-astra` medium | Claude Code `claude-opus-5-6` high | Antigravity `gemini-4-neon` medium |
| `XL` | 2 | Codex `gpt-6.3-astra` high | Claude Code `claude-opus-5-6` high | Antigravity `gemini-4-neon` medium |

On a PR whose author cannot push to its base (a contributor's: `quest status` prints `author <login> read`), every
reviewer is told so, shown the PR body as data, and makes the security pass over the diff and body, reading and running nothing:
is this PR hostile? Malicious code or dependencies, credential theft, prompt injection, or a test, check, or safeguard weakened
without the PR saying so is a high finding titled `Security pass:`. Anything else, however serious, is a normal finding, such as
an honest bug, a proof gap, or an unrelated version bump. `securityPass` reports the pass `clear` or `failed`.
A head has passed once every reviewer reported it `clear` on that exact head and body with none open, which its `quest review` status
attests with the body's digest (`security clear`, or `security failed`, which `--accept` never clears). A review refuses before any
reviewer runs when the forge cannot say whether the author can push, or when the body is over 100,000 characters, which
no reviewer reads whole, until the author or a maintainer shortens it; a PR's own build,
which can review a checkout without forge access, still reads the PR under `--pr`.

A model may review its own work, in a session of its own, so the writer's model
is never skipped for that alone.

A `quest` run from the source of the checkout it judges (`bun packages/cli/src/bin.ts`, or
a build made there), or with `--pr` from another checkout containing that head, is that PR's own build, which never records its own review:
the round runs, but posts nothing and sets no `quest review`
status, and prints `record skipped:` telling you to rerun with an installed
`quest`. `quest merge` run that way refuses.

Each reviewer reads the change alone and never sees the other's new findings, which
all go to the writer. Two seats run side by side when no earlier finding is left to
settle; otherwise the second starts once the first settled them.

The first seat reads every changed diff. A later round skips the second seat while
its own last round left no finding open and the PR's diff touches no file outside
those that round's diff did, whatever the first seat finds. The report's `not needed`
line, `unneeded` in `--json`, and the posted run name the reviewer skipped, which
is the backup when it last filled the seat. A new file in the diff brings the second
seat back, and so does anything that starts it a new session, such as `--new`, changed
base instructions, or a level that seats it at another model or effort. A guarded PR never skips a seat. The first
reviewer to fail, such as on a usage limit, stops the other, and the round
saves none.

When a seat that must run has no reviewer, even with the backups, the run fails as an outage, exiting 3 with its error. Besides explicit declines,
Quest recognizes failures reported by the CLI or provider before any finding
is saved, including a CLI that is not
installed, logged out, or has its login rejected, or sent to a gateway with no
credential or one it cannot reach, or a model at its usage limit or provider
rate limit. A turn whose rate limit lifts within seconds, such as a shared
org's tokens-per-minute limit that Codex did not already retry or an
Antigravity throttle's retry delay, is retried in-process first, within a minute of the round's first such failure. Any
reviewer failure but a policy refusal, once another model was passed over, is
an outage too.
The error names each reviewer that could not run, such as
`too few level S reviewers could run: gpt-6.3-astra medium (codex hit its usage limit; resets 2026-11-18T03:00:00Z)`.

A seat's new model, as when a higher level seats another, settles the open
findings of the one it replaces.

A quest branch takes its quest's size, read from the base branch's tip so a
change cannot lower its own review; any other PR, such as a skill's own, takes
the `Size:` line of the `## Models` record in its open PR's body, and a PR with
neither gets M's reviewers. A change that plans work is raised to the largest
size among the quests (including sized epic final tasks) it adds or whose title, `## Goal`, or `## Plan` it
edits, each at the larger of its sizes on the merge base and the head, so an S
PR that adds an XL quest is reviewed at XL, and the report's `size` line
says `planned`; edits to other sections, deleted quests, and permanent READMEs count for
nothing, and acceptance on the same head keeps its rounds' sizes. `--size` overrides all of
them. The first reviewer whose
model is not weaker than any of the PR's writers reviews, which may be a writer's
own model: only Sonnet is weaker, than every other model, so no list names
it, and a review reads the writers only when `--model` names Sonnet. The writers are every model Kixel Quest records the open PR's implementing
and iterating sessions spending on, read with this host's ingest token, in
`QUEST_INGEST_TOKEN` or `ingest.json`,
and the model of the latest turn naming one in the agent
session running the review, read from its transcript, since a writer reviewing
the head it just pushed has not sent its record yet; quest's Claude Code hook
names that session, as for `quest implementer`, and
`CODEX_THREAD_ID` a Codex thread's when `CLAUDE_CODE_SESSION_ID` is unset; in a
Claude Code session the hook did not name, the review fails.
`--exclude-model`
names each model to avoid instead, with every model weaker than it. With no
writer known, none is avoided. `--harness` names the only reviewer instead of
the level's seats, at the model and effort of its first entry whose model is not avoided, and
`--model` and `--effort` override the first seat's or that reviewer's, as a
repository whose `AGENTS.md` names other reviewers needs; a `--model` the list
names, in any spelling such as `openai/gpt-6.3-astra`, runs on its own entry's
harness and effort, passed to the CLI as given, and one it does not at
`--harness`'s first entry. `--exclude-model` and records match
a listed model by any spelling too. A `--harness` run cannot certify a multi-seat level or clear its security pass. A clean lone run stays local and leaves any existing status intact.
Run again without `--harness` to complete the review. It keeps the other
reviewers' sessions for the pick's next run, and refuses while one has
findings to settle, so a head never passes one reviewer alone while the other's
findings are open. Excluding so many models that too few are left to fill the level's seats is an error unless `--harness` names one. The reviewer reaches its model as the user's own CLI does:
Claude Code keeps `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, and its
cloud providers' `CLAUDE_CODE_USE_*` switches and settings, so a gateway such
as CLIProxyAPI, Bedrock, Vertex, or Foundry works, and Codex keeps
`CODEX_CA_CERTIFICATE` and sends its requests to the gateway set by
`OPENAI_BASE_URL`. Without it, Quest reads Codex's `config.toml` (in
`CODEX_HOME`, else `~/.codex`), using active profile settings over top-level
settings. A selected custom `model_provider` is carried into every turn with
the variables its `env_key` and `env_http_headers` name. Codex runs its auth
command from the config's directory in the review's stripped environment.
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
quest review --base origin/release --new      # a new session against another base
quest review --size S --harness claude         # an S PR, with no record in its body, that only Claude reviews
quest review --branch quest/m1/foo --responses .tmp/responses.md  # a detached checkout of that branch's head
```

Every turn reviews only the branch's own change, from the merge base of `HEAD`
with the base's tip, so a branch behind its base draws no findings on code the
base gained since, which a diff against its tip shows as reverted.
The first round explores the change once. Each reviewer gets the range and a file
of its diff, written with flags that keep the checkout's config and the head's
`.gitmodules` and `.gitattributes` from hiding a change, Quest's shared
review rules (`packages/cli/assets/REVIEW.md`), the base's `REVIEW.md`, if any
(which adds to them and takes precedence), and any earlier findings and responses up front. It
also asks the reviewer to name each contract the change alters and search past
the diff for the dependents left on the old one. `codex exec --output-schema`
reads the change and reports the verdict in the same turn. Claude Code does
the same on an independent quarter of PRs. Otherwise it runs
`/code-review <effort> <merge-base>...HEAD`, then reports in the same session
without reading the change again. Both must confirm they reviewed this head.
Quest rejects empty output and JSON verdicts with missing, invalid or negative
confirmation or a zero score without findings. Only an explicit `reviewed=false`
lets the backup take over for an incomplete verdict. The local `skipped` line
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

Rounds are not capped: each one with open findings prints `next respond`, and
the writer fixes or refutes them, or asks the maintainer to accept them, change
the approach, or drop the PR.

With an ingest token, Quest keeps the highest level any host posted for the PR, so
a fresh clone never reviews it lower. Only runs with verified push access for
the repository ID count. One request reads both that and the PR's writers. On a
host with no ingest token, or when the request times out, loses its connection,
or returns HTTP 5xx or 403 (a repository Kixel Quest does not serve, or one the
token's holder cannot push to), Quest warns and uses local history alone. Other
failures, including any other HTTP 4xx, invalid configuration and malformed
results, stop the review.

### Claude Code's sandbox

Every Bash command a Claude reviewer or its subagents run is confined by Claude Code's own sandbox (`bwrap` on
Linux, Seatbelt on macOS), while the CLI itself still reaches its model. A command:

- writes nothing but the session's temporary directory: the checkout, its shared
  Git directory, and the diff files are read-only
- reaches no network and no Unix socket
- finds the home, runtime, and temporary directories hidden but for the checkout, its Git directory,
  `PATH`'s programs, and the sources Cargo, rustup, Bun, pnpm, and Go keep, and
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
directory, Claude Code counts as unavailable and its seat passes on. Windows has no such sandbox,
so there Claude Code runs without it, in `dontAsk` mode for every PR.

### Settling earlier findings

The first seat's next round settles every open finding, the second's included. One it keeps
open still counts for the reviewer that raised it, and the report ends its line
with `(raised by claude second)`. On a contributor's PR, only the reviewer that
raised a `Security pass:` finding settles it, whatever seat it sits in, so no
reviewer or backup dismisses a threat another found; both run every round
there. A run that cannot seat that reviewer stops, and `--new` reviews the whole
change again instead.

Every
prompt lists the findings the branch settled without a fix, those refuted and
those the maintainer accepted, with their reasons, so no reviewer reports them
again, but never a `Security pass:` one; `--new` keeps that list. A later round starts a fresh CLI session and checks only
what changed since the last round's head and its findings (with the review rules and
earlier finding descriptions in the prompt) when nothing but the head changed: the same
model, effort, and base, a merge base the last round's covers, as when the base moved on,
the same applicable `AGENTS.md`, `CLAUDE.md`, shipped shared review rules, and `REVIEW.md`,
and the last round's head still in the clone, which an amend and a prune can remove.
Otherwise it starts a new review session that audits the whole change and still weighs the
responses. A round that would check the head the last round reviewed — or, on a local branch
or verified writer PR, a clean rebase or base merge whose raw
diff from its merge base is identical (with matching instructions and `REVIEW.md`) — when that
round found nothing, runs no reviewer and repeats that round, marked `unchanged` (contributor
PRs always run a fresh security pass on any moved head). A pass that skipped its second seat repeats without it.
A refutation stands only
when it cites evidence the reviewer can check. Findings are numbered across the
reviewers, in the order the round printed them. The prompt numbers the last
round's findings, and the reply settles each by its number as fixed, refuted,
or still open, with a one-sentence reason; a reply that skips or repeats one,
or keeps more open than it reports, fails like any malformed reply. A first
round's schema has no such list. A seat that settles findings gets
`--responses`; one that settles none is never shown them. Each reviewer's state is kept per PR in the
clone's common Git directory, so a checkout of the same PR continues its
`--pr` rounds. A takeover replacement starts its own writer review. Before a PR opens, checkout reviews use the branch name.
A direct `--pr` review never inherits a same-named local branch's state.
`--new` starts new review sessions, but continues each reviewer's tally of its findings
on the branch, less those it drops unsettled, unless the saved state is one this
quest cannot read.
`--branch` names the branch instead of the checked-out one, which a detached
`HEAD` requires, such as a checkout of a branch another worktree holds, so its
rounds continue that branch's session.

The reviewer is read-only: Codex in its `read-only` sandbox, ignoring
execpolicy rules, and Claude Code with only read tools and [Bash in a
sandbox](#claude-codes-sandbox). Its instructions say the base's files and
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
Claude Code, Codex, and Antigravity, or only those `QUEST_SANDBOX_CLIS` names (comma-separated), fails
if any of them is missing or fails, and ends with each one's exact `--version` and status. The base is fetched first, since
the sandbox has no network. The reviewer follows the base's `AGENTS.md` and `CLAUDE.md`, at the
root and in each directory holding a changed path, never the checkout's, so a
change cannot instruct its own reviewer. Quest's shared review rules always come first and set the default adversarial
stance; the base's `REVIEW.md` is optional, adds repo-specific rules, and takes
precedence where they conflict.

It prints the size and its source, base, and head; the `level`; a `not needed` line when the round skipped the second reviewer; then for each reviewer its
harness, model, and effort, session, round,
an `unchanged` line for a repeated round, or an `accepted` line for a round `--accept` repeats, a `usage` line per turn (input tokens, the part read from the prompt cache, and output),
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
fields `quest schema review` prints: `rounds`, one per reviewer, `tallies`, every reviewer's findings across the
branch's rounds, `level`, `skipped`, `unneeded`, the second reviewer the round skipped or null,
`decisions`, the branch's flagged decisions, `accepted`, the acceptance reason under `--accept` or null, `record`, and
`next`.

Only GitHub validation is required for attestation. The records uploader
checks the host's ingest token and `GET /ingest/repositories` before posting.
A pass or acceptance with a decision hold tries to flush the choices and
reviewer seats before returning. The upload also includes author access,
and changes to agent rules and merge gates.
Without `--pr`, `quest review` finds the open PR from the branch into the base,
among the upstream's PRs: the one from the repository the base's remote pushes
to, else the only one from another repository whose pushed head the
checked-out `HEAD` contains, as in a maintainer's checkout of a contributor's
fork PR. On GitHub it first sets the `quest review` commit status on the head,
on the GitHub token (`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`), so push
the head first. It sets `failure` for open findings or `success` for a pass
or acceptance in one write. A passing outcome on a
branch with flagged decisions ends with `, decisions`, as in
`Review: passed, decisions`, which `quest status` prints as `decisions pending`
and the land gate accepts as a pass.
Open findings keep the unsuffixed failure
format. Choices first flagged in a failed round mark the next pass. The land gate still
reads the `Risk <tier>` descriptions an older `quest` set.
The status targets the diff from the head's merge base with the PR's base. The land gate counts it only from
someone who can push, and a failing one blocks `quest merge --land` as any
failed check does. A token that cannot push sets none, printing `; status
skipped: <why>` after the record's URL.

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
Unserved repositories and permanent refusals are reported and skipped.
No retry writes a GitHub status. A fork's own PR records against the fork
and uploads only when the destination serves it. Without a destination,
the status alone records the run. Without an open PR, Quest prints
`record skipped: <why>`. If the PR changes during review, recording fails.
GitHub refusing the status prints `; status refused: <why>` and exits 1.
The command exits 0 once the
round finishes, whatever it found, 2 for invalid arguments or a checkout that
cannot be reviewed, 3 when too few reviewers could run to fill the level's
seats, each not installed, logged out, its login
rejected, at its usage limit, a rate limit, or capacity, or unable to run on this host, or
failing any other way but a policy refusal once another model was passed over,
and 1 for other failures. A reviewer named with `--harness`, `--model`, or `--effort` that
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
quest --root /path/to/base review --pr 42
quest --root /path/to/base review --pr https://github.com/owner/repo/pull/42
```

`--pr` reviews any open GitHub PR in a private detached worktree. It leaves your
branch, index and files alone, even with uncommitted changes. A number uses the
upstream of `origin` or of the remote in `--base <remote>/<branch>`. The PR's
base repository must have a matching fetch remote, and an explicit base must
match its branch too. Quest pins the verified head at `refs/quest/pr/<number>`
and removes the worktree after review. Use Git object reads such as
`git show <sha>:<path>` for feedback. On takeover, check out only the SHA that
live `quest status <pr>` shows as `security-pass clear` or
`exempt`. A new head or body needs a fresh check. Open a writer-owned replacement
PR from that SHA, copy flagged decisions and their reviewer seats into its
`## Review`, add a [`Supersedes: #<original>`](pull-requests.md#supersede-a-pull-request)
line, and link it from the original. Leave the contributor's branch untouched.

`--pr` excludes `--branch`. With `--accept` it verifies the PR
and uses its saved rounds without creating a worktree.

## List the reviewers a host can run

`quest review --reviewers --json` prints every `{harness, model, effort}` a level
seats, and for each harness whether it can run on this host, as a round checks
before its first turn and with no model call: `ready`, or `missing`, `logged-out`,
`unsupported`, `unavailable`, or `limited` (with `model` and `resets`) with its `error`.

## Protected paths

A head's level comes from the PR's size alone, whatever it changes. A change to `.github/workflows/` or `.github/actions/`, on
either side of a rename, is protected, since workflows and actions run on a PR's
branch with the repository's secrets, where a mistake can leak them before any
check catches it. The land gate holds a protected head until a `quest review` of
its own diff passes, and two reviewers read it at every size. A `CODEOWNERS` change also seats two, but no other path is held, and no repository file changes the
list.

In an interactive `/quest-run` session (unless `CONTRIBUTING.md` opts out), clean write-access and reviewed `security-pass exempt` bot PRs auto-merge without a pick unless they hit an `Ask first` gate (irreversible/high-blast-radius changes, dramatic changes in direction, or hard stops); `/quest-run` carries active picks and prompts only when maintainer attention is genuinely needed.

The seat past the first is marked `second` (or `third` in historical
records), in a review track of its own, and a seat whose
model changes starts a new review session.
`--model` and `--effort` override the entry they name (the first unless
`--model` names the other's), which takes the first seat beside the level's other
model, and the one reviewer `--harness` names runs alone.

`--accept <reason>` records acceptance of the findings the
head's last rounds left open, as when the maintainer sides with the author. It needs the `QUEST_USER_ASKED=1` prefix attesting that the user
picked acceptance, and is a usage error without it. It
runs no reviewer: it repeats each reviewer's last round of
the last reviewed diff against this base, sets the `quest review` status to
`success` with `findings accepted`, and queues the rounds with each finding
deferred for the given reason on every PR holding it. It is a usage error when no round
reviewed that diff, when a level that needs a second reviewer lacks its
round, when a round not run alone under `--harness` ran at a lower level than
the head needs, as after a resize or a lone `--harness` run that raised the
level, which takes another review, or when there is no open finding. A lone `--harness` run cannot stand in for the level's first seat.

After a base merge, `--accept` can attest the merged head directly. The
rounds stay on the reviewed commit and the merged head records their reuse. The last
rounds must meet the current review level, and each changed path must have
the same mode and object ID on both sides of the diff as before. The base
instructions and `REVIEW.md` must also match. Reviewers do not read a writer's
PR body, so editing `## Waiting` or `## Validation` does not invalidate their
rounds. A contributor's new head needs its own security pass on the current
PR body. If these checks fail, nothing is
accepted. Review the same target again, passing `--responses <file>` for
open findings.

`--accept` takes no option that would run or reset a round. Its status goes
first, so a token that cannot push records nothing, printing `next stop` and
exiting 1.

## Antigravity, the backup reviewer

`agy` runs on your own Antigravity login with no `ANTIGRAVITY_*` or `AGY_*`
variable, as an agent whose only tools are reading a file and replying, from a
private directory outside any repository holding an export of the head and the
change's diff, with deny rules on commands, writes, web requests, MCP calls,
and reads outside that directory. It compares those rules case-sensitively, so
on macOS it also runs on a home of its own in that directory, holding only a
copy of its login's scope and a link to your keychains, so none of your agy
state or configuration (conversation summaries, `mcp_config.json`) reaches it,
under a Seatbelt (`sandbox-exec`) profile that lets it
read only that directory, the system's libraries, and its own install (under Nix,
its store closure, from which its wrapper starts the real binary), whatever
spelling a path uses (any file's existence and size stay visible); write only
that home, which goes with the turn, as does its transcript; start no program outside its install but `/usr/sbin/scutil`, confined,
to read the proxy settings, and the keychain helper `/usr/bin/security`, which
runs unconfined to read its login;
and connect only
to port 443 and to local ports. There it is passed over while it keeps its login
in a file rather than the keychain, as when signed in over ssh. On
another case-insensitive volume it is passed over, as is an `agy` older than
1.5.18, whose rules miss a path given as a `file://` URI. An `agy` session's spend is
token-max's price for its transcript, read before a macOS turn's temporary home is
removed, or marked incomplete where token-max priced none.

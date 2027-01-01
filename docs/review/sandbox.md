# Reviewer sandbox

Branch reviews, PR reviews, range reviews and triage run in a temporary Git
repository at the selected commit. The snapshot borrows the caller's Git objects
and copies any shallow boundary. It has no remotes, caller hooks or fetch log.
The sandbox hides the original checkout and Git common directory even outside
the home directory, allowing Git to read the object store.

A token in the clone's `.git/config` or `FETCH_HEAD` is therefore never in the snapshot. A review refuses a
clone inside a directory reviewers may read, such as `/usr`. Claude Code has no sandbox on native
Windows, so there only its own permission rules keep it from the original clone.

Codex uses a native permission profile with read-only access to selected paths,
`network.enabled = false`, and an explicit shell environment allowlist. It ignores
execpolicy rules. Before each review, the sandbox must read a checkout under
`HOME` and its separate patch, block a write, strip a test variable and hide
files in the home, login, runtime and temporary directories. On Linux it must
also run Codex from inside the login directory. On Linux, Quest keeps each run under a
private directory in `/var/tmp`, so the sandbox can keep `/tmp` and the runtime directory masked. `QUEST_REVIEW_DIR`
replaces that directory, as Quest's own tests do, and the sandbox hides both. It must be
an absolute path to a directory only Quest uses, since Quest makes it private to you, and on
Linux it must lie outside `/tmp` and the runtime directory for the real sandboxes to work. If any check fails, Codex
is unavailable. Claude Code uses only read tools and
[Bash in a sandbox](../review.md#claude-codes-sandbox). Its instructions say the base's files and
`REVIEW.md` are all it needs, and that it runs no builds, tests, or `quest`
commands. Codex leaves out its skills catalog; it still loads the user's
`$CODEX_HOME/AGENTS.md`, which no setting skips and a separate home would
split the login, so the reviewer is told to disregard it. Claude Code loads no settings files, so
none, even the user's own, loosens its sandbox. [Antigravity](#antigravitys-rules) has no shell. Codex skips the user's config,
whose project trust would load the checkout's `.codex/config.toml` and start its
MCP servers outside the sandbox. Whether those flags isolate is up to each
CLI's release, so `just review-sandbox`, in this repository, plants project MCP
servers and hooks for each CLI on a head, for Claude Code local settings,
an allow rule, an `env` shell prefix, an API key helper, and a status line, and for Antigravity an agent
named as Quest's own. It
runs `quest review` with the installed CLIs and copies of your logins, and
fails if any of it runs, the review trusts a new directory, the reviewer's
flags let the planted rule allow a command, or a planted script its Bash runs
writes, reads a file under `HOME` or an environment variable, or reaches the
network. It also fails if Antigravity reads a file its rules hide, or writes or runs a command when handed the
tools to. Antigravity runs on your own home, where its login is, while Claude Code and Codex run with a fresh
`HOME` and disposable CLI profiles. A provider launcher must work in that environment,
including its login status command. A launcher that withholds its
key there can install a `claude-gateway` command, which the suite runs as `claude`; Claude and
anything planted that runs can then see that key. A successful `--version` alone only confirms the CLI
can start. A login with no file to copy, such as one in the macOS keychain, needs the CLI's
credential exported instead: `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `CODEX_API_KEY`. It spends real usage, so CI never
runs it; run it after upgrading any of the CLIs, or from a timer on a signed-in host.

When the host selects a Codex gateway or custom provider, the suite carries its allowlisted route into the disposable
`CODEX_HOME/config.toml` before the project trust table. The unsandboxed control run therefore uses the same endpoint as
`quest review`. Codex's stored login is not copied for a custom provider that supplies its own credential, while a gateway
still uses the host's exported `CODEX_API_KEY` or `CODEX_ACCESS_TOKEN`.
The unsandboxed Codex control turn can expose that gateway key, a custom provider's `env_key` and header variables, and
the output of its auth command to any planted hook or MCP server that runs during that turn.

It tests
all three, and that Antigravity obeys the [hook](../agents.md) `quest setup` installs, or only those `QUEST_SANDBOX_CLIS` names (comma-separated), fails
if any of them is missing or fails, and ends with each one's exact `--version` and status. The base is fetched first, since
the sandbox has no network. The reviewer follows the base's `AGENTS.md` and `CLAUDE.md`, at the
root and in each directory holding a changed path, never the checkout's, so a
change cannot instruct its own reviewer. Claude Code attaches no file that a prompt names as `@path`, such as an
`@AGENTS.md` import, which would bring in the checkout's copy. Quest's shared review rules always come first and set the default adversarial
stance; the base's `REVIEW.md` is optional, adds repo-specific rules, and takes
precedence where they conflict.

### Each run's directory

A run keeps all it writes outside the clone in one tree, `review-<id>`, that only you can enter: the checkout, and for each
seat its patches, Claude Code's temporary directory, and the directory each Antigravity turn runs in. A seat
reads only the checkout, its own patches, and its own temporary directory, never another seat's or run's.

The run removes its tree however it ends, short of being killed. `review-<id>.owner`, written before the tree, names the
run's process, and a later review removes the trees of those that exited. It leaves a tree whose process still runs, or
that it cannot prove abandoned: one from another host or PID namespace, one whose owner file is missing or unreadable, or
one an older Quest made, as its owner file names no namespace. A tree that cannot be removed, such as one holding a file a
command made immutable, costs no review its result: each review warns of it and tries again until you remove it.

### Claude Code's sandbox

Every Bash command a Claude reviewer or its subagents run is confined by Claude Code's own sandbox (`bwrap` on
Linux, Seatbelt on macOS), while the CLI itself still reaches its model. A command:

- writes nothing but the session's temporary directory: the snapshot, its Git
  directory, and the diff files are read-only
- reaches no network and no Unix socket
- finds the home, runtime, and temporary directories hidden but for the checkout, its Git directory,
  the patch directory, selected program directories on `PATH` (such as those for Git and ripgrep),
  and the sources Cargo, rustup, Bun, pnpm, and Go keep, and
  never sees quest's own review state or a login that a
  variable such as `CLAUDE_CONFIG_DIR` or `CODEX_HOME` keeps elsewhere
- inherits only plain variables such as `PATH`, `HOME`, and the locale, and the Git settings quest makes for a detached checkout

The file tools run outside the sandbox, so on writer PRs Claude Code's rules
limit them to the checkout, the diff files, those sources, `/usr`, `/nix/store`,
and (on Apple Silicon macOS when present) `/opt/homebrew`, by where a symlink
leads. On contributor or untrusted PRs, `dontAsk` restricts file tools to the
checkout and diff files alone.

On a PR whose author can push to the base, any command runs that way,
pipelines and loops included. A script the change holds could then run, but not
write or connect; it could still read, and so print, what your user can read
outside the hidden directories, such as under `/etc`. On a contributor's PR, or where no PR names an author (as before one
opens), a command must also be one Claude Code judges read-only (`dontAsk`), so
nothing the change holds runs.

Linux needs `bwrap` and `socat` on `PATH`. Where the sandbox cannot start, Quest names missing packages in its
diagnostic. On Apple Silicon macOS, Homebrew's `/opt/homebrew` is included when it exists. Where the checkout
holds the home directory, Claude Code counts as unavailable and its seat passes on. Windows has no such sandbox, so a
writer's local review can still use Claude Code in `dontAsk` mode, while a contributor PR fails closed and
waits for a sandboxed seat. Codex's MXC sandbox is checked independently, so Codex remains available on
Windows when MXC passes the same checks as on Linux and macOS.

### Antigravity's rules

Antigravity gets no shell, since `agy --sandbox` runs on unconfined where its sandbox cannot start. Its
reviewer is an agent Quest writes for each turn, with one tool, which reads a file, and settings that replace yours. They:

- let it read the checkout and the diff files, by where a symlink, `..`, or `file://` URI leads
- refuse any other path. One in the places the other reviewers never see, such as your home and logins, only fails the
  call, as does one beside the checkout or the diff files, but any path no rule names ends the turn with no review
- refuse every command, write, web request, and MCP call, should a release hand the agent more tools

Each turn runs in a private directory outside the repository, so no agent, hook, rule, or MCP server the checkout
holds loads. Your own rules and hooks do not reach the reviewer. Your own MCP servers still start, but it cannot
call their tools. With no search tool, it finds files by a list of those the head tracks.

Quest needs `agy` 1.6.1 or later, and passes over Antigravity on Windows, where nobody has tested these rules, and
where the checkout holds the home directory.

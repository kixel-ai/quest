# Reviewer sandbox

Git needs the common `.git/config` to read the checkout. Before starting any reviewer,
Quest checks that file and each worktree's `config.worktree` for HTTP(S) URL
userinfo (even a username alone, which could be a token), HTTP `extraHeader`,
shell credential helpers and inline secrets in helper or SSH commands. It also
checks each `FETCH_HEAD` for HTTP(S) URL userinfo. Remove any such entries
and use a named credential helper. The check skips includes and submodule configs.

Codex uses a native permission profile with read-only access to selected paths,
`network.enabled = false`, and an explicit shell environment allowlist. It ignores
execpolicy rules. Before each review, the sandbox must read a checkout under
`HOME` and its separate patch, block a write, strip a test variable and hide
files in the home, login, runtime and temporary directories. On Linux it must
also run Codex from inside the login directory. Quest stages detached Linux
checkouts and patches under a private directory in `/var/tmp` so the sandbox
can keep `/tmp` and the runtime directory masked. If any check fails, Codex
is unavailable. Claude Code uses only read tools and
[Bash in a sandbox](../review.md#claude-codes-sandbox). Its instructions say the base's files and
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
Claude Code and Codex, and that Antigravity obeys the [hook](../agents.md) `quest setup` installs, or only those `QUEST_SANDBOX_CLIS` names (comma-separated), fails
if any of them is missing or fails, and ends with each one's exact `--version` and status. The base is fetched first, since
the sandbox has no network. The reviewer follows the base's `AGENTS.md` and `CLAUDE.md`, at the
root and in each directory holding a changed path, never the checkout's, so a
change cannot instruct its own reviewer. Claude Code attaches no file that a prompt names as `@path`, such as an
`@AGENTS.md` import, which would bring in the checkout's copy. Quest's shared review rules always come first and set the default adversarial
stance; the base's `REVIEW.md` is optional, adds repo-specific rules, and takes
precedence where they conflict.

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

Linux needs `bwrap` and `socat` on `PATH`. Where the sandbox cannot start, Quest names missing packages in its
diagnostic. On Apple Silicon macOS, Homebrew's `/opt/homebrew` is included when it exists. Where the checkout
holds the home directory, Claude Code counts as unavailable and its seat passes on. Windows has no such sandbox, so a
writer's local review can still use Claude Code in `dontAsk` mode, while a contributor PR fails closed and
waits for a sandboxed seat. Codex's MXC sandbox is checked independently, so Codex remains available on
Windows when MXC passes the same checks as on Linux and macOS.

# Risk

`quest review` reads this file from the base to set each PR's risk tier, as
the README's Risk tiers section describes. Risk is blast radius: who a
mistake in the change reaches before a check or a revert catches it.

`quest` runs development in moq-dev's and Kixel's repositories. What merges
to `main` ships in the next release, which contributors and the maintainer's
hosts install, and a revert ships in the one after. Once production deploys are enabled,
main also deploys the Worker.

Changes to who can read or write a repository, page, or route (including the
middleware in `packages/web/src/index.tsx`) are high. Changes to how the queue
merges or pushes to installed repositories' base branches (`packages/web/src/queue.ts`)
are high too. Credential leaks, private data exposure, and stored record loss
can outlast the deploy that caused them.

Who relies on what here:

- Every agent session in those repositories loads the rules and skills under
  `assets/`, and acts on their wording with no check in between.
- The Worker imports core and GitHub types and readers from the shared workspace package.
- Skills, Kixel Code, and scripts parse the records `quest` writes into PR
  bodies and sends, and the output of `quest status`, `quest usage`, and
  `quest unblocked`.
- The reviewer's sandbox and the credentials `quest` passes to the agents it
  starts keep a change from instructing its own reviewer or reaching a
  secret.

Every change that ships behavior is high: a mistake in what a release, the
Worker, the cache Worker, or the kixel.quest server (`packages/server/`,
including its ClickHouse migrations and views) does reaches them before a check or a revert
catches it, and a bug agents act on while its release is live is a risk every
one of them carries. That includes a new or changed command or option or its
output, a bug fix, a new export or a field existing consumers keep parsing, a
dependency or pin bump, an edit to this repository's own agent instructions
(`AGENTS.md`, `CONTRIBUTING.md`, and the rules and skills under `.claude/` and
`.agents/`), and a change to what its CI or check scripts do, which ship in no
release but are the gate every PR lands through; its workflows and actions
are high, as every repository's are. It reaches them
most directly when it:

- Breaks a consumer of an export, a record, or that output: it removes or
  renames one, changes what an existing field or line means or how it is
  written, makes a reader refuse what the previous release wrote, or adds
  what a consumer must now supply. Such a change marks its title with `!`,
  though a `!` for a CLI flag alone is not this.
- Changes when an agent may push, merge, post, or spend without asking,
  or what `quest` plants in a repository or injects into an agent's context,
  such as hook context, skill stubs, and the reviewer's and classifier's
  prompts.
- Changes the reviewer's sandbox or the credentials an agent gets, or
  sends a new kind of data off the host or into a public comment.

Tests, documentation, and a change that only removes plans under `quest/`
change nothing others rely on, so they are low. A change adding to those
plans is at least medium, which `quest review` sets itself. A change under
the `## Low` patterns below is low only when it leaves behavior unchanged,
such as a behavior-preserving refactor; one that changes what
`packages/cli/**` or `scripts/**` does is high like any other.

## Low

A low PR whose author has write access lands without the maintainer's pick
when every path it changes, both sides of a rename, falls under a pattern
below or quest's built-in `quest/`; any other waits for a pick, a dependency
or pin bump included. The tier, not the path, keeps a behavior change out: a
pattern only says where a low change needs no person. Only a PR the
maintainer picks changes this list, proposed with `quest usage`'s numbers for
the pattern: its PRs merged, the culprits among them, and their wait on a
person.

- `test/**` - only tests, their fixtures, and benchmarks, which no release
  ships
- `packages/cli/**` - CLI code a low change leaves behaving the same, such as
  a rename inside a module, a simplification, or a comment-only change
- `scripts/**` - check and build scripts a low change leaves behaving the
  same; the ones a release runs to publish are held high below

## High

- `assets/` - the rules, guide, and skills every repository's
  agents load from `quest`, including when they may write remotely or merge
- `SETUP.md` - the install steps agents follow from `main` when a skill
  stub finds no `quest`
- `packages/cli/src/rules.ts` - the rules `quest context` prints and `quest hook`
  enforces on every agent's tool calls
- `scripts/release/installer.sh` - users pipe it to a shell, and a release
  publishes it with its repository and tag filled in
- `scripts/release/installer-release.ts` - it fills in the installer a release
  publishes for users to pipe to a shell
- `scripts/release/release-plan.ts` - decides which merges publish a release
- `scripts/release/release-lock.ts` - determines whether changed lockfile resolutions affect a CLI release
- `justfile` - the production deploy entry point the workflow runs
- `packages/cache/wrangler.jsonc` - sets the cache Worker's routes, owner allowlist, and credential bindings
- `packages/cache/src/` - admits cache readers and writers, mints storage credentials, and signs Nix paths
- `packages/protocol/src/` - verifies the GitHub Actions tokens the cache and server trust, and mints the GitHub App's
  installation tokens
- `packages/web/scripts/deploy.ts` - selects production deploys and applies D1 migrations
- `packages/web/migrations/` - D1 schema changes apply on deploy and do not roll back
- `packages/web/wrangler.jsonc` - the bindings, routes, crons, and Durable Object migrations the deploy ships
- `packages/web/src/auth.ts` - who can sign in and what each session may do
- `packages/web/src/tokens.ts` - each person's GitHub token, refreshed and sealed, which every read on their behalf uses
- `packages/web/src/installation.ts` - mints the GitHub App's installation tokens, which write to every installed repository
- `packages/web/src/crypto.ts` - the key that seals stored credentials, and the hashes sessions and tokens are kept as
- `packages/web/src/records.ts` - issues and checks the tokens `quest` posts records with, and stores the records
- `packages/web/src/webhook.ts` - checks GitHub's signature, the only thing between a forged event and the queue
- `packages/web/src/visible.ts` - the one rule that keeps a private repository's data off another person's pages
- `packages/web/src/risk.ts` - decides which pull requests land without the maintainer's pick
- `packages/web/src/review-posts.ts` - decides which review uploads may govern a merge
- `packages/web/src/rounds.ts` - decides which review records count for a merge without a pick
- `packages/web/src/nix.ts` - who may read the private Nix cache and push to every Nix cache, holding their B2 write keys
- `packages/web/src/oidc.ts` - verifies the GitHub Actions tokens that stand in for a Nix cache write key
- `packages/web/src/mbx.ts` - decides which jobs get an mbx cache key, minted with a B2 key that can mint one for any bucket
- `packages/web/src/narinfo.ts` - signs what the Nix caches serve, with keys every machine using them trusts

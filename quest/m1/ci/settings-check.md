# [L] Kixel Quest checks every repository's GitHub settings and pages on drift

## Goal

Kixel Quest holds the standard for every managed repository's GitHub settings
in moq-dev and kixel-ai: branch, tag and release rulesets with their bypass
actors, merge settings, and Dependabot. It checks a repository as soon as a
`repository_ruleset` or `repository` webhook says something changed, and once
a day it sweeps every repository, which covers missed deliveries and new
repositories. Drift emits a `warning` alert into Kixel Quest's [alert hub](/quest/m0/alerts/README.md)
under reserved `namespace = 'settings'` (`source = 'check'`, `fingerprint = rule`),
deduplicated until the drift clears (auto-resolving once a sweep or webhook confirms compliance).

Non-goals:
- Fixing drift; that is [settings-apply](/quest/m1/ci/settings-apply.md).
- Checks that need a repository's contents or Nix, such as workflow runner
  labels, the mbx version, and dev-shell `stdenv.cc`. Those stay in
  host configuration' `bin/repo-settings`, which runs them on a a Linux host timer.

## Plan

Decided 2026-11-27 (maintainer, /quest-plan in a host configuration /quest-run):

- ✅ Kixel Quest runs the check with its own `kixel-quest` App. Rejected:
  - a new dedicated App whose key sits on a Linux host;
  - copying the `kixel-quest` key to a Linux host.

  The App already has Administration write, which GitHub requires before it
  shows a ruleset's bypass actors.
- ✅ The rules move here from host configuration' `bin/repo-settings` (rejected: Kixel
  Quest reading rules that host configuration exports, which leaves two runtimes on one
  table). This replaces the CI epic's earlier Rulesets decision.
- ✅ Webhooks plus a daily sweep (rejected: the daily sweep alone).
- ✅ Page through the existing `ALERT_WEBHOOK` (rejected: a card on Kixel
  Quest's overview; both). Amended 2026-11-30 (maintainer, `/quest-plan`, see
  [alerts epic](/quest/m0/alerts/README.md)): emit `warning` alerts under
  `namespace = 'settings'` (`source = 'check'`, `fingerprint = rule`) into the
  unified alert hub instead of bypassing directly to `ALERT_WEBHOOK`, so drift
  flows through deduplication, `/alerts`, [Web Push](/quest/m1/web-push.md),
  and [alert triage](/quest/m1/alert-triage.md) even after routine Discord forwarding is disabled.
- ✅ Derive each repository's expected merge and release rulesets from its
  `quest.toml` `[repo]` table. This folds in host configuration'
  `quest/m0/repo-settings-toml.md`. A repository without `quest.toml` keeps
  the standard that `bin/repo-settings` encodes today.

Recommendations:

- Read the `[repo]` schema kixel-ai/quest ships (`packages/core/src/core/manifest.ts`):
  `merge` names the branch PRs merge into (`main` when unset), and `stable`
  names the promoted release branch (`stable` when unset, amended 2026-12-01 from
  optional `release`). Protect both `merge` and `stable` on every managed repository.
- Port the rule tables and their comments from `bin/repo-settings` on
  host configuration' main at the time of the port. Keep each rule's stated reason,
  since the reasons are what let a reader judge drift.
- A managed repository is every repository in moq-dev and kixel-ai, less
  advisory forks. An installation token lists only the repositories its
  installation covers, so a private repository left out of a `selected`
  installation is invisible to the sweep. Install the App on all repositories
  in both orgs (a `Maintainer (action):` item while moq-dev's installation is
  `selected`). Have the sweep page for each managed org whose installation
  is missing, suspended, or has a `repository_selection` other than `all`,
  rather than skipping what it can't see.
- Read `orgs/{org}/security-advisories` to leave out advisory forks, as
  `repo-settings` does; the App needs Repository security advisories read for
  that. If it lacks it, add a `Maintainer (action):` item to grant it.
- ✅ Decided 2026-11-28 (maintainer, in a moq-dev/moq /quest-run): the standard
  also covers moq-dev/moq's `main branch` ruleset (2420853), which
  `bin/repo-settings` never managed, so drift there goes unnoticed today. It
  holds the merge queue and the GitHub Actions context the queue build reports,
  `Merge queue / CI` once [moq-dev/moq#9880](https://github.com/moq-dev/moq/pull/9880)
  and its stage 2 replace the self-hosted `Queue` context. Read the live
  ruleset at the time of the port rather than this note (rejected: adding it
  to `bin/repo-settings` first, which would be deleted once this lands).
- Validation: for the settings both tools manage, a sweep over both orgs
  reports the same ruleset and settings drift as `repo-settings check` run
  from the maintainer's login on the same day. Separately, a sweep reports
  drift in moq-dev/moq's ruleset 2420853, which `repo-settings` never checks. Edit a throwaway repository's ruleset and verify a `warning` incident opens on `/alerts` within a minute and notifies according to the active triage and notification policy.

## Required

- [Incoming alert hub, nightly run alerts, and Discord forwarding](/quest/m0/alerts/README.md) - receives `settings` drift alerts and routes notifications

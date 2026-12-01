# [M] Isolated release and deploy sandboxes

## Goal

When a repository's protected `stable` branch (named by `[repo].stable` in `quest.toml`, defaulting to `stable`; or a `v*` tag for tag-published artifacts) advances, Kixel Quest dispatches its `quest.toml` `release` / `deploy` tasks (honoring `ignore_paths`, coalesced so deploys never overlap and the newest ref wins) onto a dedicated ephemeral deploy sandbox on a host explicitly opted into deploy for that private repository:

- Fresh clean checkout of the exact protected commit, with zero shared mutable caches, target directories, or disk state from PR or merge-queue CI runners.
- Production and publishing secrets scoped strictly to the repository's protected release ref/environment, injected only into the deploy sandbox and wiped on exit.
- Standardized post-deploy smoke verification (failing the deploy loudly if the live smoke check fails) and emitting a `critical` alert under reserved `namespace = 'deploy'` (`source = 'sandbox'`, `fingerprint = env`) into Kixel Quest's [alert hub](/quest/m0/alerts/README.md) (skipping duplicate `ci` ingestion for Kixel Quest-dispatched workflows per [ci-runs](/quest/m0/alerts/ci-runs.md)) so [alert triage](/quest/m1/alert-triage.md) investigates and opens a fix PR, quest, or inbox prompt.
- Public repositories' releases and deploys, and npm OIDC trusted publishing anywhere, stay on GitHub-hosted runners in protected environments, with Kixel Quest triggering and tracking them the same way.

This automates currently manual deploys (`hang.live`, `moq.dev`, on GitHub's runners as public repositories).

## Plan

Decided 2026-11-26 (maintainer, `/quest-plan`, see the [CI epic](/quest/m1/ci/README.md)):

- ✅ Run secret-holding `deploy` and `release` tasks in a dedicated ephemeral deploy sandbox on opted-in Kixel Quest hosts with zero shared caches and ref-scoped secrets, keeping only npm OIDC on GitHub Actions (rejected: keeping all deploys on GitHub Actions environments, which leaves private repos coupled to GitHub runners and uptime).
- ✅ Decided 2026-11-27 (maintainer, runner audit): the sandbox serves private repositories only; public repositories' releases and deploys are async work that runs on GitHub-hosted runners (rejected: moving them onto our hosts, which spends our CPU on work GitHub runs free).

Implementation notes:

- Preserve the exact security invariant of `kixel.quest`'s current `deploy.yml`: a host must opt into deploy per repository (never implicitly via general CI opt-in), the container/sandbox starts from a clean filesystem every run and is destroyed on exit, and no PR, branch, or queue candidate job can ever lease a deploy slot or read deploy secrets.
- Serialize deploys per `(repository, environment)` in the Repository DO with `cancel-in-progress = false` semantics (wait for the active deploy to finish, then run only the latest pending protected commit).
- **Production deploys wait for `stable` (amended 2026-12-01):** production deploy tasks and workflows (including `kixel.quest`'s `.github/workflows/deploy.yml` and its production environment ref restriction) trigger ONLY when `stable` (or a release `v*` tag) advances outside `ignore_paths`, never on `main` pushes—so production always waits for manual promotion to `stable` and `release-gate` checks. Optional staging/dev environments may still deploy continuously from `main` only when explicitly declared as a separate non-production environment.
- For repos with `npm` OIDC publish tasks (`nix = false` / `provider = "github-oidc"`), trigger the thin shared GitHub Actions publish workflow only after `stable` has landed and non-npm release checks have passed.

Tests: against a local Worker and stub host, verify a push to `main` NEVER triggers a production deploy (only staging if explicitly configured); a push to `stable` touching only `ignore_paths` skips deploy; a qualifying push to `stable` touching code runs one deploy in a clean sandbox and passes its smoke step; two rapid `stable` pushes serialize so the second runs once on the newest commit; a PR or queue branch can never lease a deploy sandbox or access deploy secrets; a host opted into CI only (not deploy) never receives a deploy job; a public repository's release dispatches its GitHub workflow and never leases a sandbox; and a failed deploy or smoke check marks the deploy failed and emits a `critical` alert into Kixel Quest's alert hub for triage.

## Required

- [Coalesced nightly runs and stable merge queue](/quest/m1/ci/nightly-release.md) - gates and advances `stable` before deploy triggers
- [Incoming alert hub, nightly run alerts, and Discord forwarding](/quest/m0/alerts/README.md) - stores and deduplicates `deploy` failure alerts without duplicating Kixel Quest-dispatched workflows

## Related

- [Automated alert and nightly triage agents](/quest/m1/alert-triage.md) - investigates failed deploys and smoke checks emitted into the alert hub

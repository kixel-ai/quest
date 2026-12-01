# [L] Native Linux CI runner on quest host

## Goal

Any Linux host enrolled via `quest host` with CI enabled executes ephemeral isolated CI sandboxes leased directly from Kixel Quest for our GitHub repositories' Linux merge-queue candidates (`gate` for ordinary picks, `release-gate --all` for release picks on any base, by pick classification as amended 2026-12-01) and private repositories' `nightly` tasks, replacing the hardcoded per-repo containers in `host configuration` (`nixos/modules/ci-runners.nix`) and superseding the GitHub Actions JIT runner plan (deleted `quest/m2/ci-runners.md`).

Each CI job runs in an ephemeral Linux container (systemd-nspawn or equivalent user/mount/network namespace isolation) sharing the host's read-only Nix store and `nix-daemon`, weighted in `ci.slice`, with:

- Zero filesystem visibility across neighboring jobs or the host's agent worktrees.
- Capability-based routing (`kvm`, `gpu`, CPU/memory headroom from `quest host` reports) so a job only lands on a host that offers what its `quest.toml` task requires.
- Shared Backblaze B2 `mbx` Rust compilation cache wiring (plus warm local download caches for Cargo, Bun, Go, uv) with strict public/private isolation: public repos read and write only `mbx-public` (only trusted `main`/queue/nightly runs write), and private repos read and write only `mbx-private` with zero cross-reads or cross-writes between public and private.
- Live job state, assigned host, and logs visible on the hosts and queue pages.

## Plan

Decided 2026-11-26 (maintainer, `/quest-plan`, see the [CI epic](/quest/m1/ci/README.md)):

- ✅ Replaces `quest/m2/ci-runners.md` so Kixel Quest dispatches Linux merge-queue and nightly CI directly to enrolled `quest host` machines on GitHub repositories without paying GitHub Actions runner/API churn or per-repo NixOS container boilerplate.
- ✅ Shared Backblaze B2 `mbx` Rust cache across repos, strictly isolated between `mbx-public` and `mbx-private` with separate scoped S3 credentials and zero cross-reads (rejected: local-only caches per host; sharing one bucket across public and private; Cloudflare R2, since we have $120k in B2 credits).
- ✅ Never run outside contributors' code on self-hosted `quest host` CI sandboxes, not even inside a picked queue candidate: a read-only workflow on GitHub's runners checks a candidate holding an outside author's PR.
- ✅ Decided 2026-11-27 (maintainer, runner audit): a sandbox runs only merge queue candidates and private repositories' async tasks. Pull requests run no CI, and public repositories' `nightly` runs on GitHub-hosted runners (rejected: leasing PR heads or public nightly runs to hosts, which spends our CPU on checks agents already ran locally or GitHub runs free).

Implementation notes:

- Reuse the container isolation model already proven in `host configuration`'s `nixos/modules/ci-runners.nix` and `nixos/modules/quest-land.nix`: private user/PID/mount/network namespaces, host egress filtering, `/nix/store` + daemon socket via `NIX_REMOTE=daemon`, delegated user systemd manager for `quest gate` scopes, and optional `/dev/kvm` ACL grant only when a task declares `capabilities = ["kvm"]`.
- `src/mbx.ts` mints each GitHub Actions job a 6-hour `mbx-public` key for its OIDC token (README, "mbx cache"). Extend it to the runner's credential for a dispatched job, adding the queue runs this quest lets write (GitHub's merge queue refs get read-only there today), as [the CI contract](/quest/m1/ci/contract.md) does for the Nix cache and as this quest also extends the task result cache's write auth (`packages/web/src/tasks.ts`, README "Task result cache") to accept dispatched `quest host` runner credentials, and add `mbx-private` as a second bucket minted the same way. Provision that bucket with a separately scoped account credential holding `writeBuckets`; the Worker's `MBX_B2_KEY` already mints for any bucket.
- Pass scoped short-lived or repo-visibility-matched B2 credentials only into the cache layer (read-write only on trusted queue and private nightly runs), and never expose `KIXEL_TOKEN`, deploy secrets, or host credentials inside the check container.
- Coordinate CPU/memory headroom between CI sandboxes (`ci.slice`) and agent jobs (`quest gate` / `quest host` admission) so merge queue gates outrank private nightly runs and background agent sessions without starving a host.

Tests: against a fake Worker and fake GitHub with two enrolled hosts (one with `kvm`, one without), verify a real native `quest host` candidate run reads `quest.toml` tasks, executes on the host with more headroom, ingests JUnit and `metrics.json`, and exits cleanly; a task requiring `kvm` lands only on the `kvm` host; a job cannot read a neighboring job's workspace or host agent worktrees; a public repo job receives only `mbx-public` credentials and a private repo job receives only `mbx-private` credentials; neither an outside fork PR nor a candidate holding one is ever leased to a self-hosted CI host; and no job is ever leased for a PR head or a public repository's nightly.

## Required

- [Read quest.toml](/quest/m1/ci/contract.md) - declares each task's commands, caches, and required capabilities
- [Hosts](/quest/m1/host.md) - enrolled Linux hosts, WebSocket lease protocol, and headroom reporting

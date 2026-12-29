# Add arbitre to mkFlake as an exception to its freeze

Status: Partly superseded

Superseded by:

- [Replace the internal-infra feature freeze with a product-leverage bar and prioritize escapes and speed over cost](2026-12-29-vision-leverage-and-verification.md)

Supersedes:

- [Scope reset: public `/quest-run`, frozen internal infra, drop fleet CI & `quest run`, externalize routing & pricing](2026-12-27-scope-reset-and-routing-config.md)

## Record

Decided 2026-12-27 (maintainer, `/quest-plan` after an empirical Mise/jdx spike): ✅ Add [`arbitre`](https://github.com/jdx/arbitre) to `quest.lib.mkFlake`'s `.github/` lint tools beside `actionlint` and `zizmor`, and switch this repository's workflow lint to it (rejected: packaging `arbitre` for `quest` only without exposing it in `mkFlake`; pinning it in `mise.toml`, which would require `mise` on Linux CI and agent hosts).

This excepts one lint package from the scope reset's freeze on new internal-infrastructure features. The rest of that decision, the freeze included, stands. `arbitre` replaces both linters with one faster binary (0.11s against 0.24s on `quest`), honors `# zizmor: ignore[...]` comments, and understands `job.workflow_repository`, `job.workflow_sha`, `uses: $/...`, and self-hosted runner labels without a config of workarounds.

`actionlint` and `zizmor` stay in `mkFlake` so downstream repositories can migrate one at a time.

# Replace the internal-infra feature freeze with a product-leverage bar and prioritize escapes and speed over cost

Status: Current

Supersedes:

- [Scope reset: public `/quest-run`, frozen internal infra, drop fleet CI & `quest run`, externalize routing & pricing](2026-12-27-scope-reset-and-routing-config.md)
- [Add arbitre to mkFlake as an exception to its freeze](2026-12-27-arbitre-in-mkflake.md)

## Record

Decided 2026-12-29 (maintainer, `/quest-plan` after `VISION.md` and `AGENTS.md` audit):

- **Product-leverage bar replaces the blanket internal-infra freeze:** ✅ Keep `packages/server`, `packages/land`, `packages/cache`, and `quest test` / `mkFlake` lean in this monorepo without a blanket feature freeze, building or rewriting only what compounds product-repo velocity, proof strength, or reliability (such as blast-radius containment in `packages/land` and release canary/rollback workflows) and deleting the rest. The 2026-12-27 bans on a custom fleet CI platform/pull workers/log viewer, `quest run` / `just` replacement, `kix` / agent-cloud replacement, and compiled quota hacks stand unchanged, and Buildkite is dropped following [the Buildkite vs GHA spike](/docs/spikes/buildkite-vs-gha.md) (rejected: keeping the blanket internal-infra freeze and filing ad-hoc freeze exceptions).
- **Escapes and wall-clock speed ahead of token cost:** ✅ Drop `VISION.md`'s *"Review and coordination must cost less than writing product code"* cap and judge benchmarks and experiments on 7-day `## Caused by` escapes, wall-clock cycle time/rounds, and fixed findings—never pinching tokens at the expense of quality, verification depth, or shipping speed (rejected: keeping cost-first framing in `VISION.md` and `AGENTS.md`).
- **Explicit local-break vs deployed expand-contract rule in `AGENTS.md`:** ✅ Break local CLI flags, formats, and single-repo state directly with zero shims (versioning local cache filenames only when concurrent host binaries share them), while deployed wire/storage boundaries (`packages/server` ClickHouse/ingest, `packages/cache`, fleet-skewed CLI flags referenced by skills) use expand-contract (`server-skew`, `schema-migrate`) and delete the legacy half once rolled out (rejected: keeping the blanket *"no migrations or shims"* wording that contradicted `server-skew` and ClickHouse migrations).

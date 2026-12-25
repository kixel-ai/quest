# [M] Build zero-dep schema combinators in protocol and replace hand-rolled validators

## Goal

Replace ~1,500 lines of hand-rolled runtime JSON validators and duplicated JSON Schemas across `protocol`, `core`, `cli/review`, and `land` with one zero-dependency declarative schema combinator module in `packages/protocol/src/schema.ts` that derives TypeScript types, field-path runtime errors, strict JSON Schemas, and a `quest --schema <command>` CLI output inspector.

Non-goals: adding third-party schema dependencies to `@kixel-ai/quest-protocol` or changing existing wire payload shapes.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ build a tiny zero-dependency declarative schema combinator module in `packages/protocol/src/schema.ts` deriving TypeScript types (`Infer<S>`), strict field-path runtime validation, strict JSON Schema (`additionalProperties: false`), and `quest --schema <command>` (rejected: adding Zod v4 as a runtime dependency to `packages/protocol` / `packages/core` / Cloudflare Worker `packages/cache`).

Implementation:

- **Declarative schema combinators (`packages/protocol/src/schema.ts`)**:
  - Build composable zero-dep primitives (`s.object` strict by default, `s.array`, `s.string`, `s.integer`, `s.number`, `s.boolean`, `s.literal`, `s.enum`, `s.nullable`, `s.optional`, `s.union`, `s.refine`) plus domain atoms migrated from `packages/protocol/src/parse.ts` (`sha`, `repository`, `instant`, `ordinal`, `score`, `roundId`, `lines`).
  - Expose `Infer<S>` for compile-time TypeScript types, `parse(schema, value, label)` producing exact field-path errors (e.g., `malformed review state: sessions[0].rounds[1].score`), and `toJsonSchema(schema)` emitting Codex/Claude/Agy-compatible strict JSON Schema (`additionalProperties: false`, every property required where strict mode needs it).
- **Eliminate dual schema/validator duplication**:
  - Migrate `packages/cli/src/review/verdict.ts:18-246`, `packages/cli/src/review/tiebreak.ts`, and `packages/cli/src/review/advise.ts:161-212` so reviewer/advisor JSON Schemas and runtime parsers come from one definition.
  - Replace the opaque 102-line boolean expression in `packages/cli/src/review/state.ts:294-396` (`parseState`) so corrupt state files report the exact failing field path. Use a passthrough/non-strict object mode for the local saved-state schema (allowing unknown keys so a newer `quest` adding a field never causes an older binary sharing `.git/quest/review/` to refuse the file and drop a checkpoint lock on `--new`) and preserve the `storedSize` normalization of retired levels.
  - Migrate hand-written `exact(...)`/`oneOf(...)` validators in `packages/protocol/src/*.ts`, `packages/core/src/{reviews,decisions,record,alerts,host-metrics,subscription-quota}.ts`, and `packages/land/src/land-watch-landing.ts:44-67` onto the combinators, preserving strict validation semantics.
- **Machine-readable CLI output schemas (`packages/cli/src/commands/cli.ts`)**:
  - Register `--json` output schemas on read commands and expose `quest schema <command>` (or `quest --schema <command>`) printing the exact JSON Schema from code, replacing fragile hand-maintained field lists in `--help` descriptions (such as `packages/cli/src/commands/quest.ts:360-362`).
- **Tests**: add property and unit tests in `packages/protocol/test/schema.test.ts` verifying round-trip validation, strict extra-key rejection, field-path diagnostics, and exact JSON Schema output against existing reviewer/advisor schema tests, plus CLI schema-command tests in `packages/cli/test/`.

## Related

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - consumer of review state and verdict schemas
- [Serve typed POST /ingest/pr-state on packages/server under QUEST_INGEST_TOKEN](/quest/m1/cli-redesign/server-pr-state-endpoint.md) - uses `@kixel-ai/quest-protocol` codecs

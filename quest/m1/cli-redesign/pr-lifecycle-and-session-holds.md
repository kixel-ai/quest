# [M] Consolidate PR lifecycle under quest pr with session-bound holds

## Goal

Consolidate PR lifecycle commands (`iterate`, `ready`, `release`, `merge`, `status`) under `quest pr <verb>`, resolve hold tokens automatically from local session state, and make `ready` and `land` atomic so agents stop juggling opaque GraphQL tokens, leaking `## Waiting` sections on starter-held drafts, or hitting self-hold refusals.

Non-goals: changing `quest gate <cmd>`, changing PR-body mutators (handled in [pr-body-codec-and-mutators.md](/quest/m1/cli-redesign/pr-body-codec-and-mutators.md)), or adding single-PR `quest next` filtering (handled in [next-single-pr-json-and-exit-codes.md](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md)).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ consolidate PR lifecycle verbs under `quest pr <verb>` (`hold`, `handoff`, `ready`, `release`, `land`, `status`, alongside `view`, `list`, `create`, `edit`, `comment`, `resolve`), rename `quest start --release` to `quest start --abort`, resolve session-bound hold tokens automatically from local hold storage, make `quest pr ready` always drop settled `## Waiting` and release the hold by default (`--keep-hold` opt-in), and make `quest pr land` auto-release the calling session's own hold (rejected: keeping `quest merge`/`quest status` top-level; keeping all existing top-level verb names).

Implementation:

- **Dedicated durable session-to-token store (`packages/cli/src/pr/session-holds.ts`, `packages/cli/src/pr/hold.ts`)**:
  - Do **not** rely on the telemetry outbox in `packages/cli/src/pr/hold-owners.ts` (`recordHold` writes nothing when no ingest target is configured at line 178, and `settle()` deletes records once posted whenever `process === null`—including Antigravity, Codex app-server, and handed-off holds—or for unserved repositories at lines 253–285).
  - Persist a separate local session-to-token index under `$XDG_STATE_HOME/quest/session-holds/` keyed by `(repository, number, harness, session)` unconditionally on `quest pr hold`, independent of telemetry configuration or process liveness, and remove entries only on `quest pr release`, `quest pr land`, or explicit stale cleanup.
  - Auto-resolve the calling session's token from this store whenever `--token` is omitted. Keep explicit `--token <id>` for cross-host handoffs, and expose `quest pr handoff <pr>` to mark the telemetry hold handed off and print the token for cross-host dispatch (replacing `quest iterate <pr> <token> --hand-off`).
- **Consolidated `quest pr` commands (`packages/cli/src/commands/pr.ts`, `packages/cli/src/commands/quest.ts`, `packages/cli/src/main.ts`)**:
  - Move `iterate` → `quest pr hold <pr> [--takeover=starter|ended]`, `ready` → `quest pr ready <pr> [--keep-hold]`, `release` → `quest pr release <pr>`, `merge` → `quest pr land <pr> <sha> [--squash|--rebase|--auto|--direct]` (taking the 40-char SHA positionally or via `--land`), and `status` → `quest pr status <pr...>`. Remove the superseded top-level registrations from `COMMANDS` in `packages/cli/src/main.ts`.
  - Rename `quest start --release <quest>` to `quest start --abort <quest>` so "release" has only one meaning across the CLI.
  - Fix the silent no-op in `packages/cli/src/pr/hold.ts:169` (`if (hold && handedBack(fresh.body))`) so `quest pr ready` always drops settled `## Waiting` (failing loud if an open `Maintainer:` wait remains unless cleared), whether starter-held or label-held, and releases the session's hold unless `--keep-hold` is passed.
  - Make `quest pr land` automatically release a hold owned by the calling session before landing, refusing only when *another* session holds the PR.
- **Telemetry role attribution**: [drop-transcript-forensics.md](/quest/m0/drop-transcript-forensics.md) (`m0`) deletes `packages/cli/src/telemetry/transcript.ts` and `addQuestCommand()` in favor of explicit `quest records route --role`, review pins, and branch prefixes (no transcript parser updates needed once it lands).
- **Skills, docs & cross-repo follow-up**:
  - Update `packages/cli/assets/AGENTS.md`, `packages/cli/assets/skills/{start,iterate,review,merge,run,yolo,afk,back,import,finish}.md`, `CONTRIBUTING.md`, `README.md`, and `docs/pull-requests.md`, removing manual hold-token threading prose.
  - **Downstream rollout (`moq-dev/moq`)**: verified both `.github/workflows/dependabot.yml` (`nix build .#quest`) and `.github/workflows/release-remeasure.yml` (`nix build "github:kixel-ai/quest/$rev"` from `flake.lock`) pin `quest` via `moq-dev/moq`'s `flake.lock` rather than floating `main`, so landing here will not break them before their next `quest` flake pin bump. File a follow-up issue in `moq-dev/moq` immediately on merge to migrate both workflows from `quest merge "$PR_URL" --land "$PR_HEAD"` to `quest pr land` alongside that pin bump (and update downstream `CONTRIBUTING.md` references).
- **Tests**: update and add tests in `packages/cli/test/` covering durable session-to-token persistence without telemetry configured and for `process: null` sessions (Antigravity / Codex app-server), auto-token resolution, starter-held `quest pr ready` clearing `## Waiting`, `quest pr ready` releasing by default, `quest pr land` auto-releasing caller's own hold while refusing another session's, and `quest start --abort`.

## Related

- [Replace PR-body regex scrapers with a typed codec and atomic quest pr mutators](/quest/m1/cli-redesign/pr-body-codec-and-mutators.md) - adds `quest pr decide` and `quest pr caused-by`
- [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - standardizes `quest pr status --json` and exit codes
- [Unify session identity across harnesses and simplify routing](/quest/m1/cli-redesign/session-identity-and-routing.md) - shared session lookup for auto-tokens
- [Guard active merge-queue picks in quest iterate and stop writer thrash loops](/quest/m0/iterate-queue-guard-and-thrash.md) - queue guard applies to `quest pr hold`
- [Drop transcript forensics and decision attribution and route session roles explicitly](/quest/m0/drop-transcript-forensics.md) - replaces transcript command recognition with explicit `--role` and branch-prefix attribution

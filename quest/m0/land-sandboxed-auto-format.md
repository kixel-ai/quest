# [M] Add opt-in sandboxed [land.format] auto-format repair for non-protected PRs

## Goal

Eliminate formatter-bump merge-queue cascades (such as [kixel-ai/quest#2548](https://github.com/kixel-ai/quest/pull/2548)'s Biome bump causing four unrelated in-flight PRs—[#2595](https://github.com/kixel-ai/quest/pull/2595), [#2666](https://github.com/kixel-ai/quest/pull/2666), [#2685](https://github.com/kixel-ai/quest/pull/2685), and [#2683](https://github.com/kixel-ai/quest/pull/2683)—to drop on `format` in the queue) by adding opt-in `[land.format]` in `quest.toml` that runs the base's formatter inside `quest-land`'s existing credential-free `--generator` sandbox on PR-modified non-protected files when only declared format units fail, and auto-requeues non-protected writer PRs with zero LLM spend.

Non-goals: carrying `quest review` across auto-format commits on protected paths (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`), adding host-side AST equivalence verifiers, running auto-format on contributor PRs, or formatting files the PR did not modify.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` merge-conflict & CI failure audit): ✅ add opt-in `[land.format]` in `quest.toml` running inside the existing `--generator` sandbox strictly on non-protected writer PRs when every failing queue unit is in `[land.format].units`, staging only files the PR already modified (excluding protected paths), and always handing back any PR touching a protected path to `/quest-review` (rejected: adding a host-side AST/formatting diff verifier to carry review on protected paths; skipping sandboxed auto-format).

Design & security invariants:

- **Manifest schema (`packages/core/src/manifest.ts`)**:
  - Add optional `[land.format]` table to `quest.toml` (read strictly from the base commit, never a PR):
    - `units`: non-empty list of distinct `quest test` unit / check names that represent formatting-only failures (e.g. `["format"]` or `["rustfmt", "ts-biome"]`).
    - `command`: optional argv (`string[]`, non-empty) run from the repository root inside the sandbox; when omitted, defaults to `["quest", "fmt"]` (reusing `[fmt]` / `treefmt` declared on the base, validated by `quest check` just as `[land.generated]`'s `command` is).
- **Strict eligibility gate (`packages/land/src/land-recovery.ts`, `packages/land/src/land-generated.ts`)**:
  - Trigger only on `failed_checks` when **all** of:
    1. The base declares `[land.format]` and `quest-land` has `--generator` configured.
    2. Every failing job reported at least one failing unit, and **every** reported failing unit across all failing jobs is listed in `[land.format].units` (so any compile/test failure alongside a format error hands back immediately).
    3. The PR author is a verified writer (`clearance.trusted` via `checkRepair`, never a contributor PR) and the PR does **not** touch any protected path (`pathProtected(...) === null` and `!changesCodeowners(...)`).
    4. At most **one** auto-format repair per pick (recorded in `retry-<number>.json` / `formatted` state so a broken or non-idempotent formatter cannot loop).
- **Scoped staging outside the sandbox (`packages/land/src/land-generated.ts`)**:
  - Merge `base` cleanly into `head` (if `base` is not already an ancestor of `head`; if merging conflicts, hand back without running the formatter).
  - Run `[land.format].command` inside the existing `--generator` sandbox on the disposable checkout (reusing `checkOut`, timeout, signal handling, and `plainTail` error reporting).
  - Outside the sandbox, using `quest-land`'s private `GIT_INDEX_FILE`, stage **only** regular non-protected files that the PR itself added or modified relative to its merge base with `base` (`git diff --name-only --diff-filter=AM base...head` filtered by `protectedReason([path]) === null && !changesCodeowners([path])`).
  - Reject any unexpected file mode (`160000` submodule, `120000` symlink) or change outside that exact PR-touched file set. If the resulting tree equals `pass.merge^{tree}`, hand back with `the formatter made no changes`.
  - Commit on `[head, base]` (or `[head]` if `base` was already an ancestor), publish via leased push, and requeue (`requeue()` will still verify signals, contributor clearance, and `unreviewedHead`, which passes for non-protected writer PRs and fails closed for protected paths).
- **Dogfood & docs**:
  - Opt `kixel-ai/quest`'s own `quest.toml` in only once the feature ships (or note in the quest whether to enable `[land.format]` in `quest.toml` in a follow-up once `quest-land` is upgraded—keep the manifest schema + daemon code first so existing daemons don't reject a new `quest.toml` key before upgrade!).
  - Document `[land.format]` and its security boundaries in [docs/merge-queue.md](/docs/merge-queue.md) and [docs/ci.md](/docs/ci.md).
- **Tests**:
  - Add parser tests in `packages/core/test/manifest.test.ts`.
  - Add daemon tests in `packages/land/test/land-generated.test.ts` (or `land-format.test.ts`) covering: format-only drop auto-repairs and requeues; mixed format + test failure skips auto-format; edits outside PR-touched files are never staged; protected-path PRs and contributor PRs are refused; symlinks/submodules are refused; second format failure on the same pick hands back rather than looping.
  - Run `just check` and `just test`.

## Related

- [Scope [land.generated] failure triggers and suppress drop noise during regeneration](/quest/m0/land-generated-trigger-scoping.md) - shared sandbox trigger hygiene
- [Fix quest-land step-log isolation, add quest test failure digests, and capture non-quest-test units](/quest/m0/land-step-logs-and-failure-digest.md) - ensures `[land.format].units` are reliably extracted from failed builds

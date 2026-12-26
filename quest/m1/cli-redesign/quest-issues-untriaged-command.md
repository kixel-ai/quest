# [S] Add read-only quest issues command filtering PR-covered issues

## Goal

Provide a deterministic, read-only `quest issues` (`--json`) command that lists untriaged open GitHub issues without the `quest` label — excluding issues already covered by open PRs without misusing the `quest` label and separately surfacing unlabeled open issues already owned by base `quest/` `## Closes` entries — and switch `/quest-import` to call it so import loops stop rescanning PR-covered issues every run.

Non-goals: mutating labels or closing issues from `quest issues`, applying the `quest` label to PR-only inline fixes, treating `Part of #N` references as full PR coverage, or replacing `quest triage`'s sandboxed execution (owned by [confined-import-triage-and-skills.md](/quest/m0/security/confined-import-triage-and-skills.md)).

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ add standalone read-only `quest issues` (`--json`) in `m1/cli-redesign`, count only closing references (not `Part of #N`) as PR coverage, and switch `packages/cli/assets/skills/import.md` to call it after a cross-host transcript audit per `AGENTS.md` (rejected: burying PR-coverage filtering only inside `quest triage`; keeping ad-hoc open-PR cross-referencing in `/quest-import` prose; hiding issues referenced only by `Part of #N`).

Implementation:

- **Coverage computation and quota discipline (`packages/github/`, `packages/cli/src/quest/` or `packages/cli/src/pr/`)**:
  - Read open issues without the `quest` label via cached GET REST reads (`packages/cli/src/sys/response-cache.ts` caches GET REST responses only, not GraphQL), read base `quest/` `## Closes` issue numbers from the default branch using existing quest-tree readers, and fetch open PRs with `closingIssuesReferences`, `body`, `headRefName`, and author association/permission in **one paginated GraphQL query** (never per-PR GraphQL queries).
  - Determine PR coverage strictly from closing references (never `Part of #N`):
    - GitHub `closingIssuesReferences` on open PRs from authors with write access (or any open PR whose `closingIssuesReferences` GitHub resolves — restrict PR-body `Closes`/`Fixes`/`Resolves` parsing to authors with write access so an untrusted contributor PR body cannot silently hide an issue from triage), and
    - `## Closes` entries in quest files added/edited by open `quest-import/*` and `quest-plan/*` PRs opened by writers (fetched via cached REST diff/files reads).
  - Partition open unlabeled issues cleanly with explicit precedence (**`ownedInBase` wins over `coveredByPr`**):
    - `ownedInBase`: unlabeled open issues already owned by a base `quest/` `## Closes` entry (naming the owning quest path, plus any covering open PR URLs when both apply, so `/quest-import` is always told to add the missing `quest` label even if an implementation PR is already open);
    - `coveredByPr`: remaining unlabeled open issues covered by one or more open PRs (naming the covering PR URLs; included in `--json` and in text output via `--include-covered`, with a one-line covered count always printed in default text output so nothing hides silently). Because coverage is computed live, an issue reappears in `untriaged` automatically if its covering PR closes unmerged;
    - `untriaged`: unlabeled open issues covered by neither base `quest/` `## Closes` nor any open PR.
- **CLI surface (`packages/cli/src/commands/`, `packages/cli/src/commands/schema.ts`, `docs/`, `llms.txt`)**:
  - Register top-level `quest issues` defaulting to untriaged open issues (accepting `--include-covered`, `--remote <name>`, and `--json`, registered in `quest schema issues` and covered by `scripts/docs.test.ts`).
  - Document clearly in `--help` and `docs/` how `quest issues` (unlabeled open issues to triage, plus `ownedInBase`) contrasts with `quest check --issues` (the inverse tree-integrity check: open `quest`-labeled issues not tracked by any file in `quest/`).
- **Update `/quest-import` skill (`packages/cli/assets/skills/import.md`)**:
  - Per `AGENTS.md`, run a cross-host transcript audit of recent `/quest-import` sessions before editing `packages/cli/assets/skills/import.md` (maintainer explicitly approved this planned skill edit on 2026-12-26). Switch the `/quest-import` Loop to call `quest issues --json`, label and comment on `ownedInBase` issues immediately, and triage `untriaged` issues, keeping `packages/cli/test/skills.test.ts` green.
- **Tests (`packages/cli/test/`)**:
  - Add unit tests covering:
    1. Unlabeled issue with no PR/quest -> `untriaged`.
    2. Issue covered by an open writer draft PR via `closingIssuesReferences`, PR body `Closes`/`Fixes`/`Resolves #N`, or open `quest-import/*` quest diff -> `coveredByPr` (excluded from `untriaged`, counted in default text summary).
    3. `Part of #N` in a PR body and closing keywords in a non-writer PR body do **not** hide the issue from `untriaged`.
    4. Overlap precedence: an unlabeled issue owned by base `quest/` `## Closes` that also has an open implementation PR with `Closes #N` appears in `ownedInBase` (not `coveredByPr` and not duplicated).
    5. Issue whose covering PR closed unmerged reappears in `untriaged`.
    6. Single paginated GraphQL query for open PRs (no per-PR GraphQL fan-out); schema and docs checks pass.
  - Run `just check` and `just test`.

## Closes

- [#2660](https://github.com/kixel-ai/quest/issues/2660)

## Related

- [Confine external-issue triage and harden review/import/afk skills](/quest/m0/security/confined-import-triage-and-skills.md) - `quest triage` can share this coverage filter
- [kixel-ai/quest#2661](https://github.com/kixel-ai/quest/issues/2661) - automatically labels issues with `quest` when quest-planning PRs merge

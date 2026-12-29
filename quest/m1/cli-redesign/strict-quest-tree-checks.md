# [S] Close silent-pass gaps in quest check for Waiting checkboxes, list prose, duplicate headings, Closes links, and branch additions

## Goal

Eliminate five silent-pass holes in `quest check` where malformed quest Markdown or out-of-policy branch edits currently pass validation and silently corrupt readiness, issue ownership, or maintainer-wait enforcement.

Non-goals: changing PR-body checkbox semantics (where `- [x]` settles a draft PR wait before `quest pr ready`), changing `quest.toml` validation (tracked in [strict-quest-toml-validation.md](/quest/m1/cli-redesign/strict-quest-toml-validation.md)), or disallowing quest-only planning PRs on custom branch names.

## Plan

Decided 2026-12-28 (afk, `/quest-afk`):

- ✅ **Reject checkboxes (`- [ ]` / `- [x]`) and maintainer-typo parties in quest `## Waiting` (`packages/core/src/waiting.ts`).** Today `PARTY = /^([^:\s][^:]{0,39}):/` parses `- [ ] Maintainer: ...` and `- [x] Maintainer: ...` in committed quest files as an outside party named `"[ ] Maintainer"` / `"[x] Maintainer"`, which passes `quest check`, disappears from `quest waiting --maintainer`, and lets `quest start --cleared` claim the quest past an unsettled maintainer wait. Also reject maintainer-like alias/typo parties (`Maintainers`, `Human`, `User`, `Owner`, or any `maintainer...` party other than `Maintainer`, `Maintainer (action)`, and `Maintainer (PC)`) so maintainer waits never silently become outside waits (rejected: stripping checkboxes in quest files silently, which hides copy-paste mistakes from PR bodies and leaves settled `[x]` waits blocking forever).
- ✅ **Reject duplicate `## <Section>` headings and non-list blocks inside `LIST_SECTIONS` (`packages/core/src/doc.ts`, `packages/core/src/rules.ts`).** Today `rules.ts` validates each `## ` heading without checking duplicates, and only checks `entries.length === 0` for `LIST_SECTIONS` (`Role`, `Hosts`, `Waiting`, `Scheduled`, `Required`, `Closes`, `Related`). A second `## Waiting` heading confuses section editors, and an un-bulleted paragraph, code block, or `###` subheading beside a bullet inside `## Waiting` / `## Scheduled` / `## Hosts` / `## Role` / `## Closes` is 100% invisible to readiness and `quest waiting` (rejected: silently concatenating prose into the prior bullet).
- ✅ **Validate every `## Closes` entry as a linked GitHub issue URL and reject same-document duplicates (`packages/core/src/rules.ts`).** Today `issueOwners()` (`packages/core/src/issues.ts`) only reads `doc.links` matching `https://github.com/<owner>/<repo>/issues/<N>`, and `markdown()` does not enable GFM autolinks. As a result, bare URLs (a live instance already exists at `quest/m1/drop-quest-snapshots.md:128`: `- https://github.com/kixel-ai/quest/issues/2874`), plain `#123` text, and PR URLs silently pass `quest check` while dropping issue ownership from `uniqueCloses` and `owedIssues`. Requiring every `## Closes` entry to open with a linked GitHub issue URL (and fixing `drop-quest-snapshots.md:128`) closes the hole at parse time (rejected: enabling GFM autolinks, which still would not catch `#123` or PR URLs and diverges from the `[#N](url)` guide contract).
- ✅ **Forbid adding new quest files on non-planning implementation branches while preserving Quest adoption and branch-sync merges (`packages/cli/src/pr/landed.ts`).** Today `landed()` returns `[]` whenever `!branch.startsWith("quest/")`, so `feat/*`, `fix/*`, or `chore/*` implementation PRs can add quests undetected despite `AGENTS.md` Creation ("Implementation PRs add no quests except moves and rollovers"). Enforce the existing added-quest check (still permitting moves/rollovers) on any branch outside the planning/automation prefixes (`quest-plan/`, `quest-import/`, `quest-run/`, `quest-land/`, `quest-sync/`, `takeover/`) whenever the PR also changes files outside `quest/` — **except** when the merge base has no quest tree yet (a `quest init` adoption PR like `chore/adopt-quest` creating `quest/README.md` beside `AGENTS.md`) or for quest files brought in from a merged second parent rather than authored on the branch itself (an ad-hoc branch-sync PR into a long-lived branch) (rejected: blocking quest-only PRs on ad-hoc branches; blocking initial `quest init` adoption PRs or branch-sync merges).

Implementation details:

1. **Waiting parser hardening (`packages/core/src/waiting.ts`):**
   - In `read(entry, draft)` when `!draft` (committed quest files):
     - If the leading text opens with `/^\[[ xX]\]\s/` (checkbox copied from a PR body), return `wait: null` with a specific problem stating checkboxes belong only in PR bodies (delete settled items in quests and omit checkboxes on open ones).
     - After parsing `party`, if `/^(?:maintainers|human|user|owner)$/i.test(party)` or (`/^maintainer\b/i.test(party)` and `party` is neither plain `Maintainer` nor `Maintainer (action)` / `Maintainer (PC)`), return `wait: null` with a specific problem pointing to `Maintainer:`, `Maintainer (action):`, or `Maintainer (PC):` (keeping multi-word outside parties like `User research:` unaffected).
   - Ensure `rules.ts` emits specific problems from `readWait` without duplicating the generic missing-party finding when a specific problem was already reported.
2. **Duplicate headings and list-only sections (`packages/core/src/doc.ts`, `packages/core/src/rules.ts`):**
   - In `doc.ts`, add `nonListBlocks: { line: number; section: string }[]` (or tag each entry of `doc.blocks` with `list: boolean`) for top-level AST nodes inside a `## ` section that are neither `list`, `definition`, nor `heading` (with `depth <= 2`); include `heading` with `depth >= 3` as non-list blocks inside `LIST_SECTIONS`.
   - In `rules.ts` (`headings()`):
     - Track seen `heading.text` and emit a finding on any repeated `## <Section>` (`duplicate '## <Section>'; merge its contents into the first`).
     - For every non-list block whose `section` is in `LIST_SECTIONS`, emit a finding (`'## <Section>' holds only a bullet list; convert this block to a list item or move it to '## Plan'`).
3. **Strict `## Closes` validation (`packages/core/src/rules.ts`, `packages/core/src/issues.ts`, `quest/m1/drop-quest-snapshots.md`):**
   - Export an `issueUrl(target: string): string | null` helper from `packages/core/src/issues.ts` (sharing `ISSUE_URL` with `issueOwners`).
   - In `rules.ts`, iterate `entries(doc, "Closes")`: verify `entry.target !== null` and `issueUrl(entry.target) !== null` (else emit `'## Closes' item must open with a linked GitHub issue URL, as '[#123](https://github.com/owner/repo/issues/123)'`), and reject duplicate normalized `owner/repo#N` entries within the same quest.
   - Update `quest/m1/drop-quest-snapshots.md:128` from `- https://github.com/kixel-ai/quest/issues/2874` to `- [#2874](https://github.com/kixel-ai/quest/issues/2874)`.
4. **Implementation-branch quest-addition check (`packages/cli/src/pr/landed.ts`):**
   - Define `QUEST_ADDING_BRANCH = /^(?:quest-(?:plan|import|run|land|sync)|takeover)\//`.
   - In `landed()`, when `!name.startsWith("quest/") && !QUEST_ADDING_BRANCH.test(name)`:
     - Skip if `commit` (the merge base with `base`) has no quest tree (`!hasQuests(root, commit)`), so `quest init` adoption PRs (`quest/README.md` alongside `AGENTS.md`, `.gitattributes`, and skill stubs) always pass.
     - Check whether `commit..heads` (or working tree) changes any path outside `quest/`; if not, skip (quest-only planning PR on an ad-hoc branch).
     - Run `added(root, base, commit, heads, relative)`, and filter out any quest file introduced by a merge commit along `--first-parent` (`git log --merges --first-parent commit..<head>`, using `options.head ?? "HEAD"`) where the path was absent in the merge's first parent (`M^1`) and already present in a non-first parent (`M^2`, etc.) — i.e., a branch-sync merge rather than a newly authored quest. Report all remaining newly added non-move quest files with the same actionable finding directing them to a planning branch or GitHub issue.
5. **Verification:**
   - Add unit tests in `packages/core/test/{waiting,rules,issues}.test.ts` and `packages/cli/test/landed.test.ts` covering all five checks and ensuring `quest init` adoption PRs, ad-hoc branch-sync merge PRs, quest-only ad-hoc branches, `quest-plan/*`, `quest-land/*`, `quest-sync/*`, and PR-body `- [x]` checkboxes remain unaffected.
   - Run `quest check`, `just check`, and `just test`.

## Related

- [Fail closed in quest check on silent quest.toml misconfigurations](/quest/m1/cli-redesign/strict-quest-toml-validation.md) - companion `quest check` hardening for `quest.toml`
- [Drop quest_snapshots once its compact replacements have proved out](/quest/m1/drop-quest-snapshots.md) - contains live bare-URL `## Closes` entry at line 128 to update when adding `## Closes` validation

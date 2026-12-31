# [S] Rewrite doc.ts AST scoping, fix edit.ts/fixEdits idempotency, and fuzz CommonMark

## Goal

Fix the verified Markdown parsing and quest-editing corruption bugs in `packages/core/src/doc.ts`, `packages/core/src/edit.ts`, and `packages/cli/src/quest/move.ts` by scoping `parse()` to top-level `root.children` and driving `drop()`/`promote()` from AST section ranges, proven with `fast-check` adversarial CommonMark round-trip and idempotency tests.

Non-goals: changing the quest Markdown syntax or section vocabulary.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ replace the flat mutable walk in `doc.ts` and raw line-scanning heuristics in `edit.ts` with top-level AST-scoped parsing and editing backed by CommonMark property tests (rejected: patching individual `quoteDepth`/`itemDepth` guards onto the flat walk).

- **Scope `packages/core/src/doc.ts:591-784,800` (`parse`, `collectDefinitions`):**
  - Only direct `root.children` `heading` nodes set `title` (keeping the **first** H1, never letting a trailing `# Appendix` overwrite `title`/`size(doc)`) and `section`; headings inside blockquotes (`> ## Required`) or list items never mutate `section`, `title`, `headings`, or `itemDepth`.
  - Only direct `root.children` `list` items become `Entry` records (while still collecting links recursively).
  - Fix `collectDefinitions()` (`doc.ts:800`) so escaped `\]:` inside a reference definition label does not corrupt `span`.
- **Fix AST-range editing and idempotency in `packages/core/src/edit.ts` and `packages/cli/src/quest/move.ts`:**
  - In `edit.ts:266-274` (`drop`), decide whether a section is empty by checking remaining non-`definition` AST children of that section rather than raw lines to EOF—so reference link definitions (`[done]: /quest/...` or unrelated definitions at EOF) never leave an empty `## Required` heading behind that blocks the quest forever.
  - In `edit.ts:109-124` (`promote`) and `move.ts:289-302` (`fixEdits`), track already-promoted heading names so duplicate off-level headings (two `### Required`) cannot create duplicate `## Required` violations, and iterate `promote()` to a bounded fixpoint instead of hardcoding 2 passes (restoring strict idempotency on 3+ consecutive off-level headings).
- **Proof & verification:**
  - Expand `packages/core/test/rules-model.test.ts` and `packages/cli/test/move-model.test.ts` with `fast-check` adversarial CommonMark generators (headings inside blockquotes/list items, multiple H1s, escaped `\]:` reference definitions, EOF definitions, 3+ consecutive/duplicate off-level headings, loose lists, CRLF) asserting `parse()` structural invariants, `drop()`/`fixEdits()` idempotency + zero newly introduced `check()` violations, and `move()` + inverse `move()` round-trip equivalence.
  - Run `just gate`.

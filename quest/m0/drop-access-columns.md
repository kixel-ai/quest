# [XS] Drop the repository generation column and its last skew shims

## Goal

Drop `repositories.generation` and the two type shims kept for objects one deploy back (`Info.generation` and the 503 in `reads.Outcome`), so nothing stores or declares what per-repository access polling left.

## Plan

Maintainer decision ([2026-11-30](https://github.com/kixel-ai/quest/pull/1095#issuecomment-7290322870)): keep this remainder; [#1095](https://github.com/kixel-ai/quest/pull/1095) landed the other drops and deferred these three until a deploy ships it.

Start only after a successful `deploy` run on `main` shipped the Worker that stopped reading `repositories.generation` in `Installation.refresh` (`packages/web/src/repos.ts`) and made `Repository.forge` declare `reads.Served`, so neither a failed deploy nor an object of the previous version still needs them (`packages/web/migrations/AGENTS.md`, `packages/web/scripts/skew.ts`). Link that run in the PR's Validation.

- Add a D1 migration with `ALTER TABLE repositories DROP COLUMN generation`, and verify that upgrading a populated database keeps every repository row.
- Delete `Info.generation` and the `generation: -1` that `Installation.refresh` sends.
- Fold `reads.Served` into `reads.Outcome` without the 503.

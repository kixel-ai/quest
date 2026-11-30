# [S] Add Worker tasks to the shared gate

## Goal

`packages/web` declares its check, lint, typecheck, skew, unit, integration, and `workerd` contract tasks in a root `quest.toml` so `quest run` (and `just check` delegating to it) skips every unchanged task in milliseconds via content-addressed local caching (and remote caching once [task-cache](/quest/m0/task-cache.md) and `kixel-ai/quest`'s remote client land), keeping `justfile` for interactive local dev recipes (`dev`, `preview`, `deploy`, `rebuild`, `fix`).

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`), amended 2026-11-29 after dropping the hosted Git forge:

- ✅ Adopt `quest.toml` + `quest run` on `kixel.quest` now in `m0` (using the local content-addressed task cache already shipped in `kixel-ai/quest` `m0`), rather than waiting for `m1/ci/README.md` and `m1/host.md`.
- ✅ Milestone `m0`: speeds up local checks, pre-push hooks, and merge-queue candidate rebuilds on `kixel.quest` immediately.

Implementation notes:

- Split `just check` into granular tasks in `quest.toml` with explicit input globs and `after` edges (for example `assets`, `types`, `biome`, `tsc`, `tsc-client`, `skew`, `unit`, `integration`, `workerd`), so editing a single area skips every unaffected cacheable task in milliseconds across repeated runs and queue rebuilds.
- **Keep generators and `skew` out of the `quest run` pass cache (`cache = false`):**
  - `assets` and `types` produce build artifacts (`dist/`, `src/ui/assets.gen.ts`, `src/reread.gen.ts`, `worker-configuration.d.ts`) that `quest run`'s pass cache does not restore on a clean checkout, and Tailwind scans all of `src/`. Keep both `cache = false` in `quest.toml`; any skip check inside the generator itself must cover all inputs (including all of `src/` for Tailwind) AND verify all expected outputs exist on disk.
  - `skew` compares against the merge base, which `quest run`'s pass digest omits (reusing a pass from a newer base against an older base would miss removed DO methods). Set `cache = false` on `skew` (it still benefits from `scripts/skew.ts`'s cached base tree by fork SHA).
- Keep `just check` / `just ci` as a thin wrapper delegating to `quest run --tier gate`: forward `--all` to `quest run --tier gate --all`, preserve an explicit `<base>` argument verbatim as `--base <base>`, and when `<base>` is omitted and `GITHUB_BASE_REF` is set, translate it to `--base origin/$GITHUB_BASE_REF` (matching `scripts/check.ts`, since GitHub Actions sets `GITHUB_BASE_REF` to a bare branch name).
- Verify a clean second `just check` hits the local task cache on every cacheable task, clean checkouts still regenerate `dist/` and types, `just check <base>` preserves explicit refs and `GITHUB_BASE_REF` forwards `origin/$GITHUB_BASE_REF`, and editing one file re-runs only the affected tasks.

The shared launcher and CLI tasks landed in [the gate task PR](https://github.com/kixel-ai/quest/pull/1049). The monorepo already registers coarse Worker check and test tasks. This quest splits them into individually tracked tasks.

## Related

- [Make kixel.quest's check, test, preview, and deploy loop 10x-100x faster](/quest/m0/fast-check/README.md) - cuts each task's uncached cost
- [Content-addressed task and test result cache](/quest/m0/task-cache.md) - shares passing task results across hosts
- [Read quest.toml and drive host CI checks from it](/quest/m1/ci/contract.md) - later drives host CI runners directly from `quest.toml`

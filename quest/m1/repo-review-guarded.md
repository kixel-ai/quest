# [S] Support [repo] review = "guarded" in quest.toml

## Goal

Add `[repo] review = "sized" | "guarded"` (default `"sized"`) to the base `quest.toml`, so a high-stakes or docs-heavy repository can opt every PR into Quest's existing guarded multi-model review path: two reviewer families at every size, `XS`/`S` and docs-only included, no later-round second-seat skip, and no reviewer effort pilot.

Non-goals: model, effort, or seat-count settings in `quest.toml`, changing the built-in or host `models.json` ladders, or editing `VISION.md`.

## Plan

Decided 2026-12-31 ([maintainer, `/quest-import` `#3033`](https://github.com/kixel-ai/quest/pull/3035#issuecomment-8270976658)): ✅ add `[repo] review = "guarded"`, reusing the existing guarded path, and leave `VISION.md:27` ("put model routing in `quest.toml`" is an anti-goal) unchanged (rejected: `min_effort` and seat-count knobs such as `min_review_seats`, which put routing in `quest.toml`).

- **Boundary** (extends [the fixed model ladder](/docs/decisions/2026-11-22-fixed-model-ladder.md)): `quest.toml` states what a mistake in this repository costs, a risk policy like `auto_merge` and `decisions`. Quest and a host's `models.json` decide which models, efforts, and seats answer it.
- **Evidence** (aggregate): prose asking for multi-model review failed on 17/32 recent PRs, mostly `XS`/`S`, which seat one reviewer even without `docsOnly`. A second reviewer family found 55 fixed findings across 24/55 dual-reviewed PRs. Prose asking for writer effort already succeeded 33/35 times, so `min_effort` would fix little.
- **Parse it (`packages/core/src/manifest.ts`):** add the field to `ManifestRepo` (`:174`), `REPO_KEYS` (`:330`), and `readRepo()` (`:693`), reporting any other value as a problem, as `decisions` does.
- **Read the base, failing closed:** add one shared reader beside `orchestratorDecisions()` (`packages/core/src/manifest-decisions.ts`) that reads only the base commit, never the PR head. No `quest.toml`, or no `review` key, is `"sized"`. A malformed manifest, a symlink, or an unknown value is `"guarded"`.
- **Seat the review:** OR it into `guarded` in `baseRules()` (`packages/cli/src/review/instructions.ts:60-73`), which already takes the base commit. `reviewLadder()` (`packages/cli/src/review/models.ts:145`) checks `guarded` before `docsOnly`, and `both` in `packages/cli/src/review/review.ts:322` already turns off the pilot and the second-seat skip.
- **Say why:** return the reason with `guarded`, so `review.ts` tells a repository-guarded run apart from one that changes protected paths or `CODEOWNERS`. The `--orchestrator` acceptance refusal (`packages/cli/src/review/review.ts:446-454`) keeps refusing a guarded PR, but names `[repo] review = "guarded"` (or the malformed base manifest) instead of "a PR that changes protected paths or CODEOWNERS".
- **Place work on hosts that can review it:** `unreviewable()` (`packages/cli/src/pr/fleet.ts:300`) seats two only for a contributor's PR. Count a repository-guarded base too, with its own exclusion text, so `quest next --hosts` never places that work on a host with one ready family. Use each PR's own base, and the upstream default branch for a new quest with no PR yet. Pass it through both `rankFleet()` and the `--apply` path (`placements()` in `packages/cli/src/pr/next/apply.ts:139`).
- **Weakening it:** the base's setting governs the PR that removes `review = "guarded"`, and `enqueueBlockers()` (`packages/core/src/pr-policy.ts`) already keeps any PR changing a `quest.toml` from auto-enqueueing.
- **Document it:** record the risk-policy versus model-routing boundary in a new `docs/decisions/` entry, so `min_effort` is not proposed again, and describe the key in `docs/ci.md`'s `[repo]` example, `docs/routing.md`, and `docs/review/seats.md`.
- **Roll out before use:** an older `quest` rejects an unknown `[repo]` key. Upgrade the fleet hosts and deploy `quest-land`, whose workers parse the same manifest, before any downstream repository sets `review = "guarded"`.
- **Verification:**
  - Every size × `docsOnly` combination under `review = "guarded"` seats two families, keeps both in later rounds, and draws no reviewer effort pilot.
  - A head that removes `review = "guarded"` stays guarded by its base, and a head that adds it does not guard itself.
  - A malformed base, or an unknown value, is guarded. A base with no `quest.toml`, no key, or `"sized"` reviews exactly as today.
  - An orchestrator acceptance refusal names the repository setting, not protected paths.
  - `unreviewable()` rejects a single-family host for guarded PRs and new quests, and still accepts it for `"sized"` ones.
  - Run `just gate`.

## Closes

- [#3033](https://github.com/kixel-ai/quest/issues/3033)

## Related

- [Model check](/quest/m1/model-check.md) - audits the ladders this setting deliberately leaves to Quest and host `models.json`

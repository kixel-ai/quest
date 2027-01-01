# Let a repository state its review risk, never its models

Status: Current

## Record

Decided 2026-12-31 ([maintainer, `/quest-import` `#3033`](https://github.com/kixel-ai/quest/pull/3035#issuecomment-8270976658)): ✅ add `[repo] review = "guarded"`, which puts every PR into that base on the existing guarded path: two reviewer families at every size, docs-only included, no skipped second seat, and no reviewer effort pilot.

The boundary, extending [the fixed model ladder](2026-11-22-fixed-model-ladder.md): `quest.toml` states what a mistake in this repository costs, as `auto_merge` and `decisions` do. Quest and a host's `models.json` decide which models, efforts, and seats answer it. `VISION.md` keeps model routing in `quest.toml` as an anti-goal.

Evidence: prose asking for multi-model review failed on 17 of 32 recent PRs, mostly `XS` and `S`, which seat one reviewer. A second family found 55 fixed findings across 24 of 55 dual-reviewed PRs. Prose asking for a writer effort already succeeded 33 of 35 times.

Rejected: `min_effort`, which puts routing in `quest.toml` and would fix little; seat-count knobs such as `min_review_seats`, for the same reason.

The base's own file decides, so no PR loosens its own review, and a base file nothing can read guards. An older `quest` rejects an unknown `[repo]` key, so a repository sets this only once its hosts and `quest-land` run a release that knows it.

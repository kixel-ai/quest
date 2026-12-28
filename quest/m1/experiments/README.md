# Unified A/B experiment framework

## Goal

Build one declarative experiment registry in `@kixel-ai/quest-core` supporting 2-arm and N-arm experiments across writers and reviewers, record multiple concurrent experiment assignments per session, and render live per-surface readouts in `kixel.quest`'s `#models/health` (`#models/experiments` alias) UI. Read out the ended reviewer experiment (`review-m-single-opus`, ended 2026-12-27) once its PRs mature (`claude-ask` and `writer-opus-effort-down` ended on 2026-12-25; `s-astra-opus`..`xl-astra-opus` ended on 2026-12-27; `s-astra-opus-base`..`xl-astra-opus-base` ended on 2026-12-28; `s-astra-high-opus-base`..`xl-astra-high-opus-base` now hold the writer slot and `review-opus-medium` holds the reviewer slot).

Non-goals: runtime or remote feature-flag toggling outside git or automated winner promotion. Detailed per-reviewer/writer cell matrices stay queryable via ClickHouse (`quest query` on `ui_reviewer_pulls` / `v_model_cells`) after the 2026-12-20 operator dashboard diet.

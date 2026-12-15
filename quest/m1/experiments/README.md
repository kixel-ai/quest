# Unified A/B experiment framework

## Goal

Build one declarative experiment registry in `@kixel-ai/quest-core` supporting 2-arm and N-arm experiments across writers, reviewers, and the adversarial breaker, record multiple concurrent experiment assignments per session, and render live per-surface readouts in `kixel.quest`'s `#models/experiments` UI. Launch the Claude review experiments (`claude-ask` at 25% across `XS`–`XL` and `xl-opus-xhigh` at 25% on `XL`) on the framework once deployed.

Non-goals: runtime or remote feature-flag toggling outside git, automated winner promotion, or retiring `#models/reviewers` lifetime cells.

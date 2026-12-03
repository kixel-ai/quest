# [S] Clarify recovery when AGY cannot be confined on macOS

## Goal

An operator on a default macOS volume can tell whether AGY can safely take a seat and where to resume a blocked review.

## Plan

`beside()` checks every ancestor of the real agent workspace. `caseSensitive()` already explains that all ancestors must be case-sensitive and suggests Linux. Changing only the workspace volume leaves ancestor checks in place. If the maintainer chooses a wording change, exercise the outage diagnostic. A native solution needs independent verification on macOS before enabling the seat. The proposed close would remove this draft quest.

## Waiting

- Maintainer: Should Quest add a way for AGY to run on a Mac whose agent workspace has case-insensitive ancestors? [1225](https://github.com/kixel-ai/quest/issues/1225)
  - Close as an existing platform constraint (Recommended) - The diagnostic already recommends a compatible host. A case-sensitive volume mounted below a case-insensitive ancestor does not satisfy the current confinement check.
  - Plan a clearer recovery message - Explain the ancestor requirement and how to resume the review on an eligible host.
  - Plan a native macOS feasibility quest - Keep the seat disabled until a supported confinement design is verified on a default Mac. Host provisioning belongs in host configuration.

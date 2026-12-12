# [M] Reuse dev-shell lookups with in-tree submodule flake inputs

## Goal

Avoid repeated dev-shell evaluations on unchanged routes in a downstream checkout whose lock names a Git submodule as a relative path input. [The initial lookup cache](https://github.com/kixel-ai/quest/pull/1849) deliberately evaluates path inputs live because a filtered copy of the parent checkout cannot reproduce them.

## Plan

- Cover the in-tree submodule's working state and tracked membership in the lookup and filtered evaluation. Preserve live evaluation when a dependency cannot be represented safely, including paths outside the checkout.
- Verify against real Nix with a local submodule fixture, including an unstaged input edit, a gitlink change, and an unavailable checkout. Measure repeated dirty non-Nix routes on the affected downstream layout.

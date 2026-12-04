# m0: release blockers

## Goal

`m0` holds only what blocks quest's next release, regressions and flakes filed against it included. Any quest in it holds every release (the `main -> stable` promotion, a scheduled version bump, and a backport) until a PR fixes it or a maintainer deletes its quest to accept it; the [m0 gate](/quest/m0/ci/m0-gate.md) enforces this once `stable` exists. Work that can only run after a release, ports onto `stable` included, goes in a later milestone. Epics still here that open PRs claim move to m1 as [their quest](/quest/m0/m0-blocks-releases.md) describes.

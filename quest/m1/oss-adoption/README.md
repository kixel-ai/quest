# External OSS maintainer adoption without Kixel infrastructure

## Goal

Make an external open-source maintainer with a normal GitHub repository (no NixOS, no `kixel.quest`, no Bitwarden, no T3 Code, no self-hosted runners, and no `kixel-ai/dotfiles`) able to install, set up, test, review, and land PRs with `quest` end-to-end without hitting Kixel-only hard errors, writing stray agent configs, leaking requests to `kixel.quest`, or tripping over Kixel-internal defaults — with zero runtime, token, or workflow regressions on configured Kixel hosts.

# [M] Upgrade a Windows archive install while Quest is running

## Goal

A verified native archive upgrade leaves active Quest jobs running and the installed command usable across an interrupted update.

## Plan

The Windows guide copies over `quest.exe` and tells users to stop active processes. The release check tests fresh installs. The reported managed install also copies over a live executable. The scheduled sender added in [PR 1284](https://github.com/kixel-ai/quest/pull/1284) gives an installation a long-lived user.

Exercise an upgrade in an isolated install directory with an active old job, a new process launched through the stable command path, and interruptions before and during activation. Verify the installed executable’s version and checksum and that the old job finishes. Check Windows sharing behavior before choosing a swap or versioned installation. The host’s package-manager configuration belongs to its owner.

## Hosts

- windows - reproduce native executable sharing and replacement

## Waiting

- Maintainer: For issue [1229](https://github.com/kixel-ai/quest/issues/1229), who should own safe Windows archive upgrades?
  - Plan a reusable Quest archive upgrade (Recommended) - The public procedure overwrites a live binary too, and managed installs can adopt the same tested procedure.
  - Close as host packaging - Keep Quest’s documented stop-first procedure and address the reported updater downstream.
- Maintainer: For issue [1229](https://github.com/kixel-ai/quest/issues/1229), how should the stable Windows command find the new verified binary?
  - Prefer the smallest crash-safe replacement Windows supports (Recommended) - Prove active handles and interruption recovery before adopting it, and return for a design choice if the primitive fails.
  - Design a versioned install and stable launcher - Avoid overwriting an active image at the cost of launcher, activation and cleanup work.

## Closes

- [#1229](https://github.com/kixel-ai/quest/issues/1229)

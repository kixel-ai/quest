# [S] Adopt mise-backed Windows tasks and remote cache after rollout

## Goal

After the task-cache Worker accepts `os: "windows"` and every Windows host runs a quest binary that understands `toolchain`, switch this repository's Windows CI to the pinned mise toolchain and hosted read-only remote task cache. The reusable parser, runner, protocol, Worker, mise files, tests, and documentation land in the preceding implementation PR.

## Plan

- Set `quest.toml`'s `windows-install`, `windows-check`, and `windows-test` tasks to `toolchain = "mise"` with `cache = "remote"` on cacheable tasks (per [docs/caching.md](/docs/caching.md#cached-passes), where `mise` tasks default to local-only caching unless explicitly opted into `"remote"`).
- Enable the Windows cache switches in `.github/workflows/windows.yml` and `.github/workflows/platform.yml` so hosted Windows runs read the public task cache.
- Verify the Worker responds 200 to a Windows task lookup, upgrade the Windows hosts, and run the Windows suite twice to prove cache reuse.
- Remove this quest after the adoption and verification land.

Decided 2026-12-27 (maintainer, /quest-run): ✅ replace the manual task-cache Worker deploy wait with the existing dotfiles rollout ([kixel-ai/dotfiles#1725](https://github.com/kixel-ai/dotfiles/pull/1725)), which gates deploying `packages/cache` from `main` on the remaining public Quest `>= v0.39.35` pins so anonymous lookup rate limits do not break older clients, and drop the already-cleared Windows host `quest` upgrade wait (the Windows host runs `quest 0.39.39`, ahead of [#2689](https://github.com/kixel-ai/quest/pull/2689) / `v0.39.36`) (rejected: deploying `packages/cache` manually ahead of the dotfiles rollout gate or keeping stale `Maintainer (action)` waits).

## Waiting

- kixel-ai/dotfiles: deploy the task-cache Worker containing Windows support (tracked in [kixel-ai/dotfiles#1725](https://github.com/kixel-ai/dotfiles/pull/1725), gated on remaining public Quest `>= v0.39.35` pins). Verify `POST https://kixel.quest/tasks/lookup` with `os` set to `windows` answers 200 before enabling the workflow switches.

## Closes

- [#2711](https://github.com/kixel-ai/quest/issues/2711)

## Related

- [Implementation PR](https://github.com/kixel-ai/quest/pull/2689) - adds the mise toolchain, cache protocol, Worker support, tests, and docs while preserving legacy Windows tasks here

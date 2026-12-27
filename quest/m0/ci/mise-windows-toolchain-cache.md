# [S] Adopt mise-backed Windows tasks and remote cache after rollout

## Goal

After the task-cache Worker accepts `os: "windows"` and every Windows host runs a quest binary that understands `toolchain`, switch this repository's Windows CI to the pinned mise toolchain and hosted read-only remote task cache. The reusable parser, runner, protocol, Worker, mise files, tests, and documentation land in the preceding implementation PR.

## Plan

- Set `quest.toml`'s `windows-install`, `windows-check`, and `windows-test` tasks to `toolchain = "mise"` with `cache = "remote"` on cacheable tasks (per [`fix-mise-and-task-cache-keys.md`](/quest/m0/audit-remediation/fix-mise-and-task-cache-keys.md), where `mise` tasks default to local-only caching unless explicitly opted into `"remote"`).
- Enable the Windows cache switches in `.github/workflows/windows.yml` and `.github/workflows/platform.yml` so hosted Windows runs read the public task cache.
- Verify the Worker responds 200 to a Windows task lookup, upgrade the Windows hosts, and run the Windows suite twice to prove cache reuse.
- Remove this quest after the adoption and verification land.

## Waiting

- Maintainer (action): deploy the task-cache Worker containing Windows support. Verify `POST https://kixel.quest/tasks/lookup` with `os` set to `windows` answers 200 before enabling the workflow switches.
- Maintainer (action): upgrade the Windows hosts to a quest binary that accepts `toolchain` in `quest.toml`; verify the upgraded binary parses a manifest containing `toolchain = "mise"` before enabling this quest's switches.

## Closes

- [#2711](https://github.com/kixel-ai/quest/issues/2711)

## Related

- [Implementation PR](https://github.com/kixel-ai/quest/pull/2689) - adds the mise toolchain, cache protocol, Worker support, tests, and docs while preserving legacy Windows tasks here

# [XS] Remove deprecated quest records install self-teardown shim

## Goal

Delete the temporary `quest records install` self-teardown subcommand and the remaining 3-OS unit/Task Scheduler teardown code (`packages/cli/src/sys/service.ts` and `packages/cli/test/service.test.ts`) once managed Linux, macOS, and Windows hosts have upgraded past the transition release and stopped calling `quest records install`.

Non-goals: removing `quest records flush` or removing `quest setup --host-metrics` / `--no-host-metrics` consent for retained `host_gate_runs` and `cache_savings` telemetry.

## Plan

Decided 2026-12-11 (maintainer, `/quest-import` of [#1826](https://github.com/kixel-ai/quest/issues/1826), aligned with [kixel-ai/dotfiles#921](https://github.com/kixel-ai/dotfiles/pull/921)):

- ✅ Remove the transition self-teardown shim only once rollout evidence confirms Linux, macOS, and Windows hosts have upgraded, stopped their legacy resident sender units (`quest-records.service`, `dev.moq.quest.records`, `\Quest Records <SID>`), drained queued records, and migrated callers off `quest records install` (an offline host or latest-version updater can skip a single release tag, so removal waits on rollout rather than release count). (The transition shim itself shipped in [#1824](https://github.com/kixel-ai/quest/pull/1824); [#1826](https://github.com/kixel-ai/quest/issues/1826) was closed on 2026-12-25 so `kixel-ai/dotfiles`'s `quest/m1/slim-quest-host-cleanup.md` is no longer deadlocked waiting on `#1826`.)
- Delete the deprecated `quest records install` subcommand (`packages/cli/src/commands/records/install.ts`), delete `packages/cli/src/sys/service.ts` and `packages/cli/test/service.test.ts`, and remove any remaining `quest records install` mentions in docs.
- Keep `quest records flush` and `quest setup --host-metrics` / `--no-host-metrics` intact.
- Verification: `just check`, `just test`, and the Windows nightly suite pass.

## Waiting

- kixel-ai/dotfiles: transition release implementing [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) (PR [kixel-ai/quest#1824](https://github.com/kixel-ai/quest/pull/1824)) has shipped and rolled out across Linux, macOS, and Windows hosts, with `kixel-ai/dotfiles` completing `quest/m1/slim-quest-host-cleanup.md` to drop its remaining `quest records install` call/probe after verifying legacy sender teardown and hourly `quest records flush` delivery.

## Related

- [Delete CLI host/cache metrics and replace sender daemon with one-shot quest records flush](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - introduces the transition `quest records install` self-teardown shim

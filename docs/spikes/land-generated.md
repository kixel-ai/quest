# Which queue drops can regeneration repair?

Keep lockfiles that encode dependency choices outside `[land.generated]`.
The watcher takes the base copy of a conflicted output. A generator that
only sees that tree cannot recover a PR's lock-only upgrade.

## Queue sample

From 2026-12-10 00:00 through 2026-12-14 01:00 UTC (end exclusive), the
watcher reported 179 removals across Quest (52), MoQ (68), rust2 (37),
rind (21) and kodecs (1). The old fixer was still active. Of the 17 drops
with evidence of stale generated dependencies or conflicting locks, it
handed back 10 and requeued 7. None of the 10 handbacks had a verified
output-only repair. The counts include repeat attempts.

| Evidence | Drops | Handbacks | What still needed attention |
| --- | ---: | ---: | --- |
| [Quest jose bump](https://github.com/kixel-ai/quest/pull/2048#issuecomment-7684049619) and [rust2 Cargo merge](https://github.com/kixel-ai/rust2/pull/1675#issuecomment-7657729821) | 2 | 2 | The server manifest and a dispatch test respectively also conflicted. |
| MoQ [naga](https://github.com/moq-dev/moq/pull/11380) (twice), [Windows bump](https://github.com/moq-dev/moq/pull/11396) [and retry](https://github.com/moq-dev/moq/pull/11399), [release](https://github.com/moq-dev/moq/pull/11487#issuecomment-7667497983), [first lock repair](https://github.com/moq-dev/moq/pull/11462#issuecomment-7665084595) [and second lock repair](https://github.com/moq-dev/moq/pull/11586#issuecomment-7679731108) | 7 | 5 | Source compatibility or dependency decisions remained. Both repairs reapplied explicit lock-only versions. Only part of the Hakari manifest is generated. |
| rust2 Windows pins after Quest bumps ([0.39.7](https://github.com/kixel-ai/rust2/pull/1677), [0.39.8](https://github.com/kixel-ai/rust2/pull/1686), [0.39.9](https://github.com/kixel-ai/rust2/pull/1688), [0.39.11](https://github.com/kixel-ai/rust2/pull/1693#issuecomment-7662782333), [0.39.12–13 in three attempts](https://github.com/kixel-ai/rust2/pull/1741), [0.39.14](https://github.com/kixel-ai/rust2/pull/1780#issuecomment-7680898266)) | 8 | 3 | Five repairs succeeded. `just fix-mise` patches hand-edited TOML and needs live tag and asset metadata. |

To recount, paginate GitHub's `repos/{owner}/{repo}/issues/comments`
with `since=2026-12-10T00:00:00Z` and filter by `created_at`. Count comments
starting with `quest land watch: the merge queue removed`. Pair each with
its next fixer verdict on that PR (`handback` or `requeued` in the marker).
Include only confirmed conflicts or stale output in the table. Exclude
incidental mentions such as a passing check, an advisory or a flake bump
that failed to start a shell. Truncated logs can hide additional cases.

## Replay

Used the watcher's `generation` and `regenerate` with temporary base
declarations, disposable Git checkouts and a local macOS Seatbelt wrapper
with a fresh home, registry access and writes confined to the checkout.
This exercises output selection and publication locally. It does not
establish production network availability. Each second pass ran as a
build repair on the generated commit and returned no commit.

- **Quest.** Declare only `bun.lock` on [the MoQ base](https://github.com/kixel-ai/quest/commit/740834a2e4117af48bb600979d518f8956e00be3).
  [The dropped head](https://github.com/kixel-ai/quest/commit/adf3952443b347a6fe35909ae7d14245e2c07dc0)
  was refused at `packages/server/package.json` before execution. As a
  control, give both tips the base manifest with jose 6.3.0, leaving the
  lock conflict. Bun 1.4.4 `bun install --lockfile-only --ignore-scripts`
  changed only the two jose entries. All MoQ selections and the empty
  trusted dependency list survived. Declaring the lock would still leave
  this drop with the author.
- **MoQ.** Declare `rs/Cargo.nix` and `rs/crate-hashes.json`. Use Cargo
  1.98.1 and crate2nix 0.15.0 with the exact arguments in the plan header,
  then `nixfmt rs/Cargo.nix`. Compare `Cargo.lock` before and after inside
  the sandbox. At [the repaired head](https://github.com/moq-dev/moq/commit/3d20c215b85bf8dd380d877000fd5b1611666635)
  restore only the parent's plan. Regeneration reproduced the committed
  plan byte for byte and kept all eight kodecs bumps.
- **Negative control.** At [the Swole revision change](https://github.com/moq-dev/moq/commit/f40862351a365724ff3cae25ba24c05d11fad03b)
  restore only the parent's hash file. This simulates stale hashes.
  The [actual conflict](https://github.com/moq-dev/moq/pull/11336#issuecomment-7664495775)
  was in source and a manifest, excluded from the table. Both generated
  files paired the new revision with the old hash `1q6cbk29…` for both
  crates. Independent `nix-prefetch-git` on the locked revision returned
  `1ks77bcs…`, matching the committed files. Idempotence missed the error.

[MoQ's follow-up](https://github.com/moq-dev/moq/issues/11629#issuecomment-7684330158)
must validate changed Git revisions before enabling the pinned generator.
[rust2's follow-up](https://github.com/kixel-ai/rust2/issues/1790) depends on
[separating Windows overrides](https://github.com/kixel-ai/rust2/blob/main/quest/m3/repo-restructure/nix-and-mise.md)
and proving a credential-free relock. Keep the flake lock as input.

# [XS] Mark quest's own fast checks phase = "fast" in quest.toml

## Goal

Mark `quest`'s own sub-5s checks (`format`, `tsc`, `tsc-server`, `tsc-core`, `tsc-github`, `tsc-cache`, `quest-check`, `quest-check-mise`, `actionlint`, `shellcheck`) `phase = "fast"` in `quest.toml`, so a failing format, type, or lint check stops this repository's `just gate` runs and the merge queue's before the test suite, lifecycle builds, and Nix package start (`just check` and `just test` each select one side only).

Non-goals: changing how phases schedule (shipped with the `phase` field itself).

## Plan

- The merge queue checks each pick with the base's `quest check`, whose manifest parser refuses a `phase` key it does not know, so this lands only once the CLI that parses `phase` is on `main`.
- Drop from the list any check `scripts/phase-bench.sh`'s run logs show taking long enough that holding the main phase behind it costs more than it saves on a passing run; the fast phase's wall time is its slowest check's.
- Rerun `nix develop --command bash scripts/phase-bench.sh` on the marked `quest.toml`, record its numbers in the PR, and delete the script's block that marks the copy's checks, now dead.

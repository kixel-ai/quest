# [XS] Isolate fake-CLI review tests from real agent CLIs on PATH

## Goal

Fake-CLI tests in `test/review-classifier.test.ts` and `test/review.test.ts` never fall through to real `claude`, `codex`, `agy`, or `grok` binaries on the host `PATH` when a test removes a fake CLI from `s.bin`.

## Plan

- `test/review-fakes.ts:484` prepends `s.bin` to `process.env.PATH`, so deleting `join(s.bin, "agy")` (as in `test/review-classifier.test.ts:526`, `test/review.test.ts:492`, and `test/review.test.ts:512`) falls through to the real `agy` binary on hosts where it is installed, causing real review runs or 300 s timeouts.
- Copy the minimal-`PATH` isolation pattern from `test/advise.test.ts:430-432` (only `s.bin`, `git`, and `flock`/`lockf`, or centralized in `test/review-fakes.ts`) so deleting any fake CLI in `s.bin` guarantees `ENOENT`.
- Verify all three tests pass on a host with `agy`, `claude`, `codex`, and `grok` installed on `PATH`.

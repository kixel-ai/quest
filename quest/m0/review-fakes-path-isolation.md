# [XS] Isolate fake-CLI review tests from real agent CLIs on PATH

## Goal

Fake-CLI tests in `test/review-classifier.test.ts`, `test/review.test.ts`, and `test/advise.test.ts` never fall through to real `claude`, `codex`, `agy`, or `grok` binaries on the host `PATH` when a test removes a fake CLI from `s.bin`.

## Plan

- `test/review-fakes.ts:484` prepends `s.bin` to `process.env.PATH`, so deleting `join(s.bin, "agy")` (as in `test/review-classifier.test.ts:526`, `test/review.test.ts:492`, and `test/review.test.ts:512`) falls through to the real `agy` binary on hosts where it is installed, causing real review runs or 300 s timeouts.
- `test/advise.test.ts:431` builds `PATH` from the full parent directories of `git` and `flock`/`lockf`, which still leaks a real `agy` if it shares either directory (e.g. a shared bin dir).
- Centralize minimal-`PATH` isolation in `test/review-fakes.ts` using a temporary directory containing only symlinks to the required non-agent tools (`git`, `flock`/`lockf`, etc.) alongside `s.bin` on `PATH`, and use it across all four tests so deleting any fake CLI in `s.bin` guarantees `ENOENT`.
- Verify all four tests pass on a host with `agy`, `claude`, `codex`, and `grok` installed on `PATH` (including when sharing a bin directory with `git`).

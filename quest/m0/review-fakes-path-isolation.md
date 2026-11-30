# [XS] Isolate fake-CLI review tests from real agent CLIs on PATH

## Goal

Fake-CLI tests in `test/review-classifier.test.ts`, `test/review.test.ts`, and `test/advise.test.ts` never fall through to real `claude`, `codex`, `agy`, or `grok` binaries on the host `PATH` when a test removes a fake CLI from `s.bin`.

## Plan

- `test/review-fakes.ts:484` prepends `s.bin` to `process.env.PATH`, so deleting `join(s.bin, "agy")` (as in `test/review-classifier.test.ts:526`, `test/review.test.ts:492`, `test/review.test.ts:512`, and `test/advise.test.ts:430`) falls through to the real `agy` binary on hosts where it is installed, causing real review runs or 300 s timeouts.
- Strip directories containing real agent CLIs from the test `PATH`, or construct a minimal `PATH` holding only `s.bin` plus required non-agent tools (`git`, `bun`, `sh`, etc.), so deleting any fake CLI in `s.bin` guarantees `ENOENT`.
- Verify all four tests pass on a host with `agy`, `claude`, `codex`, and `grok` installed on `PATH`.

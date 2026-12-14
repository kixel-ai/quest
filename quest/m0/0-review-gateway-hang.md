# [M] Prevent the macOS review gateway test worker from hanging

## Goal

Make the normal gate finish reliably while still proving that aborting a review stops its CLI and records no round.

## Plan

During [reader validation](https://github.com/kixel-ai/quest/pull/2059), Bun 1.4.4 on macOS left the test/review-gateways.test.ts worker in kevent64 with one defunct child past its five-minute test timeout. Its last pass was the reviewer without a stored login, immediately before the abort test. The other workers finished. SIGTERM did not stop it and SIGKILL identified the file in Bun's failure report.

Trace readiness, cancellation and child reaping around that test to isolate the blocked operation. Verify the fix with a controlled interleaving and the normal gate, keeping the existing exit and session assertions.

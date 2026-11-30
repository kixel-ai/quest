# [S] Keep an unserved repository's queued records through a grace period

## Goal

`quest`'s record sender keeps a repository's queued session records while Kixel Quest's `GET /forge` listing omits it for less than a grace period, and drops them only once it has stayed unserved past that, so one short listing never loses records for a repository the person still works in.

## Plan

- Today `packages/cli/src/send.ts` settles every queued record of a repository the first pass `kixel.serves()` says no, to keep an unserved repository's stops from piling up in `pending/` and costing a GitHub request every pass. The Worker answers a retryable 503 whenever it knows a listing may be short, but a brief gap it cannot see (a membership or invitation that lapsed and came back, a repository reindexed) still drops records for good.
- Record when a repository was first seen unserved, keep its records queued until it has stayed unserved past the grace period (match the server's `MEMBERSHIP_GRACE`, 6 hours), and send them if it is served again meanwhile. Keep the existing once-per-repository note and the per-pass GitHub cost bounded (resolve the base repository once per grace period, not every pass).
- Test both paths in `packages/cli`: served again within the grace sends the records; unserved past it drops them with the note.

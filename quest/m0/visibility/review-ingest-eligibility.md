# [S] Check current repository coverage before sending a review

## Goal

A review of an existing PR stays on the host when the GitHub App loses coverage during the round.

## Plan

The [ingest cutover](https://github.com/kixel-ai/quest/pull/1258) checks an existing writer-owned PR before review and a newly opened PR before recording. The ordinary existing-PR path can reuse the earlier result. Recheck the upload’s repository at the send boundary, including saved uploads and temporary-refusal retries. Preserve fork and local-only behavior and distinguish revoked access from an unavailable lookup when deciding whether to retain a pending upload. Exercise served-to-revoked and served-to-unavailable transitions with a recording transport. Verify zero payloads leave on either transition and that eligible targets still post.

## Waiting

- Maintainer: A review started on an existing PR can upload after its repository loses App coverage. When should Quest close the gap? ([issue 1285](https://github.com/kixel-ai/quest/issues/1285))
  - Recheck before sending now (Recommended) - covers the current sender and saved resends using the existing authority while retirement supplies its successor.
  - Wait for the receiver at cutover - avoids a temporary CLI check but allows uploads against an obsolete approval in the meantime.
  - Drop the import - accepts revocation taking effect only for later reviews.

## Closes

- [#1285](https://github.com/kixel-ai/quest/issues/1285)

## Related

- [Retire the Worker](/quest/m0/visibility/retire-cf-worker.md) - replaces the current eligibility authority.

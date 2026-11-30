# [M] GitHub forwarder

## Goal

A job's git and GitHub API traffic goes to an address on the control plane made for that job, which attaches the job owner's token and forwards only requests for the job's repository, so no host holds a GitHub token.
Inside a job, `git fetch`, `git push`, `gh`, and `quest` work unchanged, and what they do on GitHub carries the person's name.
The address stops working when the job ends.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`, see the [questline](/quest/README.md)): ✅ the control plane forwards (rejected: the person's 8-hour token in each job's environment, which lets any job act as them on every repository they can reach; `gh` credentials proxied from the person's own machine).
Why it is worth building: agents run with permissions bypassed and read text other people wrote, so a job that is talked into misbehaving can reach one repository for the length of one job, not the person's whole account.

`userToken` in `src/auth.ts` returns the person's token, refreshed when needed.

Settle before coding and record here:

- How each tool is pointed at the forwarder: git's `url.<address>.insteadOf` for the push and private fetch paths, and the API host `gh` and `quest` call. A public repository's fetch goes straight to GitHub, which needs no credential.
- Which endpoints pass: git smart HTTP and REST name the repository in the path. GraphQL does not, so allow only the operations `quest` and `gh` make, each checked against the job's repository, and refuse the rest.
- What names the job in a request without becoming a credential worth stealing: a secret in the address that only the job's host was sent and that dies with the job is the starting point.
- Rate limits: build on [the deduplicating GitHub API proxy](/quest/m0/github-proxy.md) so job reads hit the webhook-fed DO index, ETag/304 + singleflight cache, and GraphQL read dedup first, while writes and fallback reads draw on the job owner's 5,000/hr quota and invalidate the repo cache immediately.

Tests: against a fake GitHub, a job's `git push`, `gh pr create`, and `quest status` succeed with no token on the host; a request for another repository is refused; a GraphQL mutation naming another repository is refused; an address for an ended job is refused; and a large fetch streams without the Worker holding it in memory.

## Required

- [Deduplicating GitHub API proxy on kixel.quest](/quest/m0/github-proxy.md) - provides the index-first, ETag/304, singleflight, and GraphQL caching layer this forwarder wraps with per-job single-repo credentials

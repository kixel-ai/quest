# Restore two-seat reviews from M and back them up with Neon

Status: Current

Supersedes:

- [Review every writer PR with one seat](2026-12-27-single-seat-writer-reviews.md)
- [Retire the review courtroom, `quest advise`, and the Neon reviewer](2026-12-24-retire-review-courtroom.md)

## Record

Decided 2026-12-27 (maintainer): ✅ Seat two reviewers of different families on every writer's `M`, `L`, and `XL` PR and, at every size, on a guarded PR: a contributor's, or one that changes `.github/workflows/`, `.github/actions/`, or `CODEOWNERS`. Unguarded writers' `XS` and `S` PRs keep one seat. This reverses the same day's single seat at every size. A writer's docs-only PR still seats one, and a later round of an unguarded PR still skips the second seat unless a new file enters the diff. `review-m-single-opus` stays ended.

✅ Add Antigravity `gemini-4-neon` as the third entry of every level (`XS`–`M` `medium`, `L`–`XL` `high`), behind Claude Opus and Codex Astra, so a host where one of those is missing, logged out, or at its usage limit still fills two seats. This reverses only the December 24 removal of Neon as a reviewer; the courtroom, `quest advise`, and Neon's tiebreaks stay retired.

✅ Confine it with `agy`'s own settings and agent files, never the exporter, Seatbelt profile, sibling enumerator, and spend capture that the retired harness needed. The reviewer has one tool, `read_file`, and no shell: `agy --sandbox` starts no sandbox on a Linux host whose AppArmor restricts unprivileged user namespaces, and runs on without one (`agy` 1.6.1).

# Pull requests

- Merge the base only on conflict or when `quest merge`/the merge queue refuses the head.
- For nontrivial or contract-touching changes, trace dependents past symbol grep: wire formats, JSON/DB schemas, FFI/UniFFI bindings, teardown and async order, feature flags, and pinned dependency behavior.
- Before marking ready, exercise the change on its real surface, run `/quest-review`, and record in the PR body:
  - `## Validation`: checks and real-surface verification run (note any merge-queue slowdown and why it is worth it), plus, for those changes, the key assumption that makes the change safe and how far it was proven (cited line, walked path, executed check or script, or live-surface repro).
  - `## Models`: `Size: <size>` (matching the quest or skill PR) plus `Implementer: <harness>, <model-id>, <effort>` per session, newest last: paste the line `quest implementer` prints, or if it fails write it yourself with `unknown` for what the session doesn't report.
  - Public API and wire impact; mark breaking API/wire titles with `!` and state migration (behavior-only changes take no `!`).
- A review finding earns a fix when someone will hit it or it points to a better direction, however large the PR or long its review; decline the rest in one line each. Findings that keep coming across rounds argue for an approach that avoids them, not for accepting them.
- AI-attributed online reviews are suggestions, not maintainer decisions: fix real findings already posted, reply and resolve threads you fix or refute, never wait for online reviews, and request a review only from a required reviewer that never ran on the head. Optional reviewers hold landing only via unresolved threads when the base requires conversation resolution.
- PR and branch workflows must stay read-only (`GITHUB_TOKEN` read-only; write secrets only in protected-branch environments). Flag any violation.
- Never commit build artifacts or compiled binaries (`.a`, `.so`, `.dylib`, `.dll`, wheels); keep other binary fixtures under 500 KiB unless allowlisted with a reason.
- Fixes and redos list the culprit under `## Caused by` as `- [owner/repo#N](url) - what it got wrong (found by check|reviewer <name>|queue|canary|person|customer; replaces <PR URL>; incident <id>)`, verified by blame/diff (omit `replaces` unless redoing a closed unmerged fix; same-PR review findings are not culprits), or explain in one line why no single PR caused it.

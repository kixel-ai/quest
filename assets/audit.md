# Running an audit

This quest stub runs the audit above. The stub's Plan holds repo-specific learnings and wins where it narrows scope.

## Findings

- Fix mechanical or already-decided issues in this PR, and fix what let each class of finding in (fast gate check, test, simpler design, or a proposed `AGENTS.md` rule under `## Waiting`).
- File work needing its own PR or another repository as follow-ups (as Creation says) instead of adding quests to this PR. Since runs cannot prompt, put every decision under PR `## Waiting` as a `Maintainer:` choice list with your recommendation marked.

## Next run

Plan the next run in the same PR, then run `quest check`:
1. Delete this stub with `quest rm` (clears `Required` links to it).
2. Recreate the same filename in the next milestone in path order (e.g. `quest/m1/audit-deps.md` -> `quest/m2/audit-deps.md`, creating an `mN` milestone's `README.md` with a one-line Goal if missing; with no later milestone after another name, in the same one).
3. Use the title and size from `quest audit`, keep Goal and `## Audit`, add `## Required` on the milestone this run sat in (unless the next run stays in it, deleting this stub finished it, or the stub used a different trigger), and add `## Scheduled` one week from today.
4. Carry forward in Plan only repo-specific baselines, exclusions, and check-first notes (findings stay in the PR).

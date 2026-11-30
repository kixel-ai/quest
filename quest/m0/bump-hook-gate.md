# [M] Land a bump on an ungated base through its landed pre-push gate

## Goal

On a base that requires no check and has no merge queue, which covers every repository between dropping pull-request CI and its kixel.quest merge queue going live, `quest land watch` runs the target's landed pre-push gate (`.githooks/pre-push` on the default branch, which runs `just ci`) on the bump head. It lands the bump when the gate passes and comments that the bump waits for a maintainer when it fails. Today it waits forever for pull-request checks that never come (`src/cli/land-bump.ts`, `settle`, the `found.length === 0 ? "PENDING"` branch).

Non-goals: changing how a gated base lands a bump (`land` already hands it to the queue, which checks the candidate), and replacing any repository's merge queue.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan` from [kixel-ai/kixel.quest#230](https://github.com/kixel-ai/kixel.quest/pull/230)'s kept follow-up):

- ✅ Run the gate through a `--gate <launcher>` contract and implement it now against a fake launcher, while kixel-ai/dotfiles builds the host side in parallel (`quest/m0/nixos/land-gate-runner.md`, reusing the land fixer's container) and wires `--gate` after this ships (`land-gate-wire.md`). Rejected: waiting on a host runner UID before starting.
- ✅ Run the target's landed pre-push gate on the bump head and land when it passes. The rejected options were landing an ungated bump that reports no checks without any check, which lands a pin bump untested, and dropping this in favor of per-repository exceptions until each queue is live. kixel.quest#230 used such an exception: it runs `check.yml` on its own `quest-bump` pull requests only, and removes that once its queue is live.

Agent recommendations, for the implementer:

- Run the gate as the hook file from the base's default branch, never from the bump head, so the bump's own commit cannot change what checks it. The bump only edits version files, so this checks the same code a human push would.
- Run it through an external launcher, `quest land watch --gate <launcher>`, mirroring `--fixer`, never in the watcher's own process: `nix develop` and `just ci` run repository code, and the watcher's UID can read the GitHub App key that systemd's `LoadCredential` gives the service. Quest runs the launcher with the prepared bump checkout as its working directory, with `refs/heads/base` and `refs/remotes/origin/<default-branch>` both at the base's default-branch tip (landed hooks run `git merge-base origin/main HEAD`). It passes Git's pre-push arguments (remote name, remote URL) and the branch-update record on stdin. The launcher's exit status is the verdict: 0 passes, any other status fails, and 124 means it hit its host's runtime limit. Its output is the gate's log. Without `--gate`, keep today's wait on pull-request checks. Tests use a fake launcher. On the NixOS host the launcher runs the base's hook in the land fixer's credential-free container (kixel-ai/dotfiles `quest/m0/nixos/land-gate-runner.md`).
- Invoke it as Git does: pass the remote name and URL as arguments, and the bump's branch-update record (`<local ref> <local sha> <remote ref> <remote sha>`) on stdin, through the launcher. The landed hooks in kixel-ai/kixel.quest and kixel-ai/crabx exit 0 without running `just ci` on empty stdin, so a bare call would pass an untested bump. Cover this with a hook fixture that exits 0 on empty input.
- Never settle a bump in the same pass that pushed or updated its head. Use the gate in place of pull-request checks only when no default-branch workflow has a `pull_request` trigger whose `branches`/`branches-ignore` filters match the bump PR's base branch (GitHub matches those filters against the base, not the head; a job-level condition on the head branch still yields a run). kixel-ai/kixel.quest's interim `quest-bump` trigger in `check.yml` is one such workflow. Where one matches, keep waiting until its run reports, as today, so a passing gate cannot land the bump before a workflow GitHub has not yet registered fails.
- With `--gate`, if the base is ungated and the default branch has no `.githooks/pre-push`, keep today's wait on pull-request checks. If the head also reports no checks and no workflow runs, comment once that nothing gates this bump and stop, rather than wait forever. Without `--gate`, keep today's wait unchanged.
- If pull-request checks or workflows do report, keep requiring them as today, in addition to the gate.
- Once kixel.quest folds into kixel-ai/quest ([kixel-ai/kixel.quest's monorepo merge](https://github.com/kixel-ai/kixel.quest/blob/main/quest/m0/monorepo-merge.md)), kixel.quest stops being a bump target. moq-dev/moq and the other targets still need this.
- When kixel.quest's own queue is live, remove kixel.quest#230's `quest-bump` exception from its `check.yml`. kixel.quest's `self-queue` quest already records that.

Tests: on an ungated fake target whose head reports nothing, a passing gate lands the bump and a failing gate comments and marks it failed. The fake launcher sees `refs/heads/base` and `refs/remotes/origin/<default-branch>` at the default branch's tip, not the bump head (a fixture hook running `git merge-base origin/main HEAD` passes), gets Git's pre-push arguments, and gets the branch-update record on stdin, so a hook fixture that exits 0 on empty stdin still runs its check. A missing `--gate` keeps today's wait. A bump is never settled in the pass that pushed it. A `quest-bump` PR into `main` on a target whose workflow has `pull_request.branches: [main]` keeps waiting while its run list is empty. With `--gate`, a target with no hook and no checks gets the one "nothing gates this bump" comment. A gated target's path is unchanged.

## Related

- [kixel-ai/kixel.quest#230](https://github.com/kixel-ai/kixel.quest/pull/230) - dropped pull-request CI and added the interim `quest-bump` exception

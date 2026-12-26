# [XS] Narrow draft-checkpoint policy classifier against Chromium Permissions Policy warnings

## Goal

Prevent `quest pr hold --checkpoint` from treating Chromium's benign `Permissions policy violation: ...` browser test diagnostic in local pre-push hook output as a remote push-policy refusal, while keeping secrets, credentials, auth failures, protected-branch errors, GitHub `GH0xx` codes, repository-rule violations, and other policy refusals strictly fail-closed.

Non-goals: disabling `POLICY_OR_AUTH`, weakening secret/auth/protected-branch checks, or auto-retrying pushes that fail for unrecognized policy reasons.

## Plan

- **Root cause (`packages/cli/src/pr/checkpoint.ts`)**:
  - `POLICY_OR_AUTH` includes the broad alternative `\bpolicy (?:rejected|violation)`, which matches Chromium's local browser warning `Permissions policy violation: unload is not allowed in this document.` anywhere in combined pre-push output and prevents `pushDraft` from retrying once with `QUEST_DRAFT_CHECKPOINT=1`.
- **Fix (`packages/cli/src/pr/checkpoint.ts`)**:
  - Keep all secret, credential, token-leak, auth, `401`/`403`, `protected branch`, `GH0\d\d`, `repository rule violations`, `rejected|blocked|refused by ... policy`, `non-fast-forward`, `fetch first`, `git-lfs`, and GPG signing refusals fail-closed across the whole output.
  - Narrow only the `policy (?:rejected|violation)` alternative so Chromium's `Permissions policy violation:` phrase does not trip `POLICY_OR_AUTH` (for example with a `(?<!\bpermissions )` lookbehind), while keeping every other local or remote `policy violation` / `policy rejected` phrase (e.g., `content policy violation`, `remote: policy violation`, `GH013`, `protected branch`, `repository rule violations`) fail-closed.
- **Tests (`packages/cli/test/`)**:
  - Add regression cases covering:
    1. `Permissions policy violation: unload is not allowed in this document.` plus a local test failure / hook exit is eligible for the single `QUEST_DRAFT_CHECKPOINT=1` retry.
    2. The same Chromium warning combined with `GH013`, `protected branch`, `repository rule violations`, permission denial, credentials, or a secret finding remains blocked (fail-closed).
    3. An unrelated or remote policy phrase (e.g., `remote: policy violation`, `blocked by organization policy`) remains blocked.
  - Run `just check` and `just test`.

## Closes

- [#2713](https://github.com/kixel-ai/quest/issues/2713)

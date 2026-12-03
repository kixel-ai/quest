# [L] Audit the code

## Goal

Run the `code` audit: `quest audit code` prints what it checks, what each finding becomes, and how to plan its next run.

## Plan

Proposed sentence for `assets/audits/code.md`: “If an open PR blocks a simplification, link the work already tracking it or file a follow-up issue that names the blocking PR and what to revisit.” Verify `quest audit code` prints it. [Swole's local fix](https://github.com/kixel-ai/swole/pull/98) covers its repository.

## Audit

- code

## Required

- [m0](/quest/m0/README.md) - the audit runs after it

## Closes

- [#1274](https://github.com/kixel-ai/quest/issues/1274)

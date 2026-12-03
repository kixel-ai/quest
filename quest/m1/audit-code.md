# [L] Audit the code

## Goal

Run the `code` audit: `quest audit code` prints what it checks, what each finding becomes, and how to plan its next run.

## Audit

- code

## Waiting

- Maintainer: Should the shipped code audit spell out how to handle a private simplification blocked by an open PR? [Issue 1274](https://github.com/kixel-ai/quest/issues/1274)
  - Fold one exception into the code audit (Recommended) - reference an existing owner or file one issue naming the blocking PR and what to revisit, then verify `quest audit code` prints it.
  - Close under the shared audit guidance - it already sends separate work to issues, but the code-specific instruction to land simplifications stays ambiguous.

## Required

- [m0](/quest/m0/README.md) - the audit runs after it

## Closes

- [#1274](https://github.com/kixel-ai/quest/issues/1274)

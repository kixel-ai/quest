# [M] Audit the quest tree

## Goal

Run the `tree` audit: `quest audit tree` prints what it checks, what each finding becomes, and how to plan its next run.

## Plan

Check that the imported Worker and CLI quests share dependencies only where their work requires them.

## Audit

- tree

## Required

- [m0](/quest/m0/README.md) - the audit runs after it

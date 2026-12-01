# [M] Audit scheduled CI and cold builds

## Goal

Run the `ci` audit: `quest audit ci` prints what it checks, what each finding becomes, and how to plan its next run.

## Plan

- First-run baseline (2026-12-01, across the maintainer's repositories over 30 days): ~24,000 job-hours, dominated by 7,838 h of agent/bisect dispatches, 3,272 h of always-red cold nightlies, and 2,015 h of duplicate main-push triggers.

## Audit

- ci

## Required

- [m0](/quest/m0/README.md) - the audit runs after it

# [L] Brainstorm simplifications and bold bets

## Goal

Run the `brainstorm` audit: `quest audit brainstorm` prints what it checks, what each finding becomes, and how to plan its next run.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` backlog audit): ✅ ungate `audit-brainstorm.md` from `/quest/m0/README.md` and run it on a `## Scheduled` cadence instead, since `m0` continuously refills with breakage and velocity work and `brainstorm` is specifically meant to spot undercut quests and bold bets early (rejected: keeping `audit-brainstorm.md` blocked on `m0` emptying).

When this run completes, schedule the next run roughly 4 weeks out (or delete the quest if the maintainer retires the recurring brainstorm audit).

## Audit

- brainstorm

## Scheduled

- 2026-12-17 - first recurring brainstorm audit (one week after `#1718` shipped the audit)

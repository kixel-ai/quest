# [M] Audit scheduled CI and cold builds

## Goal

Run the `ci` audit: `quest audit ci` prints what it checks, what each finding becomes, and how to plan its next run.

## Audit

- ci

## Waiting

- Maintainer: What should the CI audit require before moving a suite to weekly while legacy release checks remain? [Issue 1238](https://github.com/kixel-ai/quest/issues/1238)
  - Verify the active branch gate ignores weekly runs (Recommended) - an explicit demotion decision alone does not prevent the old Worker from gating every scheduled workflow.
  - Rely on approved release-gate membership alone - shorter wording but assumes the repository has migrated its release check.

## Required

- [m0](/quest/m0/README.md) - the audit runs after it

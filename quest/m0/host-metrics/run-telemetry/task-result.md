# [S] Preserve the task outcome and savings across instrumentation failures

## Goal

A malformed Nix log value or metrics scratch failure cannot change the task result. A Nix setup failure still records the savings observations available so far.

## Plan

In `nix-log.ts`, pass through `@nix null` and other values that are not event objects. In `run.ts`, handle an unavailable optional metrics directory and cleanup failure without replacing the task’s exit result. Preserve the original setup error while recording elapsed setup time and observed substitutions under current consent. Exercise each failure independently, including a task with its own failure and an opted-out run.

# [XS] Preserve task outcomes across metrics collection failures

## Goal

Malformed Nix log events and metrics scratch failures leave the task result intact.

## Plan

The `nix-log.ts` reader throws on `@nix null`. Pass through input that cannot be a Nix event. In `run.ts`, preserve task execution and the exit result if the optional metrics directory cannot be created or cleaned up. Exercise the malformed log and both scratch failures, including an otherwise failing task.

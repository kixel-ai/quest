# [S] Worker checks use a real Node runtime outside Nix

## Goal

On a supported contributor setup, `just check` runs Wrangler with real Node or identifies the missing runtime before Wrangler reports an unrelated DNS error.

## Plan

The reports affected `web-types` and `web-skew` outside the dev shell. The justfile already invokes the checkout’s Quest without `bun run` to avoid Bun’s Node shim, and `quest.toml` launches Wrangler with `node`. A caller can supply a different PATH. The [Worker retirement](/quest/m0/visibility/retire-cf-worker.md) will remove the legacy web tasks, but `cache-types` also invokes Wrangler.

Reproduce through the documented recipe with ordinary and Bun-prefixed PATHs, record the executable actually used by the failing task, and verify the Nix path separately. Use the result to choose where Node is selected or diagnosed. If both paths already behave correctly, document that evidence for closing the issue.

## Waiting

- Maintainer: For issue [1227](https://github.com/kixel-ai/quest/issues/1227), how should checks handle a Bun Node shim outside Nix?
  - Plan to support real Node outside Nix (Recommended) - Preserve the documented non-Nix workflow and give an actionable error if no real Node is available.
  - Require Nix for the affected tasks - A clear setup error is simpler but drops a documented contributor path.
  - Close as stale - The current recipe already avoids script-mode Bun, but the reported caller environment has yet to be verified.

## Closes

- [#1227](https://github.com/kixel-ai/quest/issues/1227)

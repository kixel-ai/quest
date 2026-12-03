# [XS] Diagnose a direct gated review

## Goal

A caller who runs `quest gate quest review` sees how to start the review ungated before the gate queues work.

## Plan

The workspace guide already directs callers to run review ungated. `gate()` currently admits arbitrary argv. Under the proposed diagnostic, parse gate flags, identify the Quest executable and its review subcommand, and print the equivalent direct invocation with its arguments intact. Leave ambiguous wrappers and unrelated executables to the caller. Check a direct invocation, a near-miss executable and an argument containing the words `quest review`.

## Waiting

- Maintainer: Should `quest gate` diagnose a direct invocation of `quest review` before admitting it? [1294](https://github.com/kixel-ai/quest/issues/1294)
  - Plan a refusal with the ungated command (Recommended) - The audit counted 37 review-shaped commands. Refusing an identifiable direct call before admission lets the caller rerun it ungated.
  - Warn and run the gated command - Preserves the caller’s workload choice but still occupies the gate for the reported invocation.
  - Close and retain guidance - Agents already receive the ungated rule, and the audit did not establish how many commands were recognizable direct calls.

## Closes

- [#1294](https://github.com/kixel-ai/quest/issues/1294)

# [L] Keep Codex review evidence with the verdict

## Goal

Unblock reviews across repositories. Have the Codex reviewer that reads the exact head attest its verdict. Reject incomplete reviews without replacing a certification or posting a pass. Name the harness, model, turn and failed check without disclosing the reply.

## Plan

Codex CLI 0.177.4 reports the parent thread of a native review, while the review subagent alone sees the requested range and file reads. Use the same schema-bound Codex turn as later rounds for full reviews too. Exercise a split thread, a same-context review and lost evidence.

## Closes

- [#1982](https://github.com/kixel-ai/quest/issues/1982)

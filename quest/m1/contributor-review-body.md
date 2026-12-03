# [S] Detect an oversized contributor body before starting reviewers

## Goal

When a contributor PR body cannot pass the security review’s input limit, Quest identifies the actionable problem before spending a review round.

## Plan

`contributorPrompt()` truncates a body after 20,000 JavaScript string units and explicitly instructs the reviewer to fail the pass. Grouped dependency updates and a human-authored PR both hit this rule. Exercise a body exactly at the current limit and one over it for bot and human contributors. For the early-refusal option, show the actual length and limit, direct the caller to shorten the body or take it over, preserve the published body, and keep the review gate closed until the current full body can pass.

## Waiting

- Maintainer: What should happen before starting a contributor security review whose PR body exceeds the 20,000-character limit? [1224](https://github.com/kixel-ai/quest/issues/1224)
  - Plan an early refusal (Recommended) - Report the observed length, limit and how to shorten the body before spending reviewer time. It applies equally to bot and human authors.
  - Plan a bounded full-body review - Could clear grouped updates without manual edits, but needs evidence that every part was inspected and that the published verdict covers that body revision.
  - Close and retain the current pass - Avoids a new preflight but spends rounds on a body that the current contract requires reviewers to fail.

## Closes

- [#1224](https://github.com/kixel-ai/quest/issues/1224)

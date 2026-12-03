# [S] Detect an oversized contributor body before starting reviewers

## Goal

When a contributor PR body cannot pass the security review’s input limit, Quest identifies the actionable problem before spending a review round.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [the oversized contributor-body check](https://github.com/kixel-ai/quest/issues/1224). The existing size limit already requires the pass to fail, so report the remedy before starting reviewers.

`contributorPrompt()` truncates the body at 20,000 JavaScript string units and asks reviewers to fail the pass. Enforce that condition after fetching the contributor body and before starting any reviewer. Give the observed length, the limit and the action the author or maintainer can take. Keep the published body intact and require a fresh pass on its full, shortened revision.

Exercise the exact boundary and one unit over it through the normal review entry point. Verify that the oversized case starts no reviewer or successful attestation, and that review of the shortened body still uses the existing body binding. Apply the check to every contributor under the existing permission rule.

## Closes

- [#1224](https://github.com/kixel-ai/quest/issues/1224)

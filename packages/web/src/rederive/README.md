# Posts log re-derivations

Add a marker here when a change makes the posts log derive rows into a repository's object that rows it already derived lack or hold differently, so each repository's object rebuilds its views of the posts log once, from the whole log, the first time it is read after the deploy that ships it.

- One file per change, `<kebab-case-change>.md`, holding a line on what the rebuild fills in. Name it after your change, not a number: `scripts/assets.ts` folds the sorted names into `DERIVATION` in the generated `src/rederive.gen.ts`, and each object compares it by equality, so any added name rebuilds again and parallel PRs share no line.
- Removing a marker changes the revision too, and rebuilds once more, so leave old markers in place.
- It rebuilds only the repositories' views; D1's views of the posts log, such as heartbeats, still rebuild with `just rebuild`.
- A rebuild that fails leaves the old views serving and is tried again on a read 15 minutes later.
- Each rebuild, an object's or an admin's `just rebuild`, records in D1's `posts_derived` how many review runs the views still hold in part and why it failed, if it did. The deploy's check (`scripts/deploy.ts`) requires neither. Objects rebuild on their first read after a deploy, so the check sees the rebuilds that finished since an earlier deploy, not the one it follows.

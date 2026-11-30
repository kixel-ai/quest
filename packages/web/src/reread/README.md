# Index re-reads

Add a marker here when a change makes the repository index gain or change a fact that rows it already wrote lack, so each repository reads everything again once after the deploy that ships it.

- One file per fact, `<kebab-case-fact>.md`, holding a line on what the read fills in. Name it after your change, not a number: `scripts/assets.ts` folds the sorted names into `SCHEMA` in the generated `src/reread.gen.ts`, and the repository compares it by equality, so any added name reads again and parallel PRs share no line.
- Removing a marker changes the revision too, and reads everything again once, so leave old markers in place.

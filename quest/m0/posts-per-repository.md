# [M] Read only the posts naming a repository in its object

## Goal

A repository's object derives its views of the posts log from the entries that name it, not from every post sent, so the sweep's reads of the posts log grow with each repository's own posts rather than with repositories times all posts.

## Plan

Found by the earlier change, which made a repository's object rebuilding its posts views pass over every entry before the first one naming it (`posts_named`, the `NAMES` stream in `src/records.ts`), since a new repository read the whole log, 5,294 R2 objects (1.0 GB) on 2026-11-29, before its first operation. Past that first entry, every object still reads every post: the 15-minute sweep replays the posts log in each repository's object (`#replayPosts` in `src/repository.ts`), so each new post is read once per repository, about 40 repositories on 2026-11-29 and 100 more as the maintainer's own account is indexed.

Recommended: extend `NAMES` to keep every key naming each repository (a row per repository and key), and have a repository object's replay read only those keys past its cursor, plus the uploads that move one of its sessions away, which `session_owners` in D1 already says (the previous owner of each session an upload sends again). Its cursor still moves through the whole log, as `Bounds.past` in `src/raw.ts` passes entries over unread, so `check()`'s comparison of cursors with D1's holds. Measure an object's R2 reads per sweep before and after.

No single PR caused it: views in each repository's object reading the shared log was the design of the earlier change, whose cost grew with the number of repositories.

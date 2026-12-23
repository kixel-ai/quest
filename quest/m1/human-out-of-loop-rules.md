# [S] Record what coordinator prompts ask about

## Goal

Each recorded question carries the finer category Kixel Quest already accepts (`import`, `takeover`, `pr-close`, `quest-drop`, `quest-waiting`, `maintainer-action`, `pr-decision`), so the next class of prompts to automate is chosen from data.

Non-goals: new skill rules, and relaxing `--accept` locks.

## Plan

`category()` in `packages/cli/src/decisions.ts` still returns `scope` for most of these, and `plan` for import triage. Restore the classifier and its test from https://github.com/kixel-ai/quest/commit/7688737899cf27b49073251977fea3d6f9b92c93, which classifies by the options a prompt offers before the session's skill, and drop the categories from `Unemitted` in `packages/server/test/wire.ts`. Over 1,615 distinct answers from 2026-12-19 to 2026-12-23 it cut `scope` from 1,338 to 308.

A server without the values refuses the whole post, so the CLI must not ship first. A resend recategorizes a session, so no stored rows need migrating.

## Waiting

- kixel.quest: deploy a server that includes https://github.com/kixel-ai/quest/pull/2372. Check the deployed revision contains that merge.

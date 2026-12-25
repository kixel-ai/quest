// A merge post, `POST /ingest/merges`.

import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

const pick = s.object({
	repository: s.repository,
	number: s.pull,
	head: s.sha,
	mode: s.enum(["auto_merge", "manual"]),
	at: s.instant,
	rulesVersion: s.optional(s.text),
});
const merges = s.refine(s.object({ repositoryId: s.ordinal, picks: s.array(pick, { min: 1 }) }), ({ picks }, at) => {
	if (picks.some((each) => each.repository !== picks[0]!.repository)) at.fail("name more than one repository", "picks");
});

/** Successful merge picks for one repository, timed at the pick, before any retries. */
export type MergeUpload = Infer<typeof merges>;

/** Validate one repository's merge picks before admitting any of them. */
export const parseMerges = (value: unknown): MergeUpload => parse(merges, value, "merge post");

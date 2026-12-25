// A hold post, `POST /ingest/holds`.

import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

const holdOwner = s.object({
	/** The PR held. */
	number: s.pull,
	/** The `quest:active` label's timeline event ID, or the claim commit's SHA for a starter hold. */
	key: s.text,
	harness: s.text,
	session: s.text,
	/** When the session last took or continued the hold. */
	at: s.instant,
	/** When its host found the session's process gone, or null while unknown, which never means alive. */
	goneAt: s.nullable(s.instant),
});

/** A session's claim on one PR hold. Repeating or reordering posts changes nothing: the latest times win. */
export type HoldOwner = Infer<typeof holdOwner>;

const holds = s.object({
	repositoryId: s.ordinal,
	holds: s.array(
		s.refine(holdOwner, (hold, at) => {
			if (hold.goneAt !== null && Date.parse(hold.goneAt) < Date.parse(hold.at)) at.fail("is before at", "goneAt");
		}),
		{ min: 1 },
	),
});

/** One repository's hold owners, on the host that posts them. */
export type HoldUpload = Infer<typeof holds>;

/** Validate one repository's hold owners before admitting any of them. */
export const parseHolds = (value: unknown): HoldUpload => parse(holds, value, "hold post");

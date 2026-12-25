import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { type HoldUpload, parseHolds } from "@kixel-ai/quest-protocol/ingest/holds";
import type { Sender } from "../auth";
import { CLOCK_SKEW, type Ingest } from "../endpoint";
import { instant, type Rows } from "../rows";

export const { path } = INGEST.holds;

export const parse = (body: unknown) => parseHolds(body);

export const ingest: Ingest = (body, { poster, now }) => {
	const upload = parse(body);
	if (upload.holds.some(({ at, goneAt }) => Date.parse(goneAt ?? at) > now + CLOCK_SKEW))
		throw new Error("a hold is more than five minutes ahead of the server");
	return { rows: holds(upload, poster.sender), admit: upload };
};

/** A hold post's owners, on the sender's own host. */
function holds(upload: HoldUpload, { person, host }: Sender): Rows {
	return {
		holds: upload.holds.map(({ at, goneAt, ...hold }) => ({
			...hold,
			repository_id: upload.repositoryId,
			person,
			host,
			at: instant(at, "a hold's time"),
			gone_at: goneAt === null ? null : instant(goneAt, "a hold's gone time"),
		})),
	};
}

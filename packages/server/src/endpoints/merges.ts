import { INGEST, parseMerges } from "@kixel-ai/quest-core";
import type { Ingest } from "../endpoint";

export const { path } = INGEST.merges;

export const parse = (body: unknown) => parseMerges(body);

/** One row per pick, admitted with the repository the post names. */
export const ingest: Ingest = (body) => {
	const upload = parse(body);
	return {
		admit: upload,
		rows: {
			merge_picks: upload.picks.map(({ rulesVersion, ...pick }) => ({
				...pick,
				repository_id: upload.repositoryId,
				rules_version: rulesVersion ?? null,
			})),
		},
	};
};

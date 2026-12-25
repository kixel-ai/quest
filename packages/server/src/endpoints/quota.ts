import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { parseQuota, type QuotaUpload } from "@kixel-ai/quest-protocol/quota";
import type { Sender } from "../auth";
import { type Ingest, open } from "../endpoint";
import { type Rows, seconds, u32 } from "../rows";

export const { path } = INGEST.quota;

export const parse = (body: unknown, now: number) => parseQuota(body, now);

export const ingest: Ingest = (body, { poster, now }) => open(quota(parse(body, now), poster.sender));

const HOUR = 60 * 60;

/** A quota post's samples, and its request count for the clock hour before its `at`. */
function quota(upload: QuotaUpload, sender: Sender): Rows {
	const { person, host } = sender;
	return {
		quota_samples: upload.samples.map((s) => ({
			person,
			host,
			resource: s.resource,
			at: seconds(upload.at, "the sample time"),
			limit: u32(s.limit, "a sample's limit"),
			used: u32(s.used, "a sample's use"),
			reset: seconds(s.reset, "a sample's reset"),
		})),
		quota_requests:
			upload.requests === undefined
				? []
				: [
						{
							person,
							host,
							hour: seconds((Math.floor(upload.at / HOUR) - 1) * HOUR, "the request hour"),
							requests: u32(upload.requests, "the request count"),
							partial: upload.partial === true,
						},
					],
	};
}

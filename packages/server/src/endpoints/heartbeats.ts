import { type Heartbeat, parseHeartbeat } from "@kixel-ai/quest-core/record";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import type { Sender } from "../auth";
import type { HostIngest } from "../endpoint";
import type { Rows } from "../rows";

export const { path } = INGEST.heartbeats;
export const admission = "host-scoped";
export const rateLimit = "none" as const;

export const parse = (body: unknown) => parseHeartbeat(body);

export const ingest: HostIngest = (body, { poster, now }) => heartbeat(parse(body), poster.sender, now);

/** A heartbeat, as received at `now` (epoch ms). */
function heartbeat(beat: Heartbeat, sender: Sender, now: number): Rows {
	return {
		heartbeats: [
			{
				host: sender.host,
				at: new Date(now).toISOString(),
				ended: beat.ended,
			},
		],
	};
}

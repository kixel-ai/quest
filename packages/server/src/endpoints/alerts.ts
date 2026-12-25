import { type AlertUpload, parseAlertEvents } from "@kixel-ai/quest-core/alerts";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import type { Sender } from "../auth";
import { type Ingest, open } from "../endpoint";
import { instant, type Rows } from "../rows";

export const { path } = INGEST.alerts;

export const parse = (body: unknown, now: number) => parseAlertEvents(body, now);

export const ingest: Ingest = (body, { poster, now }) => open(alerts(parse(body, now), poster.sender));

/** An alert post's events. The sending host is their `reporter`, while `host` is the one an alert is about. */
function alerts({ events }: AlertUpload, { host: reporter }: Sender): Rows {
	return {
		alerts: events.map(({ at, threadId, durationMs, ...event }) => ({
			...event,
			at: instant(at, "an event's at"),
			thread_id: threadId ?? null,
			duration_ms: durationMs ?? null,
			reporter,
		})),
	};
}

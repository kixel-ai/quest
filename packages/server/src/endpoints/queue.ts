import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { parseQueue, type QueueUpload } from "@kixel-ai/quest-protocol/queue";
import type { Sender } from "../auth";
import { CLOCK_SKEW, type Ingest, open } from "../endpoint";
import { instant, type Rows, u32, u64 } from "../rows";

export const { path } = INGEST.queue;

export const parse = (body: unknown) => parseQueue(body);

export const ingest: Ingest = (body, { poster: { sender }, now, queueSenders }) => {
	const upload = parse(body);
	const trusted = queueSenders?.has(`${sender.person}@${sender.host}`) ?? false;
	if (upload.snapshot && !trusted) return "only a configured queue sender can post a snapshot";
	if (upload.snapshot && Date.parse(upload.snapshot.at) > now + CLOCK_SKEW)
		throw new Error("the queue snapshot is more than five minutes ahead of the server");
	const rows = queue(upload, sender, trusted);
	return trusted ? open(rows) : { rows, admit: upload };
};

/** A queue post's events and, for a land daemon, landing evidence and the latest poll. */
function queue(upload: QueueUpload, sender: Sender, trusted: boolean): Rows {
	const repositoryId = u64(upload.repositoryId, "the repository ID");
	const events = upload.events.map((e) => ({
		repository: e.repository,
		repository_id: repositoryId,
		base: e.base,
		number: u32(e.number, "an event's number"),
		candidate: e.candidate,
		state: e.state,
		at: instant(e.at, "an event's time"),
		duration_ms: e.durationMs === null ? null : u64(e.durationMs, "an event's duration"),
		reason: e.reason,
		failures: e.failures ?? [],
		host: sender.host,
	}));
	const rows: Rows = { queue_events: events };
	if (!trusted) return rows;
	rows.queue_landings = events.flatMap((e, i) =>
		e.state === "landed"
			? [
					{
						repository: e.repository,
						repository_id: e.repository_id,
						base: e.base,
						number: e.number,
						candidate: e.candidate,
						commit: upload.events[i]!.commit ?? null,
						at: e.at,
					},
				]
			: [],
	);
	const { snapshot } = upload;
	if (snapshot)
		rows.queue_snapshots = [
			{
				repository_id: repositoryId,
				repository: snapshot.repository,
				base: snapshot.base,
				at: instant(snapshot.at, "the snapshot's time"),
				entries: snapshot.entries.map((entry) => ({
					number: u32(entry.number, "a queue entry's number"),
					enqueued_at: instant(entry.enqueuedAt, "a queue entry's enqueue time"),
					testing_since: entry.state === "testing" ? instant(entry.testingSince, "a queue entry's test start") : null,
				})),
			},
		];
	return rows;
}

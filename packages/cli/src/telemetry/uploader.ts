import { parseRecord, parseUpload, type RecordUpload, type SessionRecord } from "@kixel-ai/quest-core/record";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { FLUSH_TIMEOUT } from "./tokens";

/** Why no post of `record` could be stored: it is malformed, or over `room` bytes. Null when it fits. */
function unfit(record: SessionRecord, bytes: number, room: number): string | null {
	if (bytes > room) return `the record is ${bytes} bytes, over the ${room} a post has room for`;
	try {
		parseRecord(record);
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}

/**
 * POST `upload` to the ingest `endpoint` in posts under its size limit, so a backlog an outage built up still fits. A
 * post answered 400 or 413 is split in half and tried again, down to the records refused alone, so none takes another
 * with it. Returns the first failure a retry may fix, else the last stored answer, or null when nothing was stored; and
 * why each record that will never be stored was refused, here before any post or by the endpoint. A resent post replaces
 * its sessions' rows, so a retry is safe.
 */
export async function postIngest(
	fetch: typeof globalThis.fetch,
	endpoint: string,
	token: string,
	upload: RecordUpload,
	limit: number = INGEST.records.limit,
): Promise<{ response: Response | null; refused: Map<SessionRecord, string> }> {
	const empty = Buffer.byteLength(JSON.stringify({ ...upload, records: [] }));
	const refused = new Map<SessionRecord, string>();
	const posts: SessionRecord[][] = [];
	let size = 0;
	for (const record of upload.records) {
		const bytes = Buffer.byteLength(JSON.stringify(record));
		const reason = unfit(record, bytes, limit - empty);
		if (reason !== null) {
			refused.set(record, reason);
			continue;
		}
		const last = posts.at(-1);
		if (last && size + 1 + bytes <= limit) {
			last.push(record);
			size += 1 + bytes;
		} else {
			posts.push([record]);
			size = empty + bytes;
		}
	}
	// An upload of breakages alone still posts.
	if (posts.length === 0 && (refused.size === 0 || upload.breakages.length > 0)) posts.push([]);
	let stored: Response | null = null;
	for (let records = posts.shift(); records; records = posts.shift()) {
		const response = await post(fetch, endpoint, token, { ...upload, records });
		if ((response.status === 400 || response.status === 413) && records.length > 0) {
			const reason = `${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`;
			if (records.length === 1) refused.set(records[0]!, reason);
			else {
				const half = records.length >> 1;
				posts.unshift(records.slice(0, half), records.slice(half));
			}
			continue;
		}
		await stored?.body?.cancel();
		// Any other failure stops the rest, for a retry of the whole group.
		if (!response.ok) return { response, refused };
		stored = response;
	}
	return { response: stored, refused };
}

/** Validate the upload locally before posting it. */
export async function post(
	fetch: typeof globalThis.fetch,
	endpoint: string,
	token: string,
	upload: RecordUpload,
): Promise<Response> {
	try {
		parseUpload(upload);
	} catch (error) {
		throw new Error(`this quest built an upload its own parseUpload refuses: ${(error as Error).message}`);
	}
	return fetch(endpoint, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(upload),
		signal: AbortSignal.timeout(FLUSH_TIMEOUT),
		// The token is Kixel Quest's alone, and a redirect that turns the POST into a GET could answer a 200
		// that settles records the endpoint never received.
		redirect: "error",
	});
}

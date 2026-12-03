import { createHmac, timingSafeEqual } from "node:crypto";
import { branchQuest, causedBy, handBackWaits, recordedSize } from "@kixel-ai/quest-core/core";
import { object, string, type ObjectValue } from "@kixel-ai/quest-core/github/client";
import { type Connection, insert, rows } from "./clickhouse";
import { boundedBytes, text } from "./http";

/** GitHub’s maximum delivery size in bytes. */
export const WEBHOOK_LIMIT = 25 * 1024 * 1024;

/** GitHub App deliveries use the legacy Worker until its indexes retire. */
export interface Webhook {
	secret: string;
	worker: string;
	db: Connection;
	onRef: (event: string, payload: ObjectValue, delivery: string) => Promise<void>;
}

/** The PR row used by both the initial seed and payload-only updates. */
export function pullRow(repository: string, pull: ObjectValue) {
	const head = object(pull.head);
	const ref = string(head.ref);
	const body = pull.body == null ? "" : String(pull.body);
	return {
		repository,
		number: pull.number,
		title: pull.title,
		state: pull.merged_at ? "merged" : pull.state,
		draft: pull.draft,
		head_ref: ref,
		head_sha: head.sha,
		head_repository: head.repo == null ? "" : string(object(head.repo).full_name).toLowerCase(),
		base: object(pull.base).ref,
		author: object(pull.user).login,
		quest: ref.startsWith("quest/") ? branchQuest(ref) : null,
		size: recordedSize(body),
		waits: handBackWaits(body).map((w) => w.text),
		body,
		opened_at: pull.created_at,
		merged_at: pull.merged_at,
		closed_at: pull.closed_at,
		updated_at: pull.updated_at,
	};
}

async function pullEvent(db: Connection, payload: ObjectValue, event: string, delivery: string) {
	const repository = string(object(payload.repository).full_name).toLowerCase();
	const row = pullRow(repository, object(payload.pull_request));
	const review = event === "pull_request_review" ? object(payload.review) : null;
	await insert(db, "pull_events", [
		{
			repository,
			number: row.number,
			head_sha: row.head_sha,
			delivery,
			event,
			action: payload.action,
			actor: object(payload.sender).login,
			review_state: String(review?.state ?? "").toLowerCase(),
			at: review?.submitted_at ?? row.updated_at,
		},
	]);
	await insert(db, "pulls", [row]);
	if (event !== "pull_request" || payload.action !== "closed" || row.state !== "merged") return;
	const seen = new Set<string>();
	const lines = causedBy(row.body).filter((line) => {
		if (line.repository === repository && line.culprit === row.number) return false;
		const key = JSON.stringify([line.repository, line.incident ?? line.culprit]);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	for (const line of lines) {
		const incident = line.incident ?? "";
		const key = JSON.stringify(
			incident === "" ? [line.repository, "", repository, row.number, line.culprit] : [line.repository, incident],
		);
		await serialized(key, async () => {
			const next = await merged(db, row, repository, line, incident);
			await insert(db, "breakages", [next]);
		});
	}
}

/** One delivery's write per breakage key at a time, so concurrent fixes of one incident each read the other's row. */
const pending = new Map<string, Promise<void>>();

async function serialized(key: string, apply: () => Promise<void>) {
	const done = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(apply);
	pending.set(key, done);
	try {
		await done;
	} finally {
		if (pending.get(key) === done) pending.delete(key);
	}
}

/** A merged fix's `## Caused by` line folded into what the breakages table already holds for its key. */
async function merged(
	db: Connection,
	row: ReturnType<typeof pullRow>,
	repository: string,
	line: ReturnType<typeof causedBy>[number],
	incident: string,
) {
	// The breakages table replaces by key, so merge with what a host already posted, as backfill.ts's Breakages
	// does: a host's culprit record of the same culprit stays, and an incident keeps when it was first found.
	const params = {
		param_repo: line.repository,
		param_incident: incident,
		param_fix_repo: repository,
		param_fix: String(row.number),
		param_culprit: String(line.culprit),
	};
	const [was] = await rows<Breakage>(
		db,
		`SELECT culprit, culprit_merged, culprit_tier, culprit_size, culprit_writers, culprit_reviewers, found, reviewer,
				found_merged, toUnixTimestamp64Milli(found_merged) AS found_ms, severity, severity_merged,
				toUnixTimestamp64Milli(severity_merged) AS severity_ms, fix_repository, fix, replaces_repository, replaces,
				at, toUnixTimestamp64Milli(at) AS at_ms
			FROM breakages FINAL
			WHERE repository = {repo:String} AND incident = {incident:String} AND (incident != '' OR
				(fix_repository = {fix_repo:String} AND fix = {fix:UInt32} AND culprit = {culprit:UInt32}))`,
		params,
	);
	const [culprit] = await rows<{ merged_at: string | null; size: string | null }>(
		db,
		"SELECT merged_at, size FROM pulls FINAL WHERE repository = {repo:String} AND number = {culprit:UInt32}",
		params,
	);
	const named = incident !== "";
	const ms = Date.parse(string(row.merged_at));
	// A named incident's row belongs to its latest-merged fix, whatever order the merges arrive in: the newer fix
	// keeps its culprit and its own replacement pair (a fix naming none clears it), and an older one only adds its
	// finder and severity where they are newer and how early the incident was observed.
	const other = was !== undefined && (was.fix_repository !== repository || was.fix !== row.number);
	let newer: number | null = null;
	if (other && was.fix !== 0) {
		const [prior] = await rows<{ merged_ms: string | number | null }>(
			db,
			`SELECT toUnixTimestamp64Milli(merged_at) AS merged_ms FROM pulls FINAL
				WHERE repository = {repo:String} AND number = {number:UInt32}`,
			{ param_repo: was.fix_repository, param_number: String(was.fix) },
		);
		const before = prior?.merged_ms == null ? null : Number(prior.merged_ms);
		if (before !== null && before > ms) newer = before;
	}
	// A named incident's finder and severity each come from the latest-merged fix naming one, whatever order the fixes
	// arrive in. A stored value with no known merge counts as older, except against an older fix, where it counts as the
	// stored fix's, as a row written before merge times were kept may hold a newer fix's value.
	const takes = (value: unknown, stored: unknown, storedMs: string | number | null | undefined) => {
		if (value === null) return false;
		if (!named || stored == null) return true;
		const at = storedMs == null ? newer : Number(storedMs);
		return at === null || ms >= at;
	};
	const found = takes(line.found, was?.found, was?.found_ms);
	const severity = takes(line.severity, was?.severity, was?.severity_ms);
	const kept = named && was !== undefined;
	const fields = {
		found: found ? line.found : kept ? was.found : null,
		reviewer: found ? line.reviewer : kept ? was.reviewer : null,
		found_merged: found ? row.merged_at : kept ? was.found_merged : null,
		severity: severity ? line.severity : kept ? was.severity : null,
		severity_merged: severity ? row.merged_at : kept ? was.severity_merged : null,
	};
	if (was !== undefined && newer !== null) {
		return {
			...stored(was),
			repository: line.repository,
			incident,
			...fields,
			at: Number(was.at_ms) <= Date.parse(string(row.opened_at)) ? was.at : row.opened_at,
		};
	}
	const same = was !== undefined && was.culprit === line.culprit;
	const replaces =
		line.replaces ??
		(named && !other && was?.replaces != null
			? {
					repository: was.replaces_repository,
					number: was.replaces,
				}
			: null);
	return {
		repository: line.repository,
		culprit: line.culprit,
		culprit_merged: (same ? was.culprit_merged : null) ?? culprit?.merged_at ?? null,
		culprit_tier: same ? was.culprit_tier : null,
		culprit_size: (same ? was.culprit_size : null) ?? culprit?.size ?? null,
		culprit_writers: same ? was.culprit_writers : [],
		culprit_reviewers: same ? was.culprit_reviewers : [],
		fix_repository: repository,
		fix: row.number,
		incident,
		...fields,
		replaces_repository: replaces?.repository ?? null,
		replaces: replaces?.number ?? null,
		at:
			named && was !== undefined && Number(was.at_ms) < Date.parse(string(row.opened_at))
				? was.at
				: row.opened_at,
	};
}

interface Breakage {
	culprit: number;
	culprit_merged: string | null;
	culprit_tier: string | null;
	culprit_size: string | null;
	culprit_writers: unknown[];
	culprit_reviewers: unknown[];
	fix_repository: string;
	fix: number;
	found: string | null;
	reviewer: string | null;
	found_merged: string | null;
	found_ms: string | number | null;
	severity: string | null;
	severity_merged: string | null;
	severity_ms: string | number | null;
	replaces_repository: string | null;
	replaces: number | null;
	at: string;
	at_ms: string | number;
}

/** A stored breakage as a row to write back. */
function stored({ at_ms: _, found_ms: _found, severity_ms: _severity, ...row }: Breakage) {
	return row;
}

/** Verify and forward the original bytes before applying this server's event filters. */
export async function handleWebhook(request: Request, config: Webhook) {
	if (request.method !== "POST") return text(405, "POST required", { Allow: "POST" });
	const bytes = await boundedBytes(request, WEBHOOK_LIMIT);
	if (bytes === null) return text(413, "payload too large");
	const hex = /^sha256=([a-f0-9]{64})$/.exec(request.headers.get("x-hub-signature-256") ?? "")?.[1];
	if (!hex || !timingSafeEqual(Buffer.from(hex, "hex"), createHmac("sha256", config.secret).update(bytes).digest()))
		return text(401, "invalid signature");
	const headers = new Headers();
	for (const [key, value] of request.headers) {
		if (
			key.startsWith("x-github-") ||
			key.startsWith("x-hub-signature") ||
			key === "content-type" ||
			key === "user-agent"
		)
			headers.set(key, value);
	}
	// The Worker records a delivery before applying it, so it gets nearly all of GitHub's 10 s, and this server's own
	// processing runs beside it. Both are idempotent, so either failing fails the delivery for GitHub to redeliver.
	const forward = fetch(config.worker, {
		method: "POST",
		headers,
		body: new Uint8Array(bytes),
		redirect: "error",
		signal: AbortSignal.timeout(9000),
	}).then(async (reply) => {
		await reply.body?.cancel();
		return reply.ok;
	});
	const [worker, local] = await Promise.allSettled([forward, apply(request.headers, bytes, config)]);
	if (worker.status === "rejected") return text(502, "Worker forward failed");
	if (!worker.value) return text(502, "Worker refused delivery");
	if (local.status === "rejected") throw local.reason;
	return local.value ?? new Response(null, { status: 204 });
}

/** This server's filtered handling of a verified delivery: an error response, or null once applied. */
async function apply(headers: Headers, bytes: Buffer, config: Webhook): Promise<Response | null> {
	const event = headers.get("x-github-event");
	if (!event) return text(400, "missing GitHub event");
	if (["pull_request", "pull_request_review", "push", "delete"].includes(event)) {
		const delivery = headers.get("x-github-delivery");
		if (!delivery) return text(400, "missing GitHub delivery");
		const payload = object(JSON.parse(bytes.toString("utf8")));
		if (event === "push" || event === "delete") await config.onRef(event, payload, delivery);
		else await pullEvent(config.db, payload, event, delivery);
	}
	return null;
}

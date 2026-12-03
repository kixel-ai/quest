import { createHmac, timingSafeEqual } from "node:crypto";
import { branchQuest, causedBy, handBackWaits, recordedSize } from "@kixel-ai/quest-core/core";
import { object, string, type ObjectValue } from "@kixel-ai/quest-core/github/client";
import { type Connection, insert } from "./clickhouse";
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
	const repo = object(payload.repository);
	const repository = string(repo.full_name).toLowerCase();
	const repositoryId = repo.id ?? 0;
	if (typeof repositoryId !== "number" || !Number.isSafeInteger(repositoryId) || repositoryId < 0)
		throw new Error("invalid GitHub repository ID");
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
	if (repositoryId !== 0) {
		const at = review?.submitted_at ?? row.updated_at;
		await insert(db, "breakage_repository_names", [{ repository, repository_id: repositoryId, at, last_at: at }]);
	}
	if (event !== "pull_request" || payload.action !== "closed" || row.state !== "merged") return;
	const seen = new Set<string>();
	const lines = causedBy(row.body).filter((line) => {
		if (line.repository === repository && line.culprit === row.number) return false;
		const key = JSON.stringify([line.repository, line.incident ?? line.culprit]);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	if (lines.length === 0) return;
	// Each line is this fix's own report, sender 0; v_breakages folds it with every other report of its breakage.
	await insert(
		db,
		"breakage_reports",
		lines.map((line) => ({
			repository: line.repository,
			repository_id: line.repository === repository ? repositoryId : 0,
			incident: line.incident ?? "",
			sender: 0,
			fix_repository: repository,
			fix_repository_id: repositoryId,
			fix: row.number,
			culprit: line.culprit,
			found: line.found,
			reviewer: line.reviewer,
			severity: line.severity,
			replaces_repository: line.replaces?.repository ?? null,
			replaces: line.replaces?.number ?? null,
			at: row.opened_at,
			identity_at: row.merged_at,
		})),
	);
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
	// Run both writes concurrently, but report a failed forward without waiting for local processing so GitHub can
	// record the 502 within its delivery deadline.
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
	const applied = Promise.allSettled([apply(request.headers, bytes, config)]);
	const forwarded = await forward.catch(() => null);
	if (!forwarded) {
		void applied.then(([local]) => {
			if (local.status === "rejected")
				console.error("GitHub webhook local processing failed after a Worker forward failure", local.reason);
		});
		return text(502, forwarded === null ? "Worker forward failed" : "Worker refused delivery");
	}
	const [local] = await applied;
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

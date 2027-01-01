import { createHmac, timingSafeEqual } from "node:crypto";
import { branchQuest, claimBranch } from "@kixel-ai/quest-core/doc";
import { afkUnsure, handBackWaits, recordedSize } from "@kixel-ai/quest-core/pr-body";
import { type ObjectValue, object, string } from "@kixel-ai/quest-github/client";
import { boundedBytes, text } from "@kixel-ai/quest-protocol/http";
import { budgeted, type Connection, insert } from "./clickhouse";
import type { GitHub } from "./github";
import { issueEvent } from "./issues";
import { releaseEvent } from "./releases";
import {
	formerOwner,
	id,
	identity,
	observation,
	type RepositoryNames,
	type Resolve,
	repositoryEvent,
} from "./repositories";
import { waitItem } from "./tree";

/** GitHub’s maximum delivery size in bytes. */
export const WEBHOOK_LIMIT = 25 * 1024 * 1024;

/** Where GitHub App deliveries are verified and applied. */
export interface Webhook {
	secret: string;
	db: Connection;
	/** The internal owners' lowercase logins. A delivery about no repository or installation of theirs is dropped. */
	owners: readonly string[];
	/** Whether the App admits the repository with this ID, from memory. */
	admitted: (repository: number) => boolean;
	tagCommit: (repository: number, tag: string, installation: number) => Promise<string>;
	onRef: (event: string, payload: ObjectValue, delivery: string) => Promise<"queued" | undefined>;
	/** Seed the App's repositories from its own listing, as a membership delivery says they changed. */
	seed(): Promise<void>;
	/** Which repository GitHub serves a name as, to check a transferred repository's former name. */
	resolve: Resolve;
	/**
	 * Look up, after the delivery is answered, each merged fix's culprit ClickHouse holds no merged PR of, which a landed
	 * fix or new name or membership evidence may have admitted.
	 */
	culprits: () => void;
	/** Record, after the delivery is answered, the breakages of a fix a closed PR's delivery shows landed. */
	breakages: () => void;
	/** Invalidate cached writer grants after an access-control webhook. */
	invalidateGrants?: GitHub["invalidateGrants"];
	/** Latest repository-name evidence, when the server has loaded it at startup. */
	names?: RepositoryNames;
}

/** The PR row used by both the initial seed and signed updates, in the repository with ID `repositoryId`. */
export function pullRow(repository: string, repositoryId: number, pull: ObjectValue, merge_queue: boolean | null) {
	const head = object(pull.head);
	const ref = string(head.ref);
	const claimed = claimBranch(ref);
	const body = pull.body == null ? "" : String(pull.body);
	// A deleted fork leaves the head with no repository.
	const headRepository = head.repo == null ? null : identity(head.repo);
	return {
		repository,
		repository_id: repositoryId,
		number: pull.number,
		title: pull.title,
		state: pull.merged_at ? "merged" : pull.state,
		draft: pull.draft,
		auto_merge: pull.auto_merge != null,
		merge_queue,
		head_ref: ref,
		head_sha: head.sha,
		head_repository: headRepository?.name ?? "",
		head_repository_id: headRepository?.id ?? 0,
		base: object(pull.base).ref,
		author: object(pull.user).login,
		// Recorded so `v_claims` frees a claim branch only for a merge into the default branch, as `held()` does.
		default_branch: string(object(object(pull.base).repo).default_branch),
		quest: claimed === null ? null : branchQuest(claimed),
		size: recordedSize(body),
		waits: [],
		wait_items: handBackWaits(body).map(waitItem),
		afk_unsure: afkUnsure(body) > 0,
		body,
		opened_at: pull.created_at,
		merged_at: pull.merged_at,
		closed_at: pull.closed_at,
		updated_at: pull.updated_at,
	};
}

async function pullEvent(
	db: Connection,
	payload: ObjectValue,
	event: string,
	delivery: string,
	names?: RepositoryNames,
) {
	const signed = identity(payload.repository);
	const repository = signed.name;
	const pull = object(payload.pull_request);
	// Reviews and ordinary edits carry no native queue evidence.
	const action = event === "pull_request" ? payload.action : null;
	const reset =
		["opened", "reopened", "closed", "dequeued", "synchronize", "converted_to_draft", "ready_for_review"].includes(
			String(action),
		) ||
		(action === "edited" && payload.changes != null && object(payload.changes).base != null);
	const row = pullRow(repository, signed.id, pull, action === "enqueued" ? true : reset ? false : null);
	// Counted beside the row's own reads, which keep the body parsed.
	const unsure = afkUnsure(row.body);
	const review = event === "pull_request_review" ? object(payload.review) : null;
	// The delivery's repository is as GitHub sent it, so it held the name by the latest instant the payload dates: its
	// PR's update, a review's submission, or the repository's own update, which a rename moves. v_repository_aliases drops
	// what a later signed rename still contradicts.
	const held = [review?.submitted_at, object(payload.repository).updated_at].reduce<string>(
		(latest, at) => (typeof at === "string" && Date.parse(at) > Date.parse(latest) ? at : latest),
		string(row.updated_at),
	);
	if (names) await names.pull(db, observation(signed, held, event));
	else await insert(db, "repository_names", [observation(signed, held, event)]);
	await insert(db, "pull_events", [
		{
			repository,
			repository_id: signed.id,
			afk_unsure: unsure,
			waiting: row.wait_items.length,
			number: row.number,
			head_sha: row.head_sha,
			delivery,
			event,
			action: payload.action,
			actor: object(payload.sender).login,
			review_state: String(review?.state ?? "").toLowerCase(),
			at: review?.submitted_at ?? row.updated_at,
			closed_body: action === "closed" ? row.body : null,
		},
	]);
	await insert(db, "pulls", [row]);
}

function optionalString(value: unknown) {
	return value == null || value === "" ? null : string(value);
}

async function workflowEvent(
	db: Connection,
	event: "workflow_job" | "workflow_run",
	payload: ObjectValue,
	delivery: string,
) {
	const data = object(payload[event]);
	const common = {
		repository_id: identity(payload.repository).id,
		run_attempt: id(data.run_attempt),
		status: string(data.status),
		head_branch: optionalString(data.head_branch),
		created_at: optionalString(data.created_at),
		delivery,
	};
	if (event === "workflow_run") {
		await insert(db, "workflow_runs", [
			{
				...common,
				run_id: id(data.id),
				workflow_path:
					optionalString(data.path) ??
					(payload.workflow == null ? null : optionalString(object(payload.workflow).path)),
				event: optionalString(data.event),
				conclusion: optionalString(data.conclusion),
				name: optionalString(data.name),
				url: string(data.html_url),
				updated_at: optionalString(data.updated_at),
			},
		]);
		return;
	}
	if (!Array.isArray(data.labels)) throw new Error("invalid workflow job labels");
	await insert(db, "workflow_jobs", [
		{
			...common,
			run_id: id(data.run_id),
			job_id: id(data.id),
			workflow_name: optionalString(data.workflow_name),
			job_name: string(data.name),
			conclusion: optionalString(data.conclusion),
			started_at: optionalString(data.started_at),
			completed_at: optionalString(data.completed_at),
			runner_group_name: optionalString(data.runner_group_name),
			runner_name: optionalString(data.runner_name),
			labels: data.labels.map((value) => string(value)),
			html_url: string(data.html_url),
		},
	]);
}

/** Verify the original bytes, then apply this server's event filters; a failed write answers 502, so the redelivery sweep retries it. */
export async function handleWebhook(request: Request, config: Webhook) {
	if (request.method !== "POST") return text(405, "POST required", { Allow: "POST" });
	const bytes = await boundedBytes(request, WEBHOOK_LIMIT);
	if (bytes === null) return text(413, "payload too large");
	const hex = /^sha256=([a-f0-9]{64})$/.exec(request.headers.get("x-hub-signature-256") ?? "")?.[1];
	if (!hex || !timingSafeEqual(Buffer.from(hex, "hex"), createHmac("sha256", config.secret).update(bytes).digest()))
		return text(401, "invalid signature");
	try {
		const refused = await apply(request.headers, bytes, { ...config, db: budgeted(config.db) });
		return refused ?? new Response(null, { status: 204 });
	} catch (error) {
		console.error(
			"applying a webhook delivery failed",
			{ event: request.headers.get("x-github-event"), delivery: request.headers.get("x-github-delivery") },
			error,
		);
		return text(502, "the delivery could not be applied; redeliver it");
	}
}

const REPOSITORY_EVENTS = [
	"pull_request",
	"pull_request_review",
	"push",
	"delete",
	"release",
	"workflow_job",
	"workflow_run",
];
const ACCESS_EVENTS = ["member", "membership", "team", "organization"];
const EVENTS = new Set([
	...REPOSITORY_EVENTS,
	"issues",
	"repository",
	"installation",
	"installation_repositories",
	...ACCESS_EVENTS,
]);

/**
 * Whether a delivery is about an internal owner's installation or an admitted repository. Anyone may install the App,
 * so nothing else may cost a write, a GitHub request, or a seed.
 */
function admits(event: string, payload: ObjectValue, { owners, admitted }: Webhook): boolean {
	const internal = (login: string) => owners.includes(login.toLowerCase());
	if (event === "installation" || event === "installation_repositories")
		return internal(string(object(object(payload.installation).account).login));
	if (ACCESS_EVENTS.includes(event) && payload.repository == null) {
		const owner = payload.organization ?? object(payload.installation).account;
		return internal(string(object(owner).login));
	}
	const repository = identity(payload.repository);
	if (admitted(repository.id) || internal(repository.name.split("/")[0]!)) return true;
	// A repository leaving an internal owner is already its new owner's in the payload, but must still be withdrawn.
	const former = event === "repository" ? formerOwner(payload) : null;
	return former !== null && internal(former);
}

/** This server's filtered handling of a verified delivery: an error response, or null once applied. */
async function apply(headers: Headers, bytes: Uint8Array, config: Webhook): Promise<Response | null> {
	const event = headers.get("x-github-event");
	if (!event) return text(400, "missing GitHub event");
	if (!EVENTS.has(event)) return null;
	const payload = object(JSON.parse(new TextDecoder().decode(bytes)));
	if (!admits(event, payload, config)) return null;
	if (ACCESS_EVENTS.includes(event)) {
		// The sender is the administrator. Team and organization events can affect every collaborator,
		// including nested teams. Organization removals carry membership.user rather than member.
		const member =
			(event === "member" || event === "membership") && payload.member != null
				? id(object(payload.member).id)
				: undefined;
		if (event === "member" && payload.repository != null)
			config.invalidateGrants?.({ repository: id(object(payload.repository).id) }, member);
		else if (payload.installation != null)
			config.invalidateGrants?.({ installation: id(object(payload.installation).id) }, member);
		else if (payload.repository != null) config.invalidateGrants?.({ repository: id(object(payload.repository).id) });
		else config.invalidateGrants?.({ owner: string(object(payload.organization).login) }, member);
	} else if (REPOSITORY_EVENTS.includes(event)) {
		const delivery = headers.get("x-github-delivery");
		if (!delivery) return text(400, "missing GitHub delivery");
		if (event === "workflow_job" || event === "workflow_run") await workflowEvent(config.db, event, payload, delivery);
		else if (event === "release") {
			const repo = identity(payload.repository);
			await releaseEvent(config.db, repo, string(payload.action), object(payload.release), (tag) =>
				config.tagCommit(repo.id, tag, Number(object(payload.installation).id)),
			);
		} else if (event === "push" || event === "delete") {
			if (await config.onRef(event, payload, delivery)) return new Response(null, { status: 202 });
		} else {
			await pullEvent(config.db, payload, event, delivery, config.names);
			config.culprits();
			if (event === "pull_request" && payload.action === "closed") config.breakages();
		}
	} else if (event === "issues") {
		await issueEvent(config.db, payload);
	} else if (event === "repository") {
		config.invalidateGrants?.({ repository: id(object(payload.repository).id) });
		// An installation on all of an owner's repositories gains or loses one without an installation_repositories
		// delivery when it is created, transferred or deleted, and only the listing records archiving. Seed even when recording names fails (such as a
		// transfer's former-name lookup), which still fails the delivery so GitHub redelivers it.
		try {
			await repositoryEvent(config.db, payload, config.resolve, config.names);
		} finally {
			if (["created", "transferred", "deleted", "archived", "unarchived"].includes(String(payload.action)))
				await config.seed();
		}
		config.culprits();
	} else {
		config.invalidateGrants?.({ installation: id(object(payload.installation).id) });
		await config.seed();
		config.culprits();
	}
	return null;
}

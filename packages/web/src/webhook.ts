import * as fanout from "./fanout";
import { credentials, forget } from "./installation";
import { notify } from "./live";
import * as repos from "./repos";
import type { Read } from "./runs";

/** Whether `signature`, GitHub's `X-Hub-Signature-256`, is the HMAC of `body` under the App's webhook secret. */
async function signed(secret: string, signature: string | undefined, body: ArrayBuffer): Promise<boolean> {
	const hex = /^sha256=([0-9a-f]{64})$/.exec(signature ?? "")?.[1];
	if (!hex) return false;
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	const digest = Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
	// verify compares in constant time.
	return crypto.subtle.verify("HMAC", key, digest, body);
}

/** The events that change one repository's index: its tree, its claims, its pull requests' status, or its runs. */
const REPOSITORY_EVENTS = [
	// A repository made private or public: handled below, like any delivery saying its visibility changed.
	"repository",
	"push",
	"pull_request",
	"pull_request_review",
	"pull_request_review_comment",
	"issue_comment",
	"commit_comment",
	"check_run",
	"check_suite",
	"status",
	"workflow_job",
	"workflow_run",
];

/** A signed delivery that does not have the shape its event promises. */
class Malformed extends Error {}

/** The value at a path of keys in a payload. */
function at(payload: unknown, path: string): unknown {
	let value = payload;
	for (const key of path.split(".")) {
		if (typeof value !== "object" || value === null) throw new Malformed(`no ${path}`);
		value = (value as Record<string, unknown>)[key];
	}
	return value;
}

function id(payload: unknown, path: string): number {
	const value = at(payload, path);
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Malformed(`bad ${path}`);
	return value;
}

function flag(payload: unknown, path: string): boolean {
	const value = at(payload, path);
	if (typeof value !== "boolean") throw new Malformed(`bad ${path}`);
	return value;
}

function text(payload: unknown, path: string): string {
	const value = at(payload, path);
	if (typeof value !== "string") throw new Malformed(`bad ${path}`);
	return value;
}

function optionalText(payload: unknown, path: string): string | null | undefined {
	const value = at(payload, path);
	if (value != null && typeof value !== "string") throw new Malformed(`bad ${path}`);
	return value;
}

/** Whether a `workflow_run` delivery is a scheduled run's completion, the only one read. */
const scheduledCompletion = (payload: unknown) =>
	text(payload, "action") === "completed" && text(payload, "workflow_run.event") === "schedule";

/** A scoped read, with a commit-wide fallback that an older repository object can process. */
function runChange(sha: string, read: Read) {
	return { heads: [sha], runs: [read] };
}

/**
 * Applies one delivery from GitHub. Only the signature makes it trusted, and even then it only says what to read
 * again: the index is written from GitHub's API, never from a payload, so a delivery late or out of order
 * cannot roll a row back. A delivery whose visibility differs from the row refreshes its installation.
 */
export async function receive(env: Env, req: Request, now: number): Promise<Response> {
	const app = await credentials(env);
	if (!app) return new Response("No GitHub App yet.", { status: 503 });
	const body = await req.arrayBuffer();
	if (!(await signed(app.webhookSecret, req.headers.get("X-Hub-Signature-256") ?? undefined, body))) {
		return new Response("Bad signature.", { status: 401 });
	}
	const delivery = req.headers.get("X-GitHub-Delivery");
	const event = req.headers.get("X-GitHub-Event");
	if (!delivery || !/^[A-Za-z0-9-]{1,100}$/.test(delivery) || !event) {
		return new Response("Missing delivery headers.", { status: 400 });
	}
	if (!(await repos.firstDelivery(env, delivery, now))) return new Response("Already applied.");
	try {
		let payload: unknown;
		try {
			payload = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
		} catch {
			throw new Malformed("not JSON");
		}
		await apply(env, event, payload, now);
	} catch (err) {
		await repos.forgetDelivery(env, delivery);
		if (err instanceof Malformed) return new Response(`Malformed ${event} delivery: ${err.message}.`, { status: 400 });
		throw err;
	}
	return new Response("Applied.");
}

/**
 * Whether a push to a `quest/` branch can change its claim: creating or deleting it, or moving one no open PR comes
 * from, whose claim turns on whether its tip is still a merged PR's head. An open PR from it holds the claim either way.
 */
async function claimMoved(env: Env, repositoryId: number, payload: unknown, ref: string): Promise<boolean> {
	if (flag(payload, "created") || flag(payload, "deleted")) return true;
	const open = await fanout
		.index(env, repositoryId)
		.prepare("SELECT 1 FROM pulls WHERE repository_id = ? AND head_ref = ? LIMIT 1")
		.bind(repositoryId, ref.slice("refs/heads/".length))
		.first();
	return open === null;
}

async function apply(env: Env, event: string, payload: unknown, now: number): Promise<void> {
	// Which action it was does not matter: the installation's object reads its current state from GitHub.
	if (event === "installation" || event === "installation_repositories") {
		const installation = id(payload, "installation.id");
		// Who installed it is a fact of the `created` delivery alone, which no later read of GitHub's can say.
		const installer =
			event === "installation" && text(payload, "action") === "created" ? text(payload, "sender.login") : null;
		// The repositories it reaches may have changed, which only a new token lists.
		await forget(env, installation);
		const indexed = await repos.installation(env, installation).refresh(installation, now, installer);
		// A repository just added is shown to its account's members, whose open pages read again.
		if (indexed) await notify(env, null);
		return;
	}
	// The rules that decide which checks a base requires changed, so every open PR's checks may have too.
	if (event === "branch_protection_rule" || event === "repository_ruleset") {
		const installation = id(payload, "installation.id");
		// An organization's ruleset names no repository and may apply to any of the installation's.
		const query =
			at(payload, "repository") == null
				? env.DB.prepare(`SELECT id FROM repositories WHERE installation_id = ?`).bind(installation)
				: env.DB.prepare(`SELECT id FROM repositories WHERE installation_id = ? AND id = ?`).bind(
						installation,
						id(payload, "repository.id"),
					);
		const { results } = await query.all<{ id: number }>();
		for (const repository of results) {
			await repos.repository(env, repository.id).changed({ statuses: true });
			// Which bases a queue serves, and what their picks need, come from the same rules, so one not served may be now.
			await repos.repository(env, repository.id).poke({ all: true });
		}
		return;
	}
	if (!REPOSITORY_EVENTS.includes(event)) return;
	// Every run sends several of these, and only a scheduled completion is read, so the rest skip the repository lookup.
	if (event === "workflow_run" && !scheduledCompletion(payload)) return;

	const repositoryId = id(payload, "repository.id");
	const installation = id(payload, "installation.id");
	const visibility = at(payload, "repository.private");
	// Only a repository this installation is indexed under, so a delivery cannot reach another installation's rows.
	const row = await env.DB.prepare(
		`SELECT owner, name, default_branch, private FROM repositories
		WHERE id = ? AND installation_id = ?`,
	)
		.bind(repositoryId, installation)
		.first<{ owner: string; name: string; default_branch: string; private: number }>();
	if (!row) {
		// One created in or transferred into an installation on all repositories, which sends no
		// `installation_repositories`, so only a new token lists it.
		if (event === "repository") {
			await forget(env, installation);
			const indexed = await repos.installation(env, installation).refresh(installation, now);
			if (indexed) await notify(env, null);
		}
		return;
	}
	const repository = repos.repository(env, repositoryId);
	// Its visibility changed, which the installation's object reads from GitHub rather than from the payload.
	if (typeof visibility === "boolean" && (visibility ? 1 : 0) !== row.private)
		await repos
			.installation(env, installation)
			.refresh(installation, now)
			.catch((err) => console.error("reading an installation whose repository changed visibility failed:", err));
	switch (event) {
		case "repository":
			return;
		case "push": {
			const ref = text(payload, "ref");
			if (ref.startsWith("refs/heads/")) await repository.poke({ gated: true, base: ref.slice("refs/heads/".length) });
			// A base that moved may change whether its PRs merge cleanly, which no webhook of theirs says.
			if (ref.startsWith("refs/heads/")) await repository.changed({ base: ref.slice("refs/heads/".length) });
			if (ref === `refs/heads/${row.default_branch}`) await repository.changed({ tree: true });
			else if (ref.startsWith("refs/heads/quest/") && (await claimMoved(env, repositoryId, payload, ref)))
				await repository.changed({ claims: true });
			return;
		}
		case "pull_request": {
			const action = text(payload, "action");
			await repository.changed({
				pulls: [id(payload, "pull_request.number")],
				claims: action === "opened" || action === "closed" || action === "reopened",
			});
			// A pick may start a queue on a base none serves yet; anything else concerns only the queues already there.
			if (action === "auto_merge_enabled") await repository.poke({ base: text(payload, "pull_request.base.ref") });
			else await repository.poke({ gated: true });
			return;
		}
		case "pull_request_review":
			await repository.changed({ pulls: [id(payload, "pull_request.number")] });
			await repository.poke({ gated: true });
			return;
		// A reply in a review thread, which `quest wait` reports.
		case "pull_request_review_comment":
			await repository.changed({ pulls: [id(payload, "pull_request.number")] });
			return;
		// A comment on a commit, which `quest wait` reports for a PR's commits.
		case "commit_comment":
			await repository.commitCommented();
			return;
		case "issue_comment":
			// The queue's drop comments are on the PR; an issue's own comments change nothing indexed.
			if (at(payload, "issue.pull_request") != null) await repository.changed({ pulls: [id(payload, "issue.number")] });
			return;
		case "workflow_job":
			// A rerun of an old workflow is outside the daily search. Read its own history if its suite is missed.
			if (text(payload, "action") === "completed" && id(payload, "workflow_job.run_attempt") > 1) {
				const sha = text(payload, "workflow_job.head_sha");
				await repository.changed(
					runChange(sha, {
						kind: "head",
						sha,
						scope: {
							kind: "workflow",
							id: id(payload, "workflow_job.run_id"),
						},
					}),
				);
			}
			return;
		case "workflow_run": {
			// A scheduled completion must be discovered even when another suite at its SHA has already been read.
			await repository.changed(
				runChange(text(payload, "workflow_run.head_sha"), {
					kind: "run",
					completion: true,
					id: id(payload, "workflow_run.id"),
					attempt: id(payload, "workflow_run.run_attempt"),
					known: {
						branch: optionalText(payload, "workflow_run.head_branch") ?? "",
						event: "schedule",
						workflow: optionalText(payload, "workflow_run.name") ?? "",
						seen: {
							status: text(payload, "workflow_run.status"),
							conclusion: optionalText(payload, "workflow_run.conclusion") ?? null,
							updated: text(payload, "workflow_run.updated_at"),
						},
					},
				}),
			);
			return;
		}
		default: {
			// A check or status names its commit, and a check run omits PRs from forks, so its PRs are found by head.
			const sha = text(payload, event === "status" ? "sha" : `${event}.head_sha`);
			await repository.poke({ commit: sha });
			const action = text(payload, event === "status" ? "state" : "action");
			// Only a check or suite that finished, or a status that settled, is worth reading a pull request's status again
			// for; one starting would cost a read of every pull request at the commit for each job, so it only stops serving
			// them. A finished Actions suite also reads its own run's attempts, including reruns too old for the daily pass.
			// A `quest review` status decides the review record of a pull request whose record names its commit, which a
			// carried review leaves older than its head.
			const reviewed = event === "status" && at(payload, "context") === "quest review";
			const actionsSuite =
				event === "check_suite" &&
				at(payload, "check_suite.app") != null &&
				at(payload, "check_suite.app.slug") === "github-actions";
			if (event === "status" ? action !== "pending" : action === "completed")
				await repository.changed({
					commit: sha,
					...(actionsSuite
						? runChange(sha, {
								kind: "head",
								sha,
								scope: {
									kind: "suite",
									id: id(payload, "check_suite.id"),
									branch: optionalText(payload, "check_suite.head_branch"),
								},
							})
						: {}),
					...(reviewed ? { reviewed } : {}),
				});
			else await repository.started(sha);
		}
	}
}

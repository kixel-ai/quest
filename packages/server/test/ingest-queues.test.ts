import { beforeAll, expect, spyOn, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { GITHUB_READ_TOKEN } from "@kixel-ai/quest-protocol/ingest/github-token";
import { PR_STATE } from "@kixel-ai/quest-protocol/pr-state";
import { brokerTokens, ingestTokens, tokenDigests } from "../src/auth";
import { routes } from "../src/main";
import { recovery } from "../src/redelivery";
import { refEvents } from "../src/refs";
import { type Connection, insert, rows } from "../src/shared/clickhouse";
import { RepositoryNames } from "../src/shared/repositories";
import { treeSyncQueue } from "../src/shared/tree-sync-worker";
import { handleWebhook, type Webhook } from "../src/shared/webhook";
import { sharedClickHouse } from "./clickhouse";
import { pushApps } from "./push-apps";
import { admit, repositoryId, sha } from "./seed";

let db: Connection;
let reader: Connection;
beforeAll(async () => {
	({ db, reader } = await sharedClickHouse());
});
const hour = 3_600_000;
const start = Date.parse("2026-01-02T00:00:00Z");
const iso = (time: number) => new Date(time).toISOString();
const unexpected = async () => {
	throw new Error("unexpected webhook side effect");
};
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

async function deliver(event: string, fields: object, config: Partial<Webhook>) {
	const body = JSON.stringify({
		sender: { id: 999, login: "actor" },
		installation: { id: 1, account: { login: "org" } },
		organization: { login: "org" },
		...fields,
	});
	const signature = createHmac("sha256", "secret").update(body).digest("hex");
	return handleWebhook(
		new Request("http://server/webhooks/github", {
			method: "POST",
			body,
			headers: {
				"x-github-event": event,
				"x-github-delivery": crypto.randomUUID(),
				"x-hub-signature-256": `sha256=${signature}`,
			},
		}),
		{
			db,
			secret: "secret",
			owners: ["org"],
			admitted: () => true,
			resolve: unexpected,
			seed: unexpected,
			onRef: unexpected,
			tagCommit: unexpected,
			culprits: () => {},
			breakages: () => {},
			...config,
		},
	);
}

test("PR state shares grants, the broker refreshes them, and signed events invalidate the affected writer", async () => {
	await admit(db, "org/repo");
	let checks = 0;
	let allowed = true;
	const gh = await pushApps((_, step) => {
		if (step !== "permission") return;
		checks++;
		return Response.json({ permission: allowed ? "write" : "read", user: { id: 432854 } });
	}, []);
	const repository = { id: repositoryId("org/repo"), full_name: "org/repo", updated_at: iso(start) };
	const tokens = ingestTokens(`kixelated:432854@desktop=${digest("host")}`);
	const server = routes({
		query: { readonly: reader, tokens: [] },
		ingest: {
			db,
			tokens,
			brokerTokens: brokerTokens(`kixelated:432854@desktop=${digest("broker")}`, tokens),
			oidc: null,
			canPush: gh.canPush,
			now: () => start,
			readToken: unexpected,
		},
	});
	const state = async () =>
		(
			await server.fetch(
				new Request(`http://server${PR_STATE.path}`, {
					method: "POST",
					headers: { authorization: "Bearer host" },
					body: JSON.stringify({ pulls: [{ repositoryId: repository.id, number: 1 }] }),
				}),
			)
		).status;
	expect(await state()).toBe(200);
	expect(await state()).toBe(200);
	expect(checks).toBe(1);
	allowed = false;
	const broker = await server.fetch(
		new Request(`http://server${GITHUB_READ_TOKEN}?repository=org/repo`, {
			headers: { authorization: "Bearer broker" },
		}),
	);
	expect(broker.status).toBe(404);
	expect(await state()).toBe(403);
	expect(checks).toBe(2);
	const member = { id: 432854 };
	for (const [event, fields] of [
		["member", { member, repository }],
		["membership", { member }],
		["team", {}],
		["organization", { action: "member_removed", membership: { user: member } }],
		["repository", { repository, action: "edited" }],
		["installation", {}],
		["installation_repositories", {}],
	] as const) {
		const before = checks;
		allowed = !allowed;
		const response = await deliver(event, fields, { invalidateGrants: gh.invalidateGrants, seed: async () => {} });
		expect(response.status).toBe(204);
		expect(await state()).toBe(allowed ? 200 : 403);
		expect(await state()).toBe(allowed ? 200 : 403);
		expect(checks).toBe(before + 1);
	}
});

test("PR and review events reuse seeded names and retain branch changes and rename boundaries", async () => {
	const id = 9012;
	await insert(db, "repository_names", [
		{ repository_id: id, name: "org/before", default_branch: "main", at: iso(start), source: "seed" },
	]);
	const names = new RepositoryNames();
	await names.load(db);
	const post = async (event: string, name: string, branch: string, date: number) => {
		const updated_at = iso(start + date * 1000);
		const repository = { id, full_name: name, default_branch: branch, updated_at };
		const response = await deliver(
			event,
			{
				action: event === "repository" ? "renamed" : "edited",
				repository,
				changes: { repository: { name: { from: "before" } } },
				pull_request: {
					number: 1,
					title: "fix",
					state: "open",
					draft: false,
					head: { ref: "feat", sha: sha(1), repo: repository },
					base: { ref: branch, repo: repository },
					user: { login: "user" },
					body: "",
					created_at: iso(start),
					updated_at,
				},
				review: { submitted_at: updated_at },
			},
			{ names },
		);
		expect(response.status).toBe(204);
	};
	await post("pull_request", "org/before", "main", 1);
	await post("pull_request_review", "org/before", "main", 2);
	await Promise.all([3, 4].map((i) => post("pull_request", "org/before", "next", i)));
	await post("repository", "org/after", "next", 5);
	await post("pull_request_review", "org/after", "next", 6);
	expect(
		await rows(
			db,
			`SELECT name, default_branch, source FROM repository_names FINAL WHERE repository_id=${id} ORDER BY at`,
		),
	).toEqual([
		{ name: "org/before", default_branch: "main", source: "seed" },
		{ name: "org/before", default_branch: "next", source: "pull_request" },
		{ name: "org/before", default_branch: "next", source: "repository.renamed.from" },
		{ name: "org/after", default_branch: "next", source: "repository.renamed" },
	]);
});

test("restarts restore the partial window, original failure time and expired GUIDs together", async () => {
	let clock = start;
	const retries: string[] = [];
	let pages = 0;
	let refused = false;
	const attempt = (guid: string, id: number, at: number, redelivery = false) => ({
		guid,
		id,
		delivered_at: iso(at),
		status: "Failed",
		redelivery,
	});
	let listing = [attempt("lost", 1, clock - 71 * hour), attempt("new", 2, clock)];
	const restart = async () => {
		const sweeps = recovery(
			async (path, method) => {
				if (method === "POST") {
					retries.push(path);
					return new Response(null, { status: refused ? 503 : 202 });
				}
				pages++;
				if (path.includes("cursor")) return Response.json([]);
				return Response.json(listing, {
					headers: { link: '<https://api.github.com/app/hook/deliveries?cursor=older>; rel="next"' },
				});
			},
			() => clock,
			{ db, appId: 42 },
		);
		await sweeps.sweep();
		return sweeps.state();
	};
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await restart()).toMatchObject({ status: "ok", unresolved: ["lost", "new"] });
		expect(pages).toBe(2);
		clock += hour;
		const old = { ...attempt("old", 3, clock - 2 * hour), status: "OK" };
		listing = [attempt("lost", 4, clock, true), old];
		expect(await restart()).toMatchObject({ status: "ok", unresolved: ["new"], expiredCount: 1 });
		expect(pages).toBe(3);
		clock += hour;
		listing = [attempt("lost", 5, clock, true), attempt("new", 6, clock, true), old];
		refused = true;
		expect(await restart()).toMatchObject({ status: "error", unresolved: ["new"], expiredCount: 1 });
		clock += hour;
		refused = false;
		expect(await restart()).toMatchObject({ status: "ok", unresolved: ["new"], expiredCount: 1 });
		expect(retries.map((path) => path.split("/").at(-2))).toEqual(["1", "2", "6", "6"]);
		listing = [{ ...attempt("new", 7, clock), status: "OK" }, old];
		expect(await restart()).toMatchObject({ status: "ok", unresolved: [], expiredCount: 1 });
		expect(await restart()).toMatchObject({ status: "ok", unresolved: [], expiredCount: 1 });
	} finally {
		errors.mockRestore();
	}
});

test("an acknowledged push survives failure and restart, blocks newer pushes, and snapshots a force-push back", async () => {
	let clock = start;
	const reads: string[] = [];
	let broken = true;
	const worker = () =>
		treeSyncQueue(
			db,
			{
				token: async (installation) => {
					expect(installation).toBe(1);
					return "token";
				},
				fetchTree: async (repo, commit) => {
					reads.push(`${repo.id}/${commit}`);
					if (broken && repo.id === 101) throw new Error("GitHub 503");
					return new Map([
						["quest/m0/work.md", "# [M] Work\n\n## Goal\n\nDo it."],
						[
							"flake.lock",
							JSON.stringify({
								root: "root",
								nodes: {
									root: { inputs: { lib: "lib" } },
									lib: { locked: { type: "github", owner: "org", repo: "lib", rev: commit } },
								},
							}),
						],
					]);
				},
			},
			() => clock,
		);
	const first = worker();
	const onRef = refEvents(db, unexpected, first.enqueue);
	const push = async (id: number, n: number, seconds: number) => {
		const response = await deliver(
			"push",
			{
				repository: { id, full_name: `org/r${id}`, default_branch: "main", pushed_at: start / 1000 + seconds },
				ref: "refs/heads/main",
				after: sha(n),
				forced: true,
				commits: [],
			},
			{ onRef },
		);
		expect(response.status).toBe(202);
	};
	const health = async () => {
		const server = routes({
			query: { readonly: reader, tokens: tokenDigests(digest("reader")) },
			health: {
				expectedHosts: [],
				staleMinutes: 120,
				redelivery: () => ({ status: "unconfigured" }),
				disabledStreams: ["queue_snapshots"],
				signal: () => new AbortController().signal,
			},
			ingest: { db, tokens: [], now: Date.now, oidc: null },
		});
		return server.fetch(new Request("http://server/api/health", { headers: { authorization: "Bearer reader" } }));
	};
	await push(101, 2, 2);
	await push(101, 1, 1);
	await push(101, 1, 3);
	await push(102, 4, 1);
	expect(reads).toEqual([]);
	expect(await rows(db, "SELECT commit FROM pending_tree_syncs FINAL")).toHaveLength(4);
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		await first.schedule();
		await first.stop();
		expect(errors).toHaveBeenCalledTimes(1);
		expect(reads.sort()).toEqual([`101/${sha(1)}`, `102/${sha(4)}`]);
		const degraded = await health();
		expect(degraded.status).toBe(503);
		expect(await degraded.json()).toMatchObject({
			checks: { treeSync: { ok: false, pending: 3, stuck: 3, oldest: iso(start) } },
		});
		broken = false;
		const restarted = worker();
		await push(101, 1, 1);
		await restarted.schedule();
		expect(reads).toHaveLength(2);
		const [head] = await rows<{ retry: string; attempts: number }>(
			db,
			"SELECT toUnixTimestamp64Milli(next_retry_at) AS retry, attempts FROM pending_tree_syncs FINAL WHERE repository_id=101 ORDER BY pushed_at LIMIT 1",
		);
		expect(head!.attempts).toBe(1);
		clock = Number(head!.retry);
		expect(clock).toBeGreaterThan(start);
		await Promise.all([restarted.schedule(), restarted.schedule()]);
		await push(101, 2, 2);
		await restarted.schedule();
		await restarted.stop();
		expect(reads.slice(2)).toEqual([1, 2, 1].map((n) => `101/${sha(n)}`));
		expect(await (await health()).json()).toMatchObject({
			checks: { treeSync: { ok: true, pending: 0, stuck: 0, oldest: null } },
		});
		expect(
			await rows(db, "SELECT commit, quests FROM quest_trees FINAL WHERE repository_id=101 ORDER BY pushed_at"),
		).toEqual([1, 2, 1].map((n) => ({ commit: sha(n), quests: 1 })));
		// Pin snapshots replace an earlier observation of the same SHA. Reverting must move it to the latest push.
		expect(
			await rows(
				db,
				"SELECT commit_sha, pins, toString(toUnixTimestamp64Milli(pushed_at)) AS at FROM repo_pin_snapshots FINAL WHERE repository_id=101 ORDER BY pushed_at",
			),
		).toEqual([
			{ commit_sha: sha(2), pins: 1, at: String(start + 2000) },
			{ commit_sha: sha(1), pins: 1, at: String(start + 3000) },
		]);
		expect(await rows(db, "SELECT DISTINCT path FROM quest_snapshots WHERE repository_id=101")).toEqual([
			{ path: "quest/m0/work.md" },
		]);
		expect(await rows(db, "SELECT DISTINCT upstream_repository FROM repo_pins WHERE repository_id=101")).toEqual([
			{ upstream_repository: "org/lib" },
		]);
	} finally {
		errors.mockRestore();
	}
});

test("an aged poisoned tree head gets six attempts before it unblocks a newer push", async () => {
	let clock = start;
	let broken = true;
	const reads: string[] = [];
	const queue = treeSyncQueue(
		db,
		{
			token: async () => "token",
			fetchTree: async (repository, commit) => {
				reads.push(`${repository.id}/${commit}`);
				if (broken) throw new Error("malformed tree");
				return new Map([["quest/m0/work.md", "# [M] Work\n\n## Goal\n\nDo it."]]);
			},
		},
		() => clock,
	);
	const repository = { id: 103, name: "org/r103", created: null };
	await queue.enqueue(repository, sha(1), iso(start), 1);
	clock = start + 4 * 24 * hour;
	for (let attempt = 0; attempt < 6; attempt++) {
		const [row] = await rows<{ retry: string }>(
			db,
			"SELECT toString(toUnixTimestamp64Milli(next_retry_at)) AS retry FROM pending_tree_syncs FINAL WHERE repository_id=103",
		);
		clock = Math.max(clock, Number(row!.retry));
		await queue.schedule();
	}
	expect(reads).toEqual(Array.from({ length: 6 }, () => `103/${sha(1)}`));
	expect(await rows(db, "SELECT * FROM pending_tree_syncs FINAL WHERE repository_id=103")).toEqual([]);
	broken = false;
	await queue.enqueue(repository, sha(2), iso(start + 1000), 1);
	await queue.schedule();
	await queue.stop();
	expect(reads.at(-1)).toBe(`103/${sha(2)}`);
});

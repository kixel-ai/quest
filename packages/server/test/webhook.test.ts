import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { type Connection, exec, insert, rows } from "../src/clickhouse";
import { DATABASE, migrate } from "../src/migrate";
import { redeliver } from "../src/redelivery";
import { refEvents } from "../src/refs";
import { writeTree } from "../src/tree";
import { routes } from "../src/main";
import { ingestTokens } from "../src/auth";
import { startClickHouse, type TestServer } from "./clickhouse";
import { sha } from "./seed";

let server: TestServer;
let worker: ReturnType<typeof Bun.serve>;
let db: Connection;
let api: ReturnType<typeof Bun.serve>;
let status = 204;
let refWrite: Promise<void> | undefined;
const calls: { headers: Headers; bytes: Buffer }[] = [];
beforeAll(async () => {
	server = await startClickHouse();
	db = { ...server.admin, database: DATABASE };
	await migrate(server.admin, "reader");
	worker = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(r) {
			calls.push({ headers: r.headers, bytes: Buffer.from(await r.arrayBuffer()) });
			if (status === 302) return Response.redirect(r.url);
			return new Response(null, { status });
		},
	});
	const tokens = ingestTokens(
		["worker", "queue"]
			.map((host) => `owner:1@${host}=${createHash("sha256").update(host).digest("hex")}`)
			.join(","),
	);
	api = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: routes({
			query: { readonly: db, tokens: [] },
			ingest: { db, tokens, oidc: null, now: Date.now, queueSender: "owner@queue" },
			webhook: {
				db,
				secret: "secret",
				worker: worker.url.href,
				onRef: async () => {
					if (!refWrite) throw new Error("unexpected ref request");
					await refWrite;
				},
			},
		}),
	});
});
afterAll(async () => {
	await api?.stop(true);
	await worker?.stop(true);
	await server?.stop();
});

function deliver(
	event: string,
	bytes: Buffer,
	id: string,
	{
		signature = createHmac("sha256", "secret").update(bytes).digest("hex"),
		signal,
	}: {
		signature?: string | null;
		signal?: AbortSignal;
	} = {},
) {
	return fetch(new URL("/webhooks/github", api.url), {
		method: "POST",
		body: new Uint8Array(bytes),
		signal,
		headers: {
			"x-github-delivery": id,
			"x-github-event": event,
			...(signature !== null && { "x-hub-signature-256": "sha256=" + signature }),
		},
	});
}

test("only authenticated bytes reach the Worker, including ignored event types; a failed forward fails the delivery", async () => {
	const bytes = Buffer.from([255, 0, 65]);
	for (const invalid of [null, "0".repeat(64)])
		expect((await deliver("installation", bytes, "i", { signature: invalid })).status).toBe(401);
	expect(calls).toHaveLength(0);
	expect((await deliver("installation", bytes, "i")).status).toBe(204);
	expect(calls[0]?.bytes).toEqual(bytes);
	expect(calls[0]?.headers.get("x-github-delivery")).toBe("i");
	status = 503;
	try {
		expect((await deliver("workflow_run", bytes, "w")).status).toBe(502);
	} finally {
		status = 204;
	}
});

test.each([
	[302, "Worker forward failed"],
	[503, "Worker refused delivery"],
] as const)("a Worker %i fails the delivery before a late local error is logged", async (workerStatus, message) => {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const error = new Error("local ref write failed");
	const logged = spyOn(console, "error").mockImplementation(() => {});
	refWrite = promise;
	status = workerStatus;
	try {
		const response = await deliver("push", Buffer.from("{}"), "pending-ref", { signal: AbortSignal.timeout(2000) });
		expect(response.status).toBe(502);
		expect(await response.text()).toContain(message);
		reject(error);
		await new Promise<void>((done) => setImmediate(done));
		expect(logged).toHaveBeenCalledWith(
			"GitHub webhook local processing failed after a Worker forward failure",
			error,
		);
	} finally {
		resolve();
		refWrite = undefined;
		status = 204;
		logged.mockRestore();
	}
});

const repo = "org/base";
const old = "2026-01-01T00:00:00Z";
const newer = "2026-01-02T00:00:00Z";
const fix = {
	number: 9,
	title: "fix",
	state: "open",
	draft: true,
	head: { ref: "quest/m0/a", sha: sha(1), repo: { full_name: repo } },
	base: { ref: "main" },
	user: { login: "actor" },
	body: "## Models\n- Size: M\n\n## Waiting\n- Maintainer (action): check\n\n## Caused by\n- other/project#3 - wrong (found by check; severity high; replaces https://github.com/other/project/pull/4)",
	created_at: old,
	updated_at: old,
	merged_at: null,
	closed_at: null,
};
const event = (pr: object, action: string, review?: object) =>
	Buffer.from(
		JSON.stringify({
			action,
			pull_request: pr,
			review,
			repository: { full_name: repo },
			sender: { login: "actor" },
		}),
	);
test("PR and review deliveries deduplicate, older payloads lose and a merged cross-repository fix records both repositories", async () => {
	const merged = {
		...fix,
		body: fix.body + "\n- org/base#5 - wrong (found by queue)",
		state: "closed",
		merged_at: newer,
		closed_at: newer,
		updated_at: newer,
	};
	// A host's earlier record of the same breakage, whose culprit record the fix's own read lacks, and a culprit PR
	// known only from its webhook.
	await insert(db, "breakages", [
		{
			repository: "other/project",
			culprit: 3,
			culprit_merged: "2025-12-01T00:00:00Z",
			culprit_size: "S",
			culprit_writers: [{ harness: "claude", model: "m", effort: "high" }],
			fix_repository: repo,
			fix: 9,
			incident: "",
			found: "check",
			at: old,
		},
	]);
	await insert(db, "pulls", [
		{
			repository: repo,
			number: 5,
			state: "merged",
			head_ref: "x",
			head_sha: sha(5),
			size: "L",
			merged_at: old,
			updated_at: old,
		},
	]);
	for (const [kind, data, id] of [
		["pull_request", event(merged, "closed"), "merge"],
		["pull_request", event(merged, "closed"), "merge"],
		["pull_request_review", event(fix, "submitted", { state: "APPROVED", submitted_at: old }), "review"],
	] as const)
		expect((await deliver(kind, data, id)).status).toBe(204);
	expect(
		await rows(
			db,
			"SELECT state,size,quest,head_repository,length(waits) AS waits FROM pulls FINAL WHERE number = 9",
		),
	).toEqual([{ state: "merged", size: "M", quest: "quest/m0/a.md", head_repository: repo, waits: 1 }]);
	expect(await rows(db, "SELECT delivery,review_state FROM pull_events FINAL ORDER BY delivery")).toEqual([
		{ delivery: "merge", review_state: "" },
		{ delivery: "review", review_state: "approved" },
	]);
	expect(
		await rows(
			db,
			`SELECT repository,culprit,toString(culprit_merged) AS culprit_merged,culprit_size,length(culprit_writers) AS writers,
				fix_repository,fix,severity,replaces_repository,replaces FROM breakages FINAL ORDER BY repository`,
		),
	).toEqual([
		{
			repository: repo,
			culprit: 5,
			culprit_merged: "2026-01-01 00:00:00.000",
			culprit_size: "L",
			writers: 0,
			fix_repository: repo,
			fix: 9,
			severity: null,
			replaces_repository: null,
			replaces: null,
		},
		{
			repository: "other/project",
			culprit: 3,
			culprit_merged: "2025-12-01 00:00:00.000",
			culprit_size: "S",
			writers: 1,
			fix_repository: repo,
			fix: 9,
			severity: "high",
			replaces_repository: "other/project",
			replaces: 4,
		},
	]);
});

test("a frozen tree reflects PR and ref transitions, trusted queue landings and expired inherited schedules", async () => {
	const repository = "org/live";
	const files = new Map([
		["quest/m0/a.md", "# [M] A"],
		["quest/m0/b.md", "# [S] B"],
		["quest/m0/c.md", "# [S] C\n## Scheduled\n- 2000-01-01"],
		["quest/m0/epic/README.md", "# Epic\n## Scheduled\n- 2000-01-02\n## Required\n- [B](/quest/m0/b.md)"],
		["quest/m0/epic/d.md", "# [S] D"],
		["quest/m0/undated.md", "# [S] Undated\n## Scheduled\n- after launch"],
	]);
	await writeTree(db, repository, sha(7), "1999-12-31T00:00:00Z", files, new Map());
	const observed = () =>
		rows(db, "SELECT path,state,claim_url FROM v_quests WHERE repository='org/live' ORDER BY path");
	const counts = () =>
		rows(db, "SELECT ready,claimed,blocked,scheduled FROM v_milestones WHERE repository='org/live'");
	expect(await counts()).toEqual([{ ready: 3, claimed: 0, blocked: 2, scheduled: 0 }]);
	const before = await rows(db, "SELECT * FROM v_burndown WHERE repository='org/live'");
	let lookups = 0;
	let snapshots = 0;
	const refs = refEvents(
		db,
		async () => {
			lookups++;
			return null;
		},
		async () => {
			snapshots++;
		},
	);
	const payload = {
		repository: { full_name: repository, default_branch: "main", pushed_at: 1234567890 },
		installation: { id: 1 },
		before: sha(0),
		after: sha(1),
	};
	for (const name of ["a", "b"])
		await refs("push", { ...payload, ref: "refs/heads/quest/m0/" + name }, "create" + name);
	const pr = { ...fix, head: { ...fix.head, repo: { full_name: repository } } };
	const post = (p: object, action: string) =>
		deliver(
			"pull_request",
			Buffer.from(
				JSON.stringify({
					action,
					pull_request: p,
					repository: { full_name: repository },
					sender: { login: "actor" },
				}),
			),
			action,
		);
	await post(pr, "opened");
	expect((await observed())[0]?.claim_url).toBe("https://github.com/org/live/pull/9");
	const closed = { ...pr, state: "closed", closed_at: newer, updated_at: newer };
	await post(closed, "closed");
	expect((await observed())[0]?.claim_url).toBe("quest/m0/a");
	const land = (host: string) =>
		fetch(new URL("/ingest/queue", api.url), {
			method: "POST",
			headers: { Authorization: "Bearer " + host },
			body: JSON.stringify({
				events: [
					{
						repository,
						base: "main",
						number: 9,
						candidate: sha(1),
						state: "landed",
						at: newer,
						reason: null,
						durationMs: null,
					},
				],
			}),
		});
	expect((await land("worker")).status).toBe(200);
	expect((await observed())[0]?.claim_url).toBe("quest/m0/a");
	expect((await land("queue")).status).toBe(200);
	expect((await observed()).slice(0, 2).map((r) => r.state)).toEqual(["ready", "claimed"]);
	await refs("delete", { ...payload, ref_type: "branch", ref: "quest/m0/b" }, "delete");
	await refs("push", { ...payload, ref: "refs/heads/quest/m0/b" }, "delayed");
	expect(lookups).toBe(2);
	expect(await counts()).toEqual([{ ready: 3, claimed: 0, blocked: 2, scheduled: 0 }]);
	expect(await rows(db, "SELECT * FROM v_burndown WHERE repository='org/live'")).toEqual(before);
	const main = { ...payload, ref: "refs/heads/main" };
	await refs("push", { ...main, commits: [{ modified: ["README.md"] }] }, "other");
	await refs("push", { ...main, commits: [{ removed: ["quest/m0/a.md"] }] }, "touch");
	await refs("push", { ...main, commits: Array(20).fill({ modified: [] }) }, "truncated");
	expect(snapshots).toBe(2);
});

test("merged and queue-landed PRs stay terminal against same-second open snapshots in either order, after compaction", async () => {
	const repository = "org/order";
	const opened = "2026-01-01T00:00:00Z";
	const at = "2026-01-02T00:00:00Z";
	const later = "2026-01-03T00:00:00Z";
	const pr = (number: number, head = sha(number)) => ({
		...fix,
		number,
		draft: false,
		body: "",
		head: { ref: `quest/m0/q${number}`, sha: head, repo: { full_name: repository } },
		updated_at: opened,
	});
	const open = (number: number, updated_at = at) => ({ ...pr(number), updated_at });
	const closed = (number: number) => ({ ...pr(number), state: "closed", closed_at: at, updated_at: at });
	const merged = (number: number) => ({ ...closed(number), merged_at: at });
	let deliveries = 0;
	const post = (p: object, action: string, id = `order-${++deliveries}`) =>
		deliver(
			"pull_request",
			Buffer.from(
				JSON.stringify({
					action,
					pull_request: p,
					repository: { full_name: repository },
					sender: { login: "actor" },
				}),
			),
			id,
		);
	await insert(db, "queue_landings", [{ repository, base: "main", number: 4, candidate: sha(4), at }]);
	// The landed head's branch still exists upstream, so only the landing evidence keeps it from claiming the quest.
	await insert(db, "claim_branches", [
		{ repository, head_ref: "quest/m0/q4", head_sha: sha(4), deleted: false, version: 1, delivery: "push" },
	]);
	for (const number of [1, 2, 3, 4]) await post(pr(number), "opened");
	// 1: the merge arrives before a delayed same-second open snapshot; 2: after it, and both are redelivered.
	await post(merged(1), "closed");
	await post(open(1), "synchronize", "stale-1");
	await post(open(2), "synchronize", "stale-2");
	await post(merged(2), "closed", "merge-2");
	await post(merged(2), "closed", "merge-2");
	await post(open(2), "synchronize", "stale-2");
	// 3: closed unmerged, then genuinely reopened.
	await post(closed(3), "closed");
	await post(open(3, later), "reopened");
	// 4: the queue landed its tested head and GitHub closed it unmerged; a same-second open snapshot arrives last.
	await post(closed(4), "closed");
	await post(open(4), "synchronize");
	const observe = async () => ({
		pulls: await rows(
			db,
			`SELECT number, state FROM pulls FINAL WHERE repository = '${repository}' ORDER BY number`,
		),
		open: await rows(db, `SELECT number FROM v_open_prs WHERE repository = '${repository}' ORDER BY number`),
		claims: await rows(
			db,
			`SELECT quest, claim_url FROM v_claims WHERE repository = '${repository}' ORDER BY quest`,
		),
	});
	const url = (n: number) => `https://github.com/${repository}/pull/${n}`;
	const expected = {
		pulls: [
			{ number: 1, state: "merged" },
			{ number: 2, state: "merged" },
			{ number: 3, state: "open" },
			{ number: 4, state: "open" },
		],
		open: [{ number: 3 }],
		claims: [{ quest: "quest/m0/q3.md", claim_url: url(3) }],
	};
	expect(await observe()).toEqual(expected);
	await exec(db, "OPTIMIZE TABLE pulls FINAL");
	expect(await observe()).toEqual(expected);
	// A genuine reopen of 4 on a new head claims again.
	await post({ ...pr(4, sha(14)), updated_at: later }, "reopened");
	expect((await observe()).claims).toEqual([
		{ quest: "quest/m0/q3.md", claim_url: url(3) },
		{ quest: "quest/m0/q4.md", claim_url: url(4) },
	]);
});

test("recovery groups all pages by GUID and retries only outstanding failures", async () => {
	const calls: string[] = [];
	const attempt = (guid: string, id: number, status: string) => ({ guid, id, status, delivered_at: old });
	await redeliver(async (path, method) => {
		calls.push(method + " " + path);
		if (method === "POST") return new Response(null, { status: 202 });
		if (path === "page2") return Response.json([attempt("recovered", 2, "Failed"), attempt("broken", 1, "Failed")]);
		return Response.json([attempt("recovered", 5, "OK"), attempt("broken", 4, "Failed")], {
			headers: { Link: '<page2>; rel="next"' },
		});
	}, 0);
	expect(calls).toEqual([
		"GET /app/hook/deliveries?per_page=100",
		"GET page2",
		"POST /app/hook/deliveries/4/attempts",
	]);
});

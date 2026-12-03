import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { type Connection, exec, insert, rows } from "../src/clickhouse";
import { DATABASE, migrate, migrations, statements } from "../src/migrate";
import { type Entry, type Source, backfill, clickhouseSink } from "../src/backfill";
import { redeliver } from "../src/redelivery";
import { refEvents } from "../src/refs";
import { writeTree } from "../src/tree";
import { routes } from "../src/main";
import { ingestTokens } from "../src/auth";
import { override } from "../src/breakage-override";
import { startClickHouse, type TestServer } from "./clickhouse";
import { pull, session, sha } from "./seed";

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
	// A host's earlier report of the same breakage, whose culprit record the fix's own line lacks, and a culprit PR
	// known only from its webhook.
	await insert(db, "breakage_reports", [
		{
			repository: "other/project",
			sender: 2,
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
				fix_repository,fix,severity,replaces_repository,replaces FROM v_breakages ORDER BY repository`,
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

test("a named incident keeps only its latest-merged fix's replacement, in either delivery order", async () => {
	const merge = (repository: string, opened: string, merged: string, line: string) =>
		Buffer.from(
			JSON.stringify({
				action: "closed",
				pull_request: {
					...fix,
					number: 7,
					head: { ref: "fix", sha: sha(7), repo: { full_name: repository } },
					body: `## Caused by\n- other/lib#3 - wrong (${line})`,
					state: "closed",
					created_at: opened,
					updated_at: merged,
					merged_at: merged,
					closed_at: merged,
				},
				repository: { full_name: repository },
				sender: { login: "actor" },
			}),
		);
	// Two fixes numbered 7 in different repositories; the first redoes a fix in a third.
	const first = (incident: string) =>
		merge(
			"org/a",
			"2026-02-01T00:00:00Z",
			"2026-02-02T00:00:00Z",
			`found by check; incident ${incident}; replaces https://github.com/third/c/pull/2`,
		);
	const second = (incident: string, line: string) =>
		merge("org/b", "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", `incident ${incident}${line}`);
	const row = (incident: string) =>
		rows(
			db,
			`SELECT fix_repository, fix, found, replaces_repository, replaces, toString(found_at) AS at FROM v_escaped_bugs
			WHERE culprit_repository = 'other/lib' AND incident = {incident:String}`,
			{ param_incident: incident },
		);
	const expected = ([replaces_repository, replaces]: readonly [string | null, number | null]) => [
		{
			fix_repository: "org/b",
			fix: 7,
			found: "check",
			replaces_repository,
			replaces,
			at: "2026-02-01 00:00:00.000",
		},
	];
	let id = 0;
	const send = async (bytes: Buffer) =>
		expect((await deliver("pull_request", bytes, `replaced-${++id}`)).status).toBe(204);
	for (const [suffix, line, replaced] of [
		["cleared", "", [null, null]],
		["explicit", "; replaces https://github.com/third/c/pull/5", ["third/c", 5]],
	] as const) {
		await send(first(`in-order-${suffix}`));
		expect(await row(`in-order-${suffix}`)).toEqual([
			{
				fix_repository: "org/a",
				fix: 7,
				found: "check",
				replaces_repository: "third/c",
				replaces: 2,
				at: "2026-02-01 00:00:00.000",
			},
		]);
		await send(second(`in-order-${suffix}`, line));
		expect(await row(`in-order-${suffix}`)).toEqual(expected(replaced));
		// A redelivered older fix cannot restore its replacement.
		await send(first(`in-order-${suffix}`));
		expect(await row(`in-order-${suffix}`)).toEqual(expected(replaced));
		await send(second(`reversed-${suffix}`, line));
		await send(first(`reversed-${suffix}`));
		expect(await row(`reversed-${suffix}`)).toEqual(expected(replaced));
	}
});

test("a named incident's finder and severity follow merge order in every delivery order", async () => {
	// Three fixes of one incident, merged a, b, c: a and b name a finder and severity, c names neither.
	const fixes = [
		["org/a", "2026-04-01T00:00:00Z", "found by check; severity low"],
		["org/b", "2026-04-02T00:00:00Z", "found by reviewer Pullfrog; severity high"],
		["org/c", "2026-04-03T00:00:00Z", ""],
	] as const;
	const orders = [
		[0, 1, 2],
		[0, 2, 1],
		[1, 0, 2],
		[1, 2, 0],
		[2, 0, 1],
		[2, 1, 0],
	];
	let id = 0;
	for (const [n, order] of orders.entries()) {
		const incident = `merge-order-${order.join("")}`;
		// Each order's fixes get their own numbers, since a payload no newer than the stored one is ignored.
		const number = 10 + n;
		for (const index of order) {
			const [repository, merged, said] = fixes[index]!;
			const bytes = Buffer.from(
				JSON.stringify({
					action: "closed",
					pull_request: {
						...fix,
						number,
						head: { ref: "fix", sha: sha(number), repo: { full_name: repository } },
						body: `## Caused by\n- other/lib#3 - wrong (${said === "" ? "" : `${said}; `}incident ${incident})`,
						state: "closed",
						created_at: merged,
						updated_at: merged,
						merged_at: merged,
						closed_at: merged,
					},
					repository: { full_name: repository },
					sender: { login: "actor" },
				}),
			);
			expect((await deliver("pull_request", bytes, `merge-order-${++id}`)).status).toBe(204);
		}
		expect(
			await rows(
				db,
				`SELECT fix_repository, found, finder_reviewer, severity, toString(found_at) AS at FROM v_escaped_bugs
				WHERE culprit_repository = 'other/lib' AND incident = {incident:String}`,
				{ param_incident: incident },
			),
		).toEqual([
			{
				fix_repository: "org/c",
				found: "reviewer",
				finder_reviewer: "Pullfrog",
				severity: "high",
				at: "2026-04-01 00:00:00.000",
			},
		]);
	}
});

test("an incident reads the same whether its fixes arrive by webhook or import, in any order, before or after it", async () => {
	const T = Date.parse("2026-06-01T00:00:00Z");
	const at = (ms: number) => new Date(ms).toISOString();
	const QUEST = 1377544394;
	// Three fixes of one incident, opened in reverse and landing in this order: the first names a finder and severity,
	// the second newer ones, and the third neither. The import knows the third only as a PR the merge queue closed. A
	// host reported the incident first, with a finder and severity of its own that only fill in what no fix names.
	const said = [
		{ line: "found by check; severity low", found: "check", reviewer: null, severity: "low" },
		{
			line: "found by reviewer Pullfrog; severity high",
			found: "reviewer",
			reviewer: "Pullfrog",
			severity: "high",
		},
		{ line: "", found: null, reviewer: null, severity: null },
	] as const;
	const opened = (k: number) => at(T + 100 * (3 - k));
	const merged = (k: number) => at(T + 1000 * (k + 1));
	const github = (number: number, k: number, incident: string) => ({
		...fix,
		number,
		head: { ref: "fix", sha: sha(number), repo: { full_name: "kixel-ai/quest" } },
		draft: false,
		body: `## Caused by\n- kixel-ai/quest#3 - wrong (${said[k]!.line === "" ? "" : `${said[k]!.line}; `}incident ${incident})`,
		state: "closed",
		created_at: opened(k),
		updated_at: merged(k),
		merged_at: merged(k),
		closed_at: merged(k),
	});
	const objects = new Map<string, Entry>();
	let stamp = 0;
	const log = (path: string, entry: Entry) =>
		objects.set(`log/${path}/${String(1795900000000 + ++stamp).padStart(16, "0")}.json`, entry);
	const posted = (sender: number, breakage: Record<string, unknown>) =>
		log("posts", {
			kind: "records",
			at: T + stamp,
			context: { sender, repositories: { "kixel-ai/quest": QUEST } },
			body: JSON.stringify({ records: [], breakages: [breakage] }),
		});
	const cases: { incident: string; before: boolean; webhooks: [number, number][] }[] = [];
	for (let mask = 0; mask < 8; mask++)
		for (const before of [true, false]) {
			const incident = `mixed-${mask}-${before ? "before" : "after"}`;
			const base = 400 + 10 * cases.length;
			posted(1, {
				repository: "kixel-ai/quest",
				culprit: null,
				fix: null,
				incident,
				found: "canary",
				severity: "medium",
				at: at(T),
			});
			const webhooks: [number, number][] = [];
			for (let k = 2; k >= 0; k--) {
				if ((mask & (1 << k)) === 0) {
					// Delivered newest first.
					webhooks.push([base + k, k]);
					continue;
				}
				const { found, reviewer, severity } = said[k]!;
				const culprit = { number: 3, merged: null, tier: null, size: null, writers: [], reviewers: [] };
				posted(0, {
					repository: "kixel-ai/quest",
					culprit,
					fix: base + k,
					incident,
					found,
					reviewer,
					severity,
					at: opened(k),
				});
				const read = github(base + k, k, incident);
				log(`repository/${QUEST}`, {
					kind: "closed-pull",
					at: T + stamp,
					context: { repository: { owner: "kixel-ai", name: "quest" }, own: [], landed: null },
					body: { pull: k < 2 ? read : { ...read, merged_at: null }, reviews: [], events: [], files: [] },
				});
			}
			cases.push({ incident, before, webhooks });
		}
	const send = async (phase: boolean) => {
		for (const { incident, before, webhooks } of cases)
			if (before === phase)
				for (const [number, k] of webhooks) {
					const bytes = Buffer.from(
						JSON.stringify({
							action: "closed",
							pull_request: github(number, k, incident),
							repository: { full_name: "kixel-ai/quest" },
							sender: { login: "actor" },
						}),
					);
					expect((await deliver("pull_request", bytes, `${incident}-${number}`)).status).toBe(204);
				}
	};
	await send(true);
	const source: Source = {
		async *keys(prefix) {
			yield* [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
		},
		read: async (key) => JSON.stringify(objects.get(key)),
	};
	const sink = clickhouseSink(db);
	await backfill(source, sink);
	await sink.flush();
	await send(false);
	const found = await rows<{ incident: string }>(
		db,
		`SELECT incident, fix, found, finder_reviewer, severity, toString(found_at) AS at FROM v_escaped_bugs
			WHERE incident LIKE 'mixed-%' ORDER BY incident`,
	);
	expect(found).toEqual(
		cases
			.map(({ incident }, i) => ({
				incident,
				fix: 400 + 10 * i + 2,
				found: "reviewer",
				finder_reviewer: "Pullfrog",
				severity: "high",
				at: "2026-06-01 00:00:00.000",
			}))
			.sort((a, b) => (a.incident < b.incident ? -1 : 1)),
	);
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

test("an alert before the first repository identity folds into its signed fix", async () => {
	const repository = "early/alert";
	const alert = {
		repository,
		culprit: null,
		fix: null,
		incident: "deploy-42",
		found: "canary",
		at: old,
	};
	const upload = await fetch(new URL("/ingest/records", api.url), {
		method: "POST",
		headers: { authorization: "Bearer worker", "content-type": "application/json" },
		body: JSON.stringify({ records: [], breakages: [alert] }),
	});
	expect(upload.status).toBe(200);
	const merged = Buffer.from(
		JSON.stringify({
			action: "closed",
			pull_request: {
				...fix,
				state: "closed",
				body: `## Caused by\n- ${repository}#1 - broke deployment (incident deploy-42)`,
				created_at: newer,
				updated_at: newer,
				merged_at: newer,
				closed_at: newer,
			},
			repository: { id: 1699, full_name: repository },
			sender: { login: "actor" },
		}),
	);
	expect((await deliver("pull_request", merged, "early-alert-fix")).status).toBe(204);
	expect(
		await rows(
			db,
			"SELECT incident, culprit, fix, found, toString(at) AS at FROM v_breakages WHERE repository = 'early/alert'",
		),
	).toEqual([{ incident: "deploy-42", culprit: 1, fix: 9, found: "canary", at: "2026-01-01 00:00:00.000" }]);
});

test("an unresolved attribution is editable by its signed fix and original line", async () => {
	const repository = "signed/fix";
	const unknown = "unresolved/typo";
	const merged = Buffer.from(
		JSON.stringify({
			action: "closed",
			pull_request: {
				...fix,
				state: "closed",
				body: `## Caused by\n- ${unknown}#6 - incorrect attribution (found by check; incident deploy-42)`,
				updated_at: newer,
				merged_at: newer,
				closed_at: newer,
			},
			repository: { id: 1700, full_name: repository },
			sender: { login: "actor" },
		}),
	);
	const target = {
		fix: { repository: 1700, number: 9 },
		line: { repository: unknown, culprit: 6, incident: "deploy-42" },
	};
	const send = async (delivery: string) => expect((await deliver("pull_request", merged, delivery)).status).toBe(204);
	const attribution = () =>
		rows(db, "SELECT repository, culprit, incident, severity FROM v_breakages WHERE fix_repository = 'signed/fix'");
	// This merged line was already indexed before the server stored signed repository IDs.
	await insert(db, "breakage_reports", [
		{
			repository: unknown,
			sender: 0,
			incident: "deploy-42",
			culprit: 6,
			fix_repository: repository,
			fix: 9,
			at: old,
		},
	]);
	await send("unresolved-first");
	expect(await attribution()).toEqual([{ repository: unknown, culprit: 6, incident: "deploy-42", severity: null }]);
	await override(db, JSON.stringify({ target, replacement: { repository: 1700, culprit: null, severity: "high" } }));
	expect(await attribution()).toEqual([{ repository, culprit: 0, incident: "deploy-42", severity: "high" }]);
	await override(db, JSON.stringify({ target, replacement: { severity: "low" } }));
	await send("unresolved-corrected");
	expect(await attribution()).toEqual([{ repository, culprit: 0, incident: "deploy-42", severity: "low" }]);
	await override(db, JSON.stringify({ target, replacement: null }));
	await send("unresolved-removed");
	expect(await attribution()).toEqual([]);
});

test("a reused name keeps separate incidents and a correction uses the replacement PR's recorded name", async () => {
	const first = "reuse/first";
	const moved = "reuse/moved";
	const earliest = "2026-01-01T00:00:00Z";
	const during = "2026-02-01T00:00:00Z";
	const returned = "2026-03-01T00:00:00Z";
	const reused = "2026-04-01T00:00:00Z";
	const initial = 1801;
	const next = 1802;
	await insert(db, "breakage_repository_names", [
		{ repository: first, repository_id: initial, at: earliest, last_at: returned },
		{ repository: moved, repository_id: initial, at: during, last_at: during },
		{ repository: moved, repository_id: next, at: reused, last_at: reused },
	]);
	const incident = "reuse-deploy";
	await insert(db, "breakage_reports", [
		{
			repository: moved,
			repository_id: initial,
			incident,
			culprit: 1,
			fix_repository: first,
			fix_repository_id: initial,
			fix: 11,
			at: during,
		},
		{
			repository: moved,
			repository_id: next,
			incident,
			culprit: 1,
			fix_repository: moved,
			fix_repository_id: next,
			fix: 11,
			at: reused,
		},
		{ repository: moved, sender: 2, incident: "after-return", found: "canary", at: returned },
	]);
	await insert(db, "pulls", [pull({ repository: moved, number: 12, updated_at: during })]);
	const incidents = () =>
		rows(
			db,
			"SELECT repository_id, fix_repository, fix FROM v_reported_breakages WHERE incident = 'reuse-deploy' ORDER BY repository_id",
		);
	expect(await incidents()).toEqual([
		{ repository_id: initial, fix_repository: first, fix: 11 },
		{ repository_id: next, fix_repository: moved, fix: 11 },
	]);
	expect(await rows(db, "SELECT repository_id FROM v_reported_breakages WHERE incident = 'after-return'")).toEqual([
		{ repository_id: 0 },
	]);
	await override(
		db,
		JSON.stringify({
			target: { repository: initial, incident },
			replacement: { fix: { repository: initial, number: 12 } },
		}),
	);
	expect(
		await rows(db, "SELECT fix_repository, fix FROM v_breakages WHERE incident = 'reuse-deploy' ORDER BY fix"),
	).toEqual([
		{ fix_repository: moved, fix: 11 },
		{ fix_repository: moved, fix: 12 },
	]);
});

test("breakage decisions survive replay and name reuse and feed the escape and cost views", async () => {
	await exec(db, "TRUNCATE ALL TABLES FROM quest");
	const reader = { ...db, user: "quest_ro", password: "reader" };
	const removed = "edits/remove";
	const renamed = "edits/renamed";
	const bad = "edits/wrong";
	const good = "edits/right";
	const keeper = "edits/keep";
	const fixes = "edits/fixes";
	const ids = { removed: 1701, reused: 1702, bad: 1703, good: 1704, keeper: 1705, fixes: 1706 };
	const at = "2026-01-04T00:00:00.000Z";
	const landed = "2026-01-05T00:00:00.000Z";
	const evidence = Date.parse("2026-01-02T00:00:00Z");
	const culprit = (number: number) => ({ number, merged: null, tier: null, size: null, writers: [], reviewers: [] });
	const report = (repository: string) => ({
		repository,
		culprit: culprit(1),
		fix: 9,
		incident: null,
		found: "check",
		at,
	});
	const archive = new Map<string, Entry>();
	const posted = (repositories: Record<string, number>, time: number, breakages: object[] = []) =>
		archive.set(`log/posts/${time}.json`, {
			kind: "records",
			at: time,
			context: { sender: 0, repositories },
			body: JSON.stringify({ records: [], breakages }),
		});
	const source: Source = {
		async *keys(prefix) {
			yield* [...archive.keys()].filter((key) => key.startsWith(prefix)).sort();
		},
		read: async (key) => JSON.stringify(archive.get(key)),
	};
	const replay = async () => {
		const sink = clickhouseSink(db);
		await backfill(source, sink);
		await sink.flush();
	};
	posted(
		{ [removed]: ids.removed, [bad]: ids.bad, [good]: ids.good, [keeper]: ids.keeper, [fixes]: ids.fixes },
		evidence,
	);
	posted({ [removed]: ids.removed }, Date.parse(landed), [report(removed)]);
	await replay();
	const merged = (repository: string, id: number, lines: string) =>
		Buffer.from(
			JSON.stringify({
				action: "closed",
				pull_request: {
					...fix,
					state: "closed",
					body: `## Caused by\n${lines}`,
					created_at: at,
					updated_at: landed,
					merged_at: landed,
					closed_at: landed,
				},
				repository: { id, full_name: repository },
				sender: { login: "actor" },
			}),
		);
	const sameRepo = merged(removed, ids.removed, `- ${removed}#1 - misattributed (found by check)`);
	const crossRepo = merged(
		fixes,
		ids.fixes,
		`- ${bad}#2 - wrong (found by check; incident first)\n- ${good}#3 - keep (found by check; incident corrected)\n- ${keeper}#4 - keep (found by check)`,
	);
	const sendFixes = async (delivery: string) => {
		expect((await deliver("pull_request", sameRepo, `same-${delivery}`)).status).toBe(204);
		expect((await deliver("pull_request", crossRepo, `cross-${delivery}`)).status).toBe(204);
	};
	await sendFixes("first");
	await insert(
		db,
		"pulls",
		[
			[removed, 1],
			[bad, 2],
			[good, 3],
			[keeper, 4],
		].map(([repository, number]) => pull({ repository, number, state: "merged", merged_at: old, updated_at: old })),
	);
	await insert(db, "sessions", [
		session({ repository: fixes, session: "edits-fix", pulls: [9], cost: 12 }),
		...[removed, bad, good, keeper].map((repository, i) =>
			session({ repository, session: `edits-${i}`, pulls: [i + 1], model: `override-${i}` }),
		),
	]);
	const effective = () =>
		rows(
			reader,
			`SELECT culprit_repository, culprit, incident, fix_repository FROM v_escaped_bugs
		WHERE startsWith(culprit_repository, 'edits/') ORDER BY culprit_repository`,
		);
	const costs = () =>
		rows(
			reader,
			`SELECT repository, number, fix_cost FROM v_pr_cost
		WHERE startsWith(repository, 'edits/') AND fix_cost > 0 ORDER BY repository`,
		);
	const escapes = async () =>
		(
			await rows<{ model: string; escaped_7d: string }>(
				reader,
				`SELECT model, escaped_7d FROM v_model_cells
		WHERE startsWith(model, 'override-') ORDER BY model`,
			)
		).map((row) => Number(row.escaped_7d));
	expect(await effective()).toHaveLength(4);
	expect(await costs()).toEqual([
		{ repository: keeper, number: 4, fix_cost: 4 },
		{ repository: good, number: 3, fix_cost: 4 },
		{ repository: bad, number: 2, fix_cost: 4 },
	]);
	expect(await escapes()).toEqual([1, 1, 1, 1]);

	mkdirSync(".tmp", { recursive: true });
	const scratch = mkdtempSync(join(process.cwd(), ".tmp", "overrides-"));
	try {
		const run = async (name: string, decision: object) => {
			const file = join(scratch, `${name}.json`);
			writeFileSync(file, JSON.stringify(decision));
			const child = Bun.spawn([process.execPath, "run", "breakage-override", file], {
				cwd: join(import.meta.dir, ".."),
				env: {
					...process.env,
					CLICKHOUSE_URL: db.url,
					CLICKHOUSE_USER: db.user,
					CLICKHOUSE_PASSWORD: db.password,
				},
				stdout: "ignore",
				stderr: "pipe",
			});
			const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			expect(code, stderr).toBe(0);
		};
		const removal = {
			target: { repository: ids.removed, culprit: 1, fix: { repository: ids.removed, number: 9 } },
			replacement: null,
		};
		const correction = {
			target: { repository: ids.bad, incident: "first" },
			replacement: {
				repository: ids.good,
				culprit: 3,
				incident: "corrected",
				fix: { repository: ids.fixes, number: 9 },
			},
		};
		await run("remove", removal);
		const initial = {
			...correction,
			replacement: {
				...correction.replacement,
				incident: "intermediate",
				fix: { repository: ids.keeper, number: 88 },
			},
		};
		await run("initial-correction", initial);
		expect(await effective()).toContainEqual({
			culprit_repository: good,
			culprit: 3,
			incident: "intermediate",
			fix_repository: keeper,
		});
		await run("correct", correction);
		await run("remove", removal);
		await run("initial-correction", initial);
		await run("correct", correction);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	const expected = [
		{ culprit_repository: keeper, culprit: 4, incident: null, fix_repository: fixes },
		{ culprit_repository: good, culprit: 3, incident: "corrected", fix_repository: fixes },
	];
	expect(await effective()).toEqual(expected);
	expect(await costs()).toEqual([
		{ repository: keeper, number: 4, fix_cost: 6 },
		{ repository: good, number: 3, fix_cost: 6 },
	]);
	expect(await escapes()).toEqual([0, 0, 1, 1]);
	const upload = (breakage: object) =>
		fetch(new URL("/ingest/records", api.url), {
			method: "POST",
			headers: { authorization: "Bearer worker", "content-type": "application/json" },
			body: JSON.stringify({ records: [], breakages: [breakage] }),
		});
	expect((await upload({ ...report(removed), removed: false })).status).toBe(400);
	expect((await upload(report(removed))).status).toBe(200);
	expect(await effective()).toEqual(expected);
	expect((await upload({ ...report(removed), incident: "later-alert", at: old })).status).toBe(200);
	expect(await effective()).toEqual(expected);
	await expect(exec(reader, "INSERT INTO breakage_overrides (request, removed) VALUES ('no', true)")).rejects.toThrow(
		/READONLY|ACCESS_DENIED/,
	);

	posted({ [renamed]: ids.removed }, evidence + 10 * 86400000);
	posted({ [removed]: ids.reused }, evidence + 11 * 86400000, [report(removed)]);
	await replay();
	await sendFixes("redelivery");
	await replay();
	const migration = migrations().find(({ name }) => name === "breakage_overrides")!;
	for (const statement of statements(migration.sql)) await exec(db, statement);
	expect(await effective()).toEqual([
		...expected.slice(0, 1),
		{ culprit_repository: removed, culprit: 1, incident: null, fix_repository: removed },
		...expected.slice(1),
	]);
	expect(
		await rows(db, "SELECT count() AS edits FROM breakage_overrides WHERE source.1 BETWEEN 1701 AND 1706"),
	).toEqual([{ edits: 3 }]);
	expect(
		await rows(
			db,
			"SELECT repository, culprit, fix_repository FROM breakage_reports FINAL WHERE repository = 'edits/wrong'",
		),
	).toEqual([{ repository: bad, culprit: 2, fix_repository: fixes }]);
});

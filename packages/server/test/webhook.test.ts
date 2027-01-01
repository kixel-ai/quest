import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { parse } from "@kixel-ai/quest-core/doc";
import { afkUnsure, handBackWaits } from "@kixel-ai/quest-core/pr-body";
import { onMaintainer, waits } from "@kixel-ai/quest-core/waiting";
import { ingestTokens } from "../src/auth";
import { type Breakages, breakageSync } from "../src/breakages";
import { type Lookups, lookups } from "../src/culprits";
import { routes } from "../src/main";
import { redeliver } from "../src/redelivery";
import { refEvents } from "../src/refs";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { seedIssues } from "../src/shared/issues";
import { pins } from "../src/shared/releases";
import { identity, observation } from "../src/shared/repositories";
import { snapshot as syncSnapshot } from "../src/shared/sync-tree";
import { writeTree } from "../src/shared/tree";
import { handleWebhook, pullRow } from "../src/shared/webhook";
import { refreshViews, sharedClickHouse } from "./clickhouse";
import {
	admit,
	DAY,
	iso,
	repositoryId,
	pull as seedPull,
	snapshot as seedSnapshot,
	session,
	sha,
	stored,
	storeSnapshots,
} from "./seed";

let db: Connection;
let reader: Connection;
let api: ReturnType<typeof Bun.serve>;
/** An admitted repository, which no internal owner holds any longer. */
const LEFT = 8001;
const MEMBERSHIP = Buffer.from(JSON.stringify({ installation: { id: 1, account: { login: "Org" } } }));
let refWrite: Promise<void> | undefined;
let tagReads = 0;
let seeds = 0;
let seedFailure: Error | undefined;
/** The culprit PRs the server read from "GitHub", as `repositoryId#number`. */
const culpritReads: string[] = [];
/** What "GitHub" answers for a culprit; any other reads as a PR closed unmerged with an empty body. */
const culpritPulls = new Map<string, Record<string, unknown> | null>();
let culprits: Lookups;
let breakages: Breakages;
beforeAll(async () => {
	({ db, reader } = await sharedClickHouse());
	await admit(db, "org/base", "other/project", "other/lib", "org/a", "org/b", "org/c", "third/c");
	culprits = lookups(db, async (repository, number) => {
		const key = `${repository}#${number}`;
		culpritReads.push(key);
		return culpritPulls.has(key) ? culpritPulls.get(key)! : { number, merged_at: null, body: "" };
	});
	breakages = breakageSync(db, () => void culprits.schedule());
	const tokens = ingestTokens(
		["worker", "queue"].map((host) => `owner:1@${host}=${createHash("sha256").update(host).digest("hex")}`).join(","),
	);
	api = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		...routes({
			query: { readonly: db, tokens: [] },
			ingest: {
				db,
				tokens,
				canPush: async () => true,
				oidc: null,
				now: Date.now,
				queueSenders: new Set(["owner@queue"]),
			},
			webhook: {
				db,
				secret: "secret",
				owners: ["org", "other", "third"],
				admitted: (id) => id === LEFT,
				seed: async () => {
					seeds++;
					if (seedFailure) throw seedFailure;
				},
				resolve: async () => null,
				culprits: () => void culprits.schedule(),
				breakages: () => void breakages.schedule(),
				tagCommit: async (id, tag, installation) => {
					expect([id, tag, installation]).toEqual([repositoryId("other/lib"), "v2", 3]);
					tagReads++;
					return sha(2);
				},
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
});

/** End the breakage sync a delivery scheduled, then the culprit lookup it did. */
async function synced() {
	await breakages.schedule();
	await culprits.schedule();
}

/** The test's own client, kept apart from the global `fetch` that a test spies on to catch the server's outbound requests. */
const send = fetch;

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
	return send(new URL("/webhooks/github", api.url), {
		method: "POST",
		body: new Uint8Array(bytes),
		signal,
		headers: {
			"x-github-delivery": id,
			"x-github-event": event,
			...(signature !== null && { "x-hub-signature-256": `sha256=${signature}` }),
		},
	});
}

test("an authenticated delivery of an ignored event type answers 204 with no outbound request", async () => {
	const bytes = Buffer.from([255, 0, 65]);
	const outbound = spyOn(globalThis, "fetch");
	try {
		for (const invalid of [null, "0".repeat(64)])
			expect((await deliver("installation", bytes, "i", { signature: invalid })).status).toBe(401);
		expect((await deliver("check_run", bytes, "i")).status).toBe(204);
		expect(outbound).not.toHaveBeenCalled();
	} finally {
		outbound.mockRestore();
	}
});

test("a repository created, transferred, deleted, archived or unarchived reseeds, since an all-repositories installation hears of it no other way", async () => {
	const before = seeds;
	for (const action of ["created", "edited", "transferred", "renamed", "deleted", "archived", "unarchived"]) {
		const changes =
			action === "renamed"
				? { repository: { name: { from: "old" } } }
				: action === "transferred"
					? { owner: { from: { organization: { login: "other" } } } }
					: undefined;
		const payload = {
			action,
			repository: { id: 9001, full_name: "org/moved", updated_at: "2026-12-01T00:00:00Z" },
			installation: { id: 1 },
			...(changes && { changes }),
		};
		expect((await deliver("repository", Buffer.from(JSON.stringify(payload)), `repo-${action}`)).status).toBe(204);
	}
	expect(seeds - before).toBe(5);
});

test.each(["installation", "installation_repositories"])(
	"%s seeds the App's repositories, failing the delivery when the refresh fails",
	async (event) => {
		const before = seeds;
		expect((await deliver(event, MEMBERSHIP, `seed-${event}`)).status).toBe(204);
		expect(seeds - before).toBe(1);
		seedFailure = new Error("GitHub GET /installation/repositories: HTTP 503");
		try {
			expect((await deliver(event, MEMBERSHIP, `seed-fail-${event}`)).status).toBe(502);
		} finally {
			seedFailure = undefined;
		}
	},
);

test("a delivery about no internal owner's repository or installation answers 204 without a write, read, or seed", async () => {
	const before = seeds;
	const body = (payload: object) => Buffer.from(JSON.stringify(payload));
	const about = (id: number, name: string, fields: object = {}) =>
		body({
			repository: { id, full_name: name, updated_at: "2026-12-01T00:00:00Z" },
			installation: { id: 7 },
			...fields,
		});
	const refused = async (event: string, bytes: Buffer) =>
		expect((await deliver(event, bytes, `outside-${event}`)).status).toBe(204);
	// Payloads the handlers would fail on, and an onRef that throws, so a 204 means neither ran.
	for (const event of ["pull_request", "pull_request_review", "push", "delete", "release", "issues"])
		await refused(event, about(8002, "stranger/repo"));
	for (const event of ["workflow_job", "workflow_run"]) await refused(event, about(8002, "org-evil/repo"));
	for (let i = 0; i < 20; i++) {
		await refused("installation", body({ installation: { id: 7, account: { login: "stranger" } } }));
		await refused("installation_repositories", body({ installation: { id: 7, account: { login: "stranger" } } }));
		await refused("repository", about(8002, "stranger/repo", { action: "created" }));
	}
	const transferred = (from: string) => ({
		action: "transferred",
		changes: { owner: { from: { user: { login: from } } } },
	});
	await refused("repository", about(8002, "stranger/repo", transferred("another")));
	expect(seeds).toBe(before);
	expect(await rows(db, "SELECT name FROM repository_names WHERE repository_id = 8002")).toEqual([]);

	// A repository that left an internal owner is still cleaned up, by its former owner or its admission.
	await refused("repository", about(8003, "stranger/left", transferred("Org")));
	await refused("repository", about(LEFT, "stranger/also-left", { action: "deleted" }));
	expect(seeds).toBe(before + 2);
	expect(await rows(db, `SELECT name FROM repository_names WHERE repository_id = ${LEFT}`)).toEqual([
		{ name: "stranger/also-left" },
	]);
});

test("a wedged ClickHouse write answers 502 within the statement budget", async () => {
	const wedged = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
	const unexpected = () => {
		throw new Error("unexpected call");
	};
	const bytes = Buffer.from(
		JSON.stringify({
			action: "edited",
			repository: { id: 9002, full_name: "org/wedged", updated_at: "2026-12-01T00:00:00Z" },
		}),
	);
	try {
		const response = await handleWebhook(
			new Request("http://quest/webhooks/github", {
				method: "POST",
				body: new Uint8Array(bytes),
				headers: {
					"x-github-delivery": "wedged",
					"x-github-event": "repository",
					"x-hub-signature-256": `sha256=${createHmac("sha256", "secret").update(bytes).digest("hex")}`,
				},
			}),
			{
				secret: "secret",
				owners: ["org"],
				admitted: () => false,
				db: { url: wedged.url.href, user: "default", password: "", timeout: 50 },
				seed: unexpected,
				resolve: unexpected,
				tagCommit: unexpected,
				onRef: unexpected,
				culprits: unexpected,
				breakages: unexpected,
			},
		);
		expect(response.status).toBe(502);
	} finally {
		await wedged.stop(true);
	}
});

test("a failed local write fails the delivery so GitHub redelivers it", async () => {
	refWrite = Promise.reject(new Error("local ref write failed"));
	refWrite.catch(() => {});
	const push = Buffer.from(JSON.stringify({ repository: { id: repositoryId("org/a"), full_name: "org/a" } }));
	try {
		expect((await deliver("push", push, "failed-ref")).status).toBe(502);
	} finally {
		refWrite = undefined;
	}
});

test("workflow deliveries fold sparse states across merges and join only the exact run attempt", async () => {
	const repository = { id: repositoryId("org/actions"), full_name: "org/actions" };
	await admit(db, repository.full_name);
	const created_at = "2020-01-01T00:00:00Z";
	const started_at = "2020-01-01T00:01:00Z";
	const completed_at = "2020-01-01T00:02:00Z";
	const job = {
		id: 11,
		run_id: 42,
		run_attempt: 1,
		name: "build",
		workflow_name: null,
		head_branch: null,
		created_at,
		started_at: null,
		completed_at: null,
		runner_name: null,
		runner_group_name: null,
		labels: ["self-hosted"],
		html_url: "https://github.com/org/actions/actions/runs/42/job/11",
	};
	const post = async (event: string, action: string, data: object, guid: string, repo = repository) => {
		const bytes = Buffer.from(JSON.stringify({ action, repository: repo, ...data }));
		expect((await deliver(event, bytes, guid)).status).toBe(204);
	};
	const sendJob = (status: string, fields: object, guid = status, repo = repository) =>
		post("workflow_job", status, { workflow_job: { ...job, status, ...fields } }, guid, repo);
	await sendJob("completed", { completed_at, conclusion: "success" });
	// Redelivery uses the original GUID and bytes.
	await sendJob("completed", { completed_at, conclusion: "success" });
	await sendJob("in_progress", { started_at, runner_name: "worker" });
	await sendJob("in_progress", { runner_group_name: "deploy" }, "group");
	await sendJob("queued", {});
	await sendJob("waiting", {});
	await sendJob(
		"completed",
		{ id: 12, run_attempt: 2, conclusion: "cancelled", runner_name: "", runner_group_name: "", completed_at },
		"rerun",
	);
	await insert(db, "repository_names", [
		{ repository_id: 999999, name: "outside/repo", at: created_at, source: "seed" },
	]);
	await sendJob("queued", {}, "outside", { id: 999999, full_name: "outside/repo" });
	await exec(db, "OPTIMIZE TABLE workflow_jobs FINAL");
	const run = {
		id: 42,
		run_attempt: 2,
		event: "merge_group",
		status: "completed",
		conclusion: "failure",
		name: "Deploy",
		html_url: "https://github.com/org/actions/actions/runs/42",
		created_at,
		updated_at: completed_at,
	};
	await post("workflow_run", "completed", { workflow_run: run, workflow: { path: "deploy.yml" } }, "second");
	const jobs = () =>
		rows(
			reader,
			`SELECT repository, run_attempt, status, conclusion, runner_name, runner_group_name,
		dateDiff('second', created_at, started_at) AS wait, completed_at IS NOT NULL AS finished, workflow_path, event
		FROM v_workflow_jobs ORDER BY run_attempt`,
		);
	const first = {
		repository: "org/actions",
		run_attempt: 1,
		status: "completed",
		conclusion: "success",
		runner_name: "worker",
		runner_group_name: "deploy",
		wait: 60,
		finished: 1,
		workflow_path: null,
		event: null,
	};
	const second = {
		...first,
		run_attempt: 2,
		conclusion: "cancelled",
		runner_name: null,
		runner_group_name: null,
		wait: null,
		workflow_path: "deploy.yml",
		event: "merge_group",
	};
	expect(await jobs()).toEqual([first, second]);
	await post("workflow_run", "completed", { workflow_run: { ...run, run_attempt: 1, path: "first.yml" } }, "first");
	await post(
		"workflow_run",
		"requested",
		{ workflow_run: { ...run, run_attempt: 1, status: "queued", conclusion: null, updated_at: created_at } },
		"late",
	);
	const progress = { ...run, status: "in_progress", conclusion: null };
	await post("workflow_run", "in_progress", { workflow_run: { ...progress, run_attempt: 1 } }, "tie");
	// A rerun in progress is its own row, so it clears no earlier attempt's conclusion.
	await post(
		"workflow_run",
		"in_progress",
		{ workflow_run: { ...progress, run_attempt: 3, updated_at: "2020-01-01T00:03:00Z" } },
		"third",
	);
	const stored = { name: run.name, url: run.html_url };
	expect(
		await rows(db, "SELECT run_attempt, status, conclusion, name, url FROM workflow_runs FINAL ORDER BY run_attempt"),
	).toEqual([
		{ run_attempt: 1, status: "completed", conclusion: "failure", ...stored },
		{ run_attempt: 2, status: "completed", conclusion: "failure", ...stored },
		{ run_attempt: 3, status: "in_progress", conclusion: null, ...stored },
	]);
	expect(await rows(reader, "SELECT repository_id FROM repository_names WHERE source LIKE 'workflow%'")).toEqual([]);
	await insert(db, "repository_names", [
		{ repository_id: repository.id, name: "org/new", at: completed_at, source: "seed" },
	]);
	expect(await jobs()).toEqual([
		{ ...first, repository: "org/new", workflow_path: "first.yml", event: "merge_group" },
		{ ...second, repository: "org/new" },
	]);
	expect(
		await rows(
			reader,
			`SELECT repository, jobs_latest_at IS NOT NULL AS jobs, runs_latest_at IS NOT NULL AS runs
		FROM v_workflow_ingestion_coverage WHERE repository IN ('org/new', 'org/base', 'outside/repo') ORDER BY repository`,
		),
	).toEqual([
		{ repository: "org/base", jobs: 0, runs: 0 },
		{ repository: "org/new", jobs: 1, runs: 1 },
	]);
	await refreshViews(db, "ui_ingestion_health");
	expect(
		await rows(
			reader,
			`SELECT stream, status, latest_at > observed_at AS delayed, toSecond(observed_at) AS seconds,
		toMinute(observed_at) AS minutes FROM ui_ingestion_health WHERE days = 1 AND stream LIKE 'workflow%' ORDER BY stream`,
		),
	).toEqual(
		["workflow_jobs", "workflow_runs"].map((stream) => ({
			stream,
			status: "quiet",
			delayed: 1,
			seconds: 0,
			minutes: stream === "workflow_runs" ? 3 : 2,
		})),
	);
});

const repo = "org/base";
/** Midnight `n` days after a day 300 days ago: a landing older than a year records no breakage. */
const day = (n: number) => iso((Math.floor(Date.now() / DAY) - 300 + n) * DAY);
const old = day(0);
const newer = day(1);
const fix = {
	number: 9,
	title: "fix",
	state: "open",
	draft: true,
	head: { ref: "quest/m0/a", sha: sha(1), repo: { id: repositoryId(repo), full_name: repo } },
	base: { ref: "main", repo: { default_branch: "main" } },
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
			repository: { id: repositoryId(repo), full_name: repo },
			sender: { login: "actor" },
		}),
	);
test("PR and review deliveries deduplicate, older payloads lose and a merged cross-repository fix records both repositories", async () => {
	const merged = {
		...fix,
		body: `${fix.body.replace("## Waiting", "## Settled")}\n- org/base#5 - wrong (found by queue)`,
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
			culprit_merged: day(-31),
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
			repository_id: repositoryId(repo),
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
		["pull_request", event({ ...fix, body: `${fix.body}\n\n## Decisions\n- AFK (unsure): choose` }, "edited"), "held"],
		["pull_request_review", event(fix, "submitted", { state: "APPROVED", submitted_at: old }), "review"],
	] as const)
		expect((await deliver(kind, data, id)).status).toBe(204);
	await synced();
	expect(
		await rows(db, "SELECT state,size,quest,head_repository,length(waits) AS waits FROM pulls FINAL WHERE number = 9"),
	).toEqual([{ state: "merged", size: "M", quest: "quest/m0/a.md", head_repository: repo, waits: 0 }]);
	expect(
		await rows(
			db,
			"SELECT delivery,review_state,afk_unsure,waiting,toUInt32(repository_id) AS id FROM pull_events FINAL ORDER BY delivery",
		),
	).toEqual([
		{ delivery: "held", review_state: "", afk_unsure: 1, waiting: 1, id: repositoryId(repo) },
		{ delivery: "merge", review_state: "", afk_unsure: 0, waiting: 0, id: repositoryId(repo) },
		{ delivery: "review", review_state: "approved", afk_unsure: 0, waiting: 1, id: repositoryId(repo) },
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
			culprit_merged: stored(day(0)),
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
			culprit_merged: stored(day(-31)),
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

test("a merged fix's culprit no merged PR row holds is read from GitHub once, outside the delivery, and a link to no PR is left out", async () => {
	const repository = "org/c";
	const id = repositoryId(repository);
	const merge = (number: number, body: string) =>
		Buffer.from(
			JSON.stringify({
				action: "closed",
				pull_request: {
					...fix,
					number,
					head: { ref: "fix", sha: sha(number), repo: { id, full_name: repository } },
					body,
					state: "closed",
					created_at: day(99),
					updated_at: day(100),
					merged_at: day(100),
					closed_at: day(100),
				},
				repository: { id, full_name: repository },
				sender: { login: "actor" },
			}),
		);
	// #61 merged before the App saw org/c, #62 is an issue, and #63 merged where the webhook recorded it.
	culpritPulls.set(`${id}#61`, {
		number: 61,
		merged_at: day(93),
		body: `## Models\n\n- Size: L\n\n## Review\n\n- Head: ${"a".repeat(40)}\n- Risk: high, \`schema\`\n- Classified: medium by default\n`,
	});
	culpritPulls.set(`${id}#62`, null);
	await insert(db, "pulls", [
		{
			repository,
			repository_id: id,
			number: 63,
			state: "merged",
			head_ref: "x",
			head_sha: sha(63),
			size: "S",
			merged_at: day(94),
			updated_at: day(94),
		},
	]);
	const body = [61, 62, 63].map((n) => `- ${repository}#${n} - wrong (found by check)`).join("\n");
	const before = culpritReads.length;
	for (const delivery of ["unindexed", "unindexed-redelivered"])
		expect((await deliver("pull_request", merge(70, `## Caused by\n${body}`), delivery)).status).toBe(204);
	await synced();
	const read = () => culpritReads.slice(before).filter((key) => key.startsWith(`${id}#`));
	expect(read()).toEqual([`${id}#61`, `${id}#62`]);
	const bugs = () =>
		rows(
			db,
			`SELECT culprit, toString(culprit_merged) AS merged, culprit_tier AS tier, culprit_size AS size, days_to_find
			FROM v_escaped_bugs WHERE culprit_repository = {repository:String} ORDER BY culprit`,
			{ param_repository: repository },
		);
	const expected = [
		{ culprit: 61, merged: stored(day(93)), tier: null, size: "L", days_to_find: 6 },
		{ culprit: 63, merged: stored(day(94)), tier: null, size: "S", days_to_find: 5 },
	];
	expect(await bugs()).toEqual(expected);
	// Routing counts only landings v_landed observed, since only culprits get read and counting them would bias the rate.
	await insert(db, "sessions", [session({ repository, pulls: [61], model: "recovered-cell" })]);
	expect(await rows(db, "SELECT merged_7d, escaped_7d FROM v_model_cells WHERE model = 'recovered-cell'")).toEqual([
		{ merged_7d: 0, escaped_7d: 0 },
	]);
	// Another fix naming the same culprits, and a redelivery of the first, read nothing more.
	expect((await deliver("pull_request", merge(71, `## Caused by\n${body}`), "unindexed-again")).status).toBe(204);
	expect((await deliver("pull_request", merge(70, `## Caused by\n${body}`), "unindexed")).status).toBe(204);
	await synced();
	expect(read()).toEqual([`${id}#61`, `${id}#62`]);
	expect((await bugs()).length).toBe(4);
});

test("a reference admitted after its fix merged has its culprit read once, as the seed admits its repository", async () => {
	const culprit = "late/lib";
	const id = repositoryId(culprit);
	const merged = Buffer.from(
		JSON.stringify({
			action: "closed",
			pull_request: {
				...fix,
				number: 80,
				head: { ref: "fix", sha: sha(80), repo: { id: repositoryId(repo), full_name: repo } },
				body: `## Caused by\n- ${culprit}#4 - wrong (found by person)`,
				state: "closed",
				created_at: day(121),
				updated_at: day(122),
				merged_at: day(122),
				closed_at: day(122),
			},
			repository: { id: repositoryId(repo), full_name: repo },
			sender: { login: "actor" },
		}),
	);
	culpritPulls.set(`${id}#4`, { number: 4, merged_at: day(120), body: "## Models\n\n- Size: XS\n" });
	const before = culpritReads.length;
	const read = () => culpritReads.slice(before).filter((key) => key.startsWith(`${id}#`));
	expect((await deliver("pull_request", merged, "deferred")).status).toBe(204);
	await synced();
	// Neither the name nor its repository is known yet, so the reference is pending and nothing is read.
	expect(read()).toEqual([]);
	await admit(db, culprit);
	expect((await deliver("installation_repositories", MEMBERSHIP, "deferred-seed")).status).toBe(204);
	await synced();
	expect((await deliver("pull_request", merged, "deferred")).status).toBe(204);
	expect((await deliver("installation_repositories", MEMBERSHIP, "deferred-seed-again")).status).toBe(204);
	await synced();
	expect(read()).toEqual([`${id}#4`]);
	expect(
		await rows(
			db,
			`SELECT culprit, toString(culprit_merged) AS merged, culprit_size AS size, days_to_find FROM v_escaped_bugs
			WHERE culprit_repository = {culprit:String}`,
			{ param_culprit: culprit },
		),
	).toEqual([{ culprit: 4, merged: stored(day(120)), size: "XS", days_to_find: 1 }]);
});

test("a named incident keeps only its latest-merged fix's replacement, in either delivery order", async () => {
	const merge = (repository: string, number: number, opened: string, merged: string, line: string) =>
		Buffer.from(
			JSON.stringify({
				action: "closed",
				pull_request: {
					...fix,
					number,
					head: { ref: "fix", sha: sha(number), repo: { id: repositoryId(repository), full_name: repository } },
					body: `## Caused by\n- other/lib#3 - wrong (${line})`,
					state: "closed",
					created_at: opened,
					updated_at: merged,
					merged_at: merged,
					closed_at: merged,
				},
				repository: { id: repositoryId(repository), full_name: repository },
				sender: { login: "actor" },
			}),
		);
	// Two fixes numbered alike, anew for each incident as a PR lands once, in different repositories; the first redoes a fix in a third.
	const first = (incident: string, number: number) =>
		merge(
			"org/a",
			number,
			day(31),
			day(32),
			`found by check; incident ${incident}; replaces https://github.com/third/c/pull/2`,
		);
	const second = (incident: string, number: number, line: string) =>
		merge("org/b", number, day(59), day(60), `incident ${incident}${line}`);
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
			fix: number,
			found: "check",
			replaces_repository,
			replaces,
			at: stored(day(31)),
		},
	];
	let id = 0;
	let number = 7;
	const send = async (bytes: Buffer) => {
		expect((await deliver("pull_request", bytes, `replaced-${++id}`)).status).toBe(204);
		await synced();
	};
	for (const [suffix, line, replaced] of [
		["cleared", "", [null, null]],
		["explicit", "; replaces https://github.com/third/c/pull/5", ["third/c", 5]],
	] as const) {
		await send(first(`in-order-${suffix}`, number));
		expect(await row(`in-order-${suffix}`)).toEqual([
			{
				fix_repository: "org/a",
				fix: number,
				found: "check",
				replaces_repository: "third/c",
				replaces: 2,
				at: stored(day(31)),
			},
		]);
		await send(second(`in-order-${suffix}`, number, line));
		expect(await row(`in-order-${suffix}`)).toEqual(expected(replaced));
		// A redelivered older fix cannot restore its replacement.
		await send(first(`in-order-${suffix}`, number));
		expect(await row(`in-order-${suffix}`)).toEqual(expected(replaced));
		number++;
		await send(second(`reversed-${suffix}`, number, line));
		await send(first(`reversed-${suffix}`, number));
		expect(await row(`reversed-${suffix}`)).toEqual(expected(replaced));
		number++;
	}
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
	await writeTree(
		db,
		{ name: repository, id: repositoryId(repository), created: null },
		sha(7),
		"1999-12-31T00:00:00Z",
		files,
		new Map(),
	);
	const observed = () =>
		rows(db, "SELECT path,state,claim_url FROM v_quests WHERE repository='org/live' ORDER BY path");
	const counts = () => rows(db, "SELECT ready,claimed,blocked,scheduled FROM v_milestones WHERE repository='org/live'");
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
		repository: {
			id: repositoryId(repository),
			full_name: repository,
			default_branch: "main",
			pushed_at: 1234567890,
		},
		installation: { id: 1 },
		before: sha(0),
		after: sha(1),
	};
	for (const name of ["a", "b"])
		await refs("push", { ...payload, ref: `refs/heads/quest/m0/${name}` }, `create${name}`);
	const pr = { ...fix, head: { ...fix.head, repo: { id: repositoryId(repository), full_name: repository } } };
	const post = (p: object, action: string) =>
		deliver(
			"pull_request",
			Buffer.from(
				JSON.stringify({
					action,
					pull_request: p,
					repository: { id: repositoryId(repository), full_name: repository },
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
	await admit(db, repository);
	const land = (host: string) =>
		fetch(new URL("/ingest/queue", api.url), {
			method: "POST",
			headers: { Authorization: `Bearer ${host}` },
			body: JSON.stringify({
				repositoryId: repositoryId(repository),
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
	await refs("push", { ...main, commits: [{ removed: ["flake.lock"] }] }, "lock");
	expect(snapshots).toBe(3);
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
		head: { ref: `quest/m0/q${number}`, sha: head, repo: { id: repositoryId(repository), full_name: repository } },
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
					repository: { id: repositoryId(repository), full_name: repository },
					sender: { login: "actor" },
				}),
			),
			id,
		);
	await insert(db, "queue_landings", [
		{ repository, repository_id: repositoryId(repository), base: "main", number: 4, candidate: sha(4), at },
	]);
	// The landed head's branch still exists upstream, so only the landing evidence keeps it from claiming the quest.
	await insert(db, "claim_branches", [
		{
			repository,
			repository_id: repositoryId(repository),
			head_ref: "quest/m0/q4",
			head_sha: sha(4),
			deleted: false,
			version: 1,
			delivery: "push",
		},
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
		pulls: await rows(db, `SELECT number, state FROM pulls FINAL WHERE repository = '${repository}' ORDER BY number`),
		open: await rows(db, `SELECT number FROM v_open_prs WHERE repository = '${repository}' ORDER BY number`),
		claims: await rows(db, `SELECT quest, claim_url FROM v_claims WHERE repository = '${repository}' ORDER BY quest`),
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

test("a quest merged into another base stays claimed, by its branch and then its retirement PR, until that PR merges", async () => {
	const repository = "org/retire";
	const id = repositoryId(repository);
	const at = "2026-01-02T00:00:00Z";
	const pr = (number: number, ref: string, base: string) => ({
		...fix,
		number,
		draft: false,
		body: "",
		head: { ref, sha: sha(number), repo: { id, full_name: repository } },
		base: { ref: base, repo: { default_branch: "main" } },
		created_at: at,
		updated_at: at,
	});
	const merged = (p: ReturnType<typeof pr>) => ({ ...p, state: "closed", closed_at: at, merged_at: at });
	let deliveries = 0;
	const post = (p: object, action: string) =>
		deliver(
			"pull_request",
			Buffer.from(
				JSON.stringify({
					action,
					pull_request: p,
					repository: { id, full_name: repository },
					sender: { login: "actor" },
				}),
			),
			`retire-${++deliveries}`,
		);
	const branch = (head_ref: string, head_sha: string, deleted: boolean, version: number) =>
		insert(db, "claim_branches", [
			{ repository, repository_id: id, head_ref, head_sha, deleted, version, delivery: "push" },
		]);
	const claims = () => rows(db, `SELECT quest, claim_url FROM v_claims WHERE repository_id = ${id} ORDER BY quest`);
	const release = pr(1, "quest/m0/backport", "release");
	const main = pr(2, "quest/m0/fix", "main");
	await branch("quest/m0/backport", sha(1), false, 1);
	await branch("quest/m0/fix", sha(2), false, 1);
	await post(release, "opened");
	await post(main, "opened");
	await post(merged(release), "closed");
	await post(merged(main), "closed");
	// A merge into main frees its branch; one into the release branch does not, as `held()` decides.
	expect(await claims()).toEqual([{ quest: "quest/m0/backport.md", claim_url: "quest/m0/backport" }]);
	// GitHub deletes the merged branch, and the open retirement PR into main holds the quest instead.
	const retirement = pr(3, "retire/quest/m0/backport", "main");
	await post(retirement, "opened");
	await branch("quest/m0/backport", sha(1), true, 2);
	const url = `https://github.com/${repository}/pull/3`;
	expect(await claims()).toEqual([{ quest: "quest/m0/backport.md", claim_url: url }]);
	await post(merged(retirement), "closed");
	expect(await claims()).toEqual([]);
});

test("a landing recorded without its default branch is judged by the one its repository's rows record", async () => {
	const repository = "org/legacy";
	const id = repositoryId(repository);
	const branches = ["quest/m0/main", "quest/m0/release", "quest/m0/current"];
	await insert(
		db,
		"claim_branches",
		branches.map((head_ref, i) => ({
			repository,
			repository_id: id,
			head_ref,
			head_sha: sha(i + 1),
			deleted: false,
			version: 1,
			delivery: "push",
		})),
	);
	const at = new Date().toISOString().slice(0, 19).replace("T", " ");
	const landed = (number: number, base: string) => {
		// Written before 0052, the row has no default branch and reads as NULL.
		const { default_branch: _, ...row } = seedPull({
			repository,
			number,
			head_ref: branches[number - 1],
			head_sha: sha(number),
			head_repository_id: id,
			state: "merged",
			merged_at: at,
			closed_at: at,
			base,
		});
		return row;
	};
	const claims = () => rows(db, `SELECT quest FROM v_claims WHERE repository_id = ${id} ORDER BY quest`);
	await insert(db, "pulls", [landed(1, "main"), landed(2, "release")]);
	// No row of the repository records its default branch yet, so no landing frees a branch.
	expect(await claims()).toEqual([
		{ quest: "quest/m0/current.md" },
		{ quest: "quest/m0/main.md" },
		{ quest: "quest/m0/release.md" },
	]);
	// The startup listing supplies the default even if the repository never gets another PR.
	const repo = identity({ id, full_name: repository, default_branch: "main" });
	await insert(db, "repository_names", [observation(repo, new Date().toISOString(), "seed")]);
	expect(await claims()).toEqual([{ quest: "quest/m0/current.md" }, { quest: "quest/m0/release.md" }]);
	await insert(db, "pulls", [
		seedPull({
			repository,
			number: 3,
			head_ref: "quest/m0/current",
			head_sha: sha(3),
			head_repository_id: id,
			quest: "quest/m0/current.md",
		}),
	]);
	expect(
		await rows(db, `SELECT number, default_branch FROM pulls FINAL WHERE repository_id = ${id} ORDER BY number`),
	).toEqual([
		{ number: 1, default_branch: null },
		{ number: 2, default_branch: null },
		{ number: 3, default_branch: "main" },
	]);
	expect(await claims()).toEqual([{ quest: "quest/m0/current.md" }, { quest: "quest/m0/release.md" }]);
});

test("recovery groups all pages by GUID and retries only outstanding failures", async () => {
	const calls: string[] = [];
	const attempt = (guid: string, id: number, status: string) => ({ guid, id, status, delivered_at: old });
	const sweep = await redeliver(async (path, method) => {
		calls.push(`${method} ${path}`);
		if (method === "POST") return new Response(null, { status: 202 });
		if (path === "page2") return Response.json([attempt("recovered", 2, "Failed"), attempt("broken", 1, "Failed")]);
		return Response.json([attempt("recovered", 5, "OK"), attempt("broken", 4, "Failed")], {
			headers: { Link: '<page2>; rel="next"' },
		});
	}, 0);
	expect(calls).toEqual(["GET /app/hook/deliveries?per_page=100", "GET page2", "POST /app/hook/deliveries/4/attempts"]);
	expect(sweep).toEqual({ failed: new Map([["broken", Date.parse(old)]]), succeeded: ["recovered"], refused: [] });
});

test("signed issue deliveries update seeded repositories through label changes and transfers", async () => {
	const repository = { id: repositoryId("org/first"), full_name: "org/first" };
	const next = { id: repositoryId("org/second"), full_name: "org/second" };
	const began = "2026-01-01T00:00:00Z";
	for (const repo of [repository, next]) await seedIssues(db, repo.id, began, []);
	const issue = { number: 3, title: "Fix a bug", state: "open", labels: [{ name: "Bug" }], updated_at: began };
	const open = () => rows(db, "SELECT number,labels FROM ui_open_issues ORDER BY number");
	const sendIssue = async (action: string, second: number, edits: object = {}, changes?: object) => {
		const bytes = Buffer.from(
			JSON.stringify({
				repository,
				action,
				issue: { ...issue, ...edits, updated_at: new Date(Date.parse(began) + second * 1000).toISOString() },
				changes,
			}),
		);
		expect((await deliver("issues", bytes, `issue-${second}`)).status).toBe(204);
	};
	await sendIssue("opened", 1);
	expect(await open()).toEqual([{ number: 3, labels: ["bug"] }]);
	await sendIssue("labeled", 2, { labels: [{ name: "Quest" }] });
	expect(await open()).toEqual([{ number: 3, labels: ["quest"] }]);
	await sendIssue("unlabeled", 3, { labels: [] });
	await sendIssue("labeled", 2, { labels: [{ name: "Quest" }] });
	expect(await open()).toEqual([{ number: 3, labels: [] }]);
	await sendIssue("closed", 4, { state: "closed" });
	expect(await open()).toEqual([]);
	await sendIssue("reopened", 5);
	expect(await open()).toEqual([{ number: 3, labels: ["bug"] }]);
	await sendIssue("transferred", 6, {}, { new_repository: next, new_issue: { ...issue, number: 7 } });
	expect(await open()).toEqual([{ number: 7, labels: ["bug"] }]);
});

test("signed releases and complete pin snapshots track the latest stable tag", async () => {
	const repository = { id: repositoryId("other/lib"), full_name: "Other/Lib" };
	const publish = async (action: string, version: number, prerelease = false, invalid = false) => {
		const release = {
			tag_name: `v${version}`,
			target_commitish: version === 2 ? "main" : sha(version),
			prerelease,
			published_at: `2025-01-0${version}T00:00:00Z`,
		};
		const bytes = Buffer.from(JSON.stringify({ repository, installation: { id: 3 }, action, release }));
		expect((await deliver("release", bytes, action + version, invalid ? { signature: null } : {})).status).toBe(
			invalid ? 401 : 204,
		);
	};
	await publish("edited", 2); // A release predating the seed has no stored commit to reuse.
	await publish("published", 2, false, true);
	await publish("published", 2);
	await publish("published", 1);
	await publish("published", 3, true);
	const snapshot = async (n: number, inputs?: Record<string, string>, name = "org/base") => {
		const files = new Map<string, string>();
		if (inputs)
			files.set(
				"flake.lock",
				JSON.stringify({
					root: "top",
					nodes: {
						top: { inputs: { ...inputs, follow: ["lib"], local: "path" } },
						path: { locked: { type: "path" } },
						lib: {
							locked: { type: "github", owner: "Other", repo: "LIB", rev: sha(n) },
							original: { ref: "stable" },
						},
					},
				}),
			);
		await syncSnapshot(db, { name, id: repositoryId(name), created: null }, sha(n), `2025-02-0${n}T00:00:00Z`, "test", {
			read: async () => files,
		});
	};
	const read = () =>
		rows(
			db,
			"SELECT input_name,locked_ref,tag,current,lag_seconds>0 AS behind FROM ui_release_propagation WHERE upstream_repository='other/lib'",
		);
	// Bootstrap must also fill pins for an already seeded quest tree.
	await insert(db, "quest_trees", [
		{
			repository: "org/base",
			repository_id: repositoryId("org/base"),
			commit: sha(1),
			pushed_at: "2025-02-01T00:00:00Z",
			quests: 1,
		},
	]);
	await snapshot(1, { old: "lib" });
	expect(
		await rows(db, "SELECT quests FROM quest_trees FINAL WHERE repository='org/base' AND commit={sha:String}", {
			param_sha: sha(1),
		}),
	).toEqual([{ quests: 1 }]);
	await snapshot(1, { hidden: "lib" }, "outside/consumer");
	expect(await read()).toEqual([{ input_name: "old", locked_ref: "stable", tag: "v2", current: false, behind: 1 }]);
	await snapshot(2, { renamed: "lib" });
	expect(await read()).toEqual([{ input_name: "renamed", locked_ref: "stable", tag: "v2", current: true, behind: 0 }]);
	await publish("edited", 2, true);
	expect((await read())[0]?.tag).toBe("v1");
	await publish("edited", 2);
	expect((await read())[0]?.current).toBe(true);
	expect(tagReads).toBe(1);
	await publish("deleted", 2);
	expect((await read())[0]?.tag).toBe("v1");
	await snapshot(3, {});
	expect(await read()).toEqual([]);
	await snapshot(4, { restored: "lib" });
	expect(await read()).toHaveLength(1);
	await snapshot(6);
	await snapshot(5, { late: "lib" });
	expect(await read()).toEqual([]);
});

test("lockfile edges select root inputs and reject missing nodes", () => {
	const lock = (input: string) =>
		JSON.stringify({
			root: "root",
			nodes: {
				root: { inputs: { alias: input } },
				lib: { locked: { type: "github", owner: "Org", repo: "LIB", rev: sha(1) } },
				unused: { locked: { type: "github" } },
			},
		});
	expect(pins(lock("lib"))).toEqual([
		{ input_name: "alias", upstream_repository: "org/lib", locked_rev: sha(1), locked_ref: "" },
	]);
	expect(() => pins(lock("missing"))).toThrow();
});

test("signed PR updates carry auto-merge and native membership through review and close", async () => {
	const number = 106;
	let tick = 0;
	async function update(action: string, change: object = {}) {
		const pull = {
			...fix,
			number,
			draft: false,
			updated_at: new Date(Date.parse(old) + ++tick * 1000).toISOString(),
			...change,
		};
		const review = action === "submitted" ? { state: "APPROVED", submitted_at: pull.updated_at } : undefined;
		expect(
			(await deliver(review ? "pull_request_review" : "pull_request", event(pull, action, review), `state-${tick}`))
				.status,
		).toBe(204);
		return rows(db, "SELECT draft,auto_merge,merge_queue FROM v_open_prs WHERE number=106");
	}
	const ready = { draft: false, auto_merge: false, merge_queue: false };
	expect(await update("opened", { draft: true })).toEqual([{ ...ready, draft: true }]);
	expect(await update("ready_for_review")).toEqual([ready]);
	expect(await update("auto_merge_enabled", { auto_merge: {} })).toEqual([{ ...ready, auto_merge: true }]);
	expect(await update("auto_merge_disabled", { auto_merge: null })).toEqual([ready]);
	expect(await update("enqueued")).toEqual([{ ...ready, merge_queue: true }]);
	await exec(db, "OPTIMIZE TABLE pulls FINAL");
	expect(await update("submitted")).toEqual([{ ...ready, merge_queue: true }]);
	expect(await update("dequeued")).toEqual([ready]);
	expect(await update("closed", { state: "closed" })).toEqual([]);
	await synced();
});

const waitingBody = `# [S] Choose a target

## Waiting

- Maintainer: Which branch?
  - Main (Recommended) - ships first
  - Stable
- Maintainer: What should we call it?
- Maintainer (action): approve
- Maintainer (PC): connect the device
- org/lib: publish

## Decisions

- AFK (unsure): first
- AFK (unsure): second`;

test("PR rows serialize structured waits and store AFK uncertainty as a flag", () => {
	const row = pullRow(repo, repositoryId(repo), { ...fix, body: waitingBody }, null);
	expect(row.waits).toEqual([]);
	expect(row.afk_unsure).toBe(true);
	expect(row.wait_items).toEqual([
		{
			party: "Maintainer",
			kind: "decision",
			pc: false,
			text: "Which branch?",
			choices: JSON.stringify([
				{ label: "Main", description: "ships first", recommended: true },
				{ label: "Stable", description: null, recommended: false },
			]),
		},
		{ party: "Maintainer", kind: "prose", pc: false, text: "What should we call it?", choices: "[]" },
		{ party: "Maintainer", kind: "action", pc: false, text: "approve", choices: "[]" },
		{ party: "Maintainer", kind: "action", pc: true, text: "connect the device", choices: "[]" },
		{ party: "org/lib", kind: "prose", pc: false, text: "publish", choices: "[]" },
	]);
});

test("a PR whose body is too complex to read is recorded once, as waiting on the maintainer", async () => {
	const pr = { ...fix, number: 4041, body: `## Models\n- Size: M\n\n${"- ".repeat(4000)}a` };
	expect((await deliver("pull_request", event(pr, "opened"), "complex")).status).toBe(204);
	expect(await rows(db, "SELECT number,afk_unsure,waiting FROM pull_events FINAL WHERE delivery = 'complex'")).toEqual([
		{ number: 4041, afk_unsure: 1, waiting: 1 },
	]);
	const [row] = await rows<{ body: string; size: string | null; kinds: string[] }>(
		db,
		"SELECT body,size,arrayMap(w -> w.kind, wait_items) AS kinds FROM pulls FINAL WHERE number = 4041",
	);
	expect(row).toEqual({ body: pr.body, size: null, kinds: ["action"] });
});

test("structured waits refresh open PRs and a previously stored tree at the same SHA", async () => {
	const name = "org/waits";
	const self = { name, id: repositoryId(name), created: null };
	const path = "quest/m0/a.md";
	const legacy = seedSnapshot(name, 1, Date.parse(old), [{ path, waits: ["legacy"] }]);
	await storeSnapshots(db, legacy);
	const read = async () => new Map([[path, waitingBody]]);
	const args = [db, self, sha(1), old, "test"] as const;
	await syncSnapshot(...args, { read });
	expect(await rows(db, "SELECT waits FROM v_quests WHERE repository='org/waits'")).toEqual([{ waits: ["legacy"] }]);
	await syncSnapshot(...args, { read, force: true });
	const pr = pullRow(name, self.id, { ...fix, body: waitingBody }, false);
	await insert(db, "pulls", [{ ...pr, wait_items: [], waits: ["legacy"], afk_unsure: false }]);
	await insert(db, "pulls", [pr]);
	for (const view of ["v_pulls", "v_open_prs", "v_quests"]) {
		const quest = view === "v_quests";
		const items = quest ? waits(parse(path, waitingBody)) : handBackWaits(waitingBody);
		expect(
			await rows(
				db,
				`SELECT waits, waiting, wait_items, maintainer_waiting${quest ? "" : ", afk_unsure"}
			FROM ${view} WHERE repository='org/waits'`,
			),
		).toEqual([
			{
				waits: items.map((w) => w.text),
				waiting: items.length,
				wait_items: pr.wait_items,
				maintainer_waiting: items.filter(onMaintainer).length,
				...(quest ? {} : { afk_unsure: afkUnsure(waitingBody) > 0 }),
			},
		]);
	}
});

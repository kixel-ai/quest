// `POST /ingest/alerts`, the views over it, and `/api/health`'s escalations, against one receiver's synthetic events.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ALERT_EVENT_LIMIT, ALERT_TEXT_LIMITS, type AlertEvent } from "@kixel-ai/quest-core/alerts";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";

import { pages } from "../dashboards/pages";
import { ingestTokens, tokenDigests } from "../src/auth";
import type { Health } from "../src/health";
import { routes } from "../src/main";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { admit, pull } from "./seed";

const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const CI = "ci:org/app:Nightly:main";

let db: Connection;
let reader: Connection;
let server: ReturnType<typeof Bun.serve>;
let handlers: () => ReturnType<typeof routes>;

beforeAll(async () => {
	({ db, reader } = await sharedClickHouse());
	await admit(db, "org/app", "org/infra");
	handlers = () =>
		routes({
			query: { readonly: reader, tokens: tokenDigests(digest("reader")) },
			health: {
				expectedHosts: [],
				staleMinutes: 120,
				disabledStreams: ["queue_snapshots"],
				redelivery: () => ({ status: "unconfigured" }),
				signal: () => new AbortController().signal,
			},
			ingest: {
				db,
				tokens: ingestTokens(`dev:1@receiver=${digest("receiver")},other:2@desk=${digest("desk")}`),
				canPush: async ({ sender, repositoryName }) => sender === 1 || repositoryName === "org/infra",
				oidc: null,
				now: () => NOW,
			},
		});
	server = Bun.serve({ hostname: "127.0.0.1", port: 0, ...handlers() });
});
afterAll(async () => {
	await server?.stop(true);
});
beforeEach(() => exec(db, "TRUNCATE TABLE alerts"));

/** An event of cycle `cycle` of `key`, `ms` before now. */
const event = (action: AlertEvent["action"], ms: number, fields: Partial<AlertEvent> & { cycle?: number } = {}) => {
	const { cycle = 1, key = CI, ...rest } = fields;
	return {
		id: `${key}:${cycle}`,
		at: ago(ms),
		source: "ci",
		repository: "org/app",
		key,
		title: "Nightly failure on org/app main",
		action,
		...rest,
	};
};

const post = (body: unknown, token = "receiver") =>
	fetch(server.url.origin + INGEST.alerts.path, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});

async function posted(...events: object[]) {
	const response = await post({ events });
	expect(await response.json()).toEqual({ rows: { alerts: events.length } });
}

const read = <T = Record<string, unknown>>(sql: string) =>
	rows<T>(reader, sql, { output_format_json_quote_64bit_integers: "0" });

async function escalations() {
	// New handlers share no earlier evaluation.
	const response = await handlers().fetch(
		new Request("http://server/api/health", { headers: { Authorization: "Bearer reader" } }),
	);
	expect(response.status).toBe(200);
	const check = ((await response.json()) as Health).checks.alertEscalations;
	if ("error" in check) throw new Error(check.error);
	return check;
}

test("a reposted event replaces its row, and every field is kept", async () => {
	const full = event("pr_opened", MINUTE, {
		host: "runner",
		threadId: "thread-1",
		pr: 7,
		model: "claude-opus-5-6",
		durationMs: 1200,
		reason: "Fixed the flake",
	});
	await posted(event("retried", 3 * MINUTE), event("retried", 2 * MINUTE), full);
	await posted(full);
	await posted({ ...full, reason: "Fixed the flake again" });
	expect(await read("SELECT count() AS n FROM alerts FINAL")).toEqual([{ n: 3 }]);
	expect(
		await read(`SELECT id, source, repository, key, host, thread_id, pr, model, duration_ms, reason, reporter
			FROM alerts FINAL WHERE action = 'pr_opened'`),
	).toEqual([
		{
			id: `${CI}:1`,
			source: "ci",
			repository: "org/app",
			key: CI,
			host: "runner",
			thread_id: "thread-1",
			pr: 7,
			model: "claude-opus-5-6",
			duration_ms: 1200,
			reason: "Fixed the flake again",
			reporter: "receiver",
		},
	]);
});

test("a workstation cannot escalate or resolve another repository's alerts, even in a mixed batch", async () => {
	await posted(event("escalated", 2 * MINUTE));
	const own = event("received", MINUTE, { repository: "org/infra", key: "host:runner:disk" });
	for (const action of ["escalated", "resolved_ops"] as const) {
		expect((await post({ events: [own, event(action, MINUTE)] }, "desk")).status).toBe(422);
	}
	expect((await post({ events: [{ ...own, repository: "org/unknown" }] })).status).toBe(422);
	expect(await read("SELECT repository, active_escalation FROM v_alert_funnel")).toEqual([
		{ repository: "org/app", active_escalation: true },
	]);
	expect((await post({ events: [own] }, "desk")).status).toBe(200);
});

test("a malformed, unbounded, or unauthorized post is refused whole", async () => {
	const good = event("received", MINUTE);
	const { title: _, ...untitled } = good;
	const long = (field: keyof typeof ALERT_TEXT_LIMITS) => "x".repeat(ALERT_TEXT_LIMITS[field] + 1);
	const bad: [string, unknown][] = [
		["not an object", []],
		["events is empty", { events: [] }],
		["events holds more than", { events: Array(ALERT_EVENT_LIMIT + 1).fill(good) }],
		["unknown field body", { events: [{ ...good, body: "log" }] }],
		["title", { events: [untitled] }],
		["title", { events: [{ ...good, title: long("title") }] }],
		["title", { events: [{ ...good, title: "two\nlines" }] }],
		["reason", { events: [{ ...good, reason: long("reason") }] }],
		["threadId", { events: [{ ...good, threadId: "" }] }],
		["host", { events: [{ ...good, host: null }] }],
		["source", { events: [{ ...good, source: "email" }] }],
		["action", { events: [{ ...good, action: "ignored" }] }],
		["repository", { events: [{ ...good, repository: "Org/App" }] }],
		["id is not its key", { events: [{ ...good, id: "other:1" }] }],
		["id is not its key", { events: [{ ...good, id: `${CI}:` }] }],
		["at", { events: [{ ...good, at: "yesterday" }] }],
		["last 30 days", { events: [{ ...good, at: ago(31 * DAY) }] }],
		["last 30 days", { events: [{ ...good, at: ago(-6 * MINUTE) }] }],
		["pr", { events: [{ ...good, pr: 0 }] }],
		["pr", { events: [{ ...good, pr: 2 ** 32 }] }],
		["pr is missing from a pr_merged event", { events: [{ ...good, action: "pr_merged" }] }],
		["durationMs", { events: [{ ...good, durationMs: 1.5 }] }],
	];
	for (const [why, body] of bad) {
		// A good event beside the bad one is not kept either.
		const list = (body as { events?: unknown[] }).events;
		const response = await post(list?.length === 1 ? { events: [good, ...list] } : body);
		expect({ why, status: response.status }).toEqual({ why, status: 400 });
		expect(((await response.json()) as { error: string }).error).toContain(why);
	}
	expect((await post({ events: [good] }, "reader")).status).toBe(401);
	expect((await post({ events: [{ ...good, reason: "x".repeat(INGEST.alerts.limit) }] })).status).toBe(413);
	expect(await read("SELECT count() AS n FROM alerts")).toEqual([{ n: 0 }]);
});

test("the funnel follows each cycle to its resolution, and health sums each window", async () => {
	const queue = { key: "queue:org/app:12", source: "queue" } as const;
	const host = { key: "host:runner:disk", source: "host", repository: "org/infra", host: "runner" } as const;
	await posted(
		// Merged after 10 minutes. The red suite's own alert joins the CI alert's cycle.
		event("received", 60 * MINUTE),
		event("started", 60 * MINUTE),
		event("received", 58 * MINUTE, { source: "red_suite", title: "Red suite" }),
		event("deduped", 58 * MINUTE, { source: "red_suite", title: "Red suite" }),
		event("pr_opened", 55 * MINUTE, { pr: 7 }),
		event("pr_merged", 50 * MINUTE, { pr: 7 }),
		// A later resolution does not lengthen it.
		event("resolved_ops", 40 * MINUTE, { source: "red_suite", title: "Red suite" }),
		// Escalated, then resolved with a person's help, after 30 minutes.
		event("received", 2 * DAY, queue),
		event("escalated", 2 * DAY - 10 * MINUTE, { ...queue, reason: "Out of models" }),
		event("pr_merged", 2 * DAY - 30 * MINUTE, { ...queue, pr: 12 }),
		// Resolved, then escalated when it came back, so it is not resolved.
		event("received", 10 * DAY, host),
		event("resolved_ops", 10 * DAY - MINUTE, host),
		event("escalated", 10 * DAY - 2 * MINUTE, host),
		event("fallback_discord", 10 * DAY - 2 * MINUTE, host),
	);
	expect(
		await read(`SELECT key, source, title, received, deduped, pr, autonomous, resolve_ms / 60000 AS minutes, active_escalation
			FROM v_alert_funnel ORDER BY opened_at DESC`),
	).toEqual([
		{
			key: CI,
			source: "ci",
			title: "Nightly failure on org/app main",
			received: 2,
			deduped: 1,
			pr: 7,
			autonomous: true,
			minutes: 10,
			active_escalation: false,
		},
		expect.objectContaining({ key: queue.key, autonomous: false, minutes: 30, active_escalation: false }),
		expect.objectContaining({ key: host.key, autonomous: false, minutes: null, active_escalation: true }),
	]);
	const summary = `SELECT days, source, repository, alerts, posts, deduped_posts, round(dedupe_pct) AS dedupe,
		prs_opened, prs_merged, resolved, auto_resolved, round(auto_resolved_pct) AS auto_pct, escalated,
		round(escalated_pct) AS escalated_pct, fallback_alerts, mttr_p50_ms / 60000 AS p50, mttr_p95_ms / 60000 AS p95
		FROM ui_alert_health`;
	const total = { source: "", repository: "" };
	expect(await read(`${summary} WHERE source = '' ORDER BY days`)).toEqual([
		expect.objectContaining({
			...total,
			days: 1,
			alerts: 1,
			dedupe: 50,
			auto_pct: 100,
			escalated: 0,
			p50: 10,
			p95: 10,
		}),
		expect.objectContaining({
			...total,
			days: 7,
			alerts: 2,
			posts: 3,
			auto_pct: 50,
			escalated_pct: 50,
			p50: 20,
			p95: 29,
		}),
		{
			...total,
			days: 30,
			alerts: 3,
			posts: 4,
			deduped_posts: 1,
			dedupe: 25,
			prs_opened: 1,
			prs_merged: 2,
			resolved: 2,
			auto_resolved: 1,
			auto_pct: 33,
			escalated: 2,
			escalated_pct: 67,
			fallback_alerts: 1,
			p50: 20,
			p95: 29,
		},
	]);
	expect(
		await read(
			"SELECT source, repository, alerts FROM ui_alert_health WHERE days = 30 AND source != '' ORDER BY source",
		),
	).toEqual([
		{ source: "ci", repository: "org/app", alerts: 1 },
		{ source: "host", repository: "org/infra", alerts: 1 },
		{ source: "queue", repository: "org/app", alerts: 1 },
	]);
	const shown = await read<{ d: number; s: string }>(pages["system/alerts"].alertHealth);
	expect(shown.map(({ d, s }) => [d, s])).toEqual([
		[1, ""],
		[1, "ci"],
		[7, ""],
		[7, "ci"],
		[7, "queue"],
		[30, ""],
		[30, "ci"],
		[30, "host"],
		[30, "queue"],
	]);
});

test("filing an issue resolves an alert, as its own remedy or after an escalation of the same failure", async () => {
	const filed = { reason: "https://github.com/org/app/issues/9" };
	const queue = { key: "queue:org/app:12", source: "queue" } as const;
	await posted(
		event("received", 60 * MINUTE),
		event("filed_issue", 50 * MINUTE, filed),
		event("escalated", 45 * MINUTE, { ...queue, cycle: 1 }),
		event("received", 40 * MINUTE, { ...queue, cycle: 2 }),
		event("filed_issue", 35 * MINUTE, { ...queue, ...filed, cycle: 2 }),
	);
	expect(
		await read(`SELECT id, autonomous, resolve_ms / 60000 AS minutes, active_escalation
			FROM v_alert_funnel ORDER BY opened_at`),
	).toEqual([
		{ id: `${CI}:1`, autonomous: true, minutes: 10, active_escalation: false },
		{ id: `${queue.key}:1`, autonomous: false, minutes: null, active_escalation: false },
		{ id: `${queue.key}:2`, autonomous: true, minutes: 5, active_escalation: false },
	]);
	expect(
		await read("SELECT alerts, resolved, auto_resolved, escalated FROM ui_alert_health WHERE days = 1 AND source = ''"),
	).toEqual([{ alerts: 3, resolved: 2, auto_resolved: 2, escalated: 1 }]);
	expect(await escalations()).toMatchObject({ active: 0 });
});

test("health lists each failure's latest unresolved escalation without degrading", async () => {
	expect(await escalations()).toEqual({ ok: true, active: 0, escalations: [] });
	const disk = { key: "host:runner:disk", source: "host", host: "runner" } as const;
	await posted(
		event("escalated", 3 * DAY, { cycle: 1, reason: "First" }),
		event("escalated", DAY, { cycle: 2, reason: "Out of models", threadId: "thread-2", pr: 9 }),
		// Another cycle starting resolves nothing.
		event("started", MINUTE, { cycle: 3 }),
		event("escalated", 2 * DAY, disk),
	);
	expect(await escalations()).toEqual({
		ok: true,
		active: 2,
		escalations: [
			{
				repository: "org/app",
				source: "ci",
				key: CI,
				title: "Nightly failure on org/app main",
				host: null,
				threadId: "thread-2",
				pr: 9,
				reason: "Out of models",
				escalatedAt: ago(DAY),
			},
			expect.objectContaining({ key: disk.key, host: "runner", threadId: null, pr: null, reason: null }),
		],
	});
	// The failure's later cycle resolving clears both of its escalations.
	await posted(event("resolved_ops", 0, { cycle: 3 }));
	expect(await escalations()).toMatchObject({ active: 1, escalations: [{ key: disk.key }] });
});

test("an escalation ends when the PR it is about closes", async () => {
	const queue = { key: "queue:org/app:12", source: "queue" } as const;
	const closed = (number: number, ms: number) =>
		pull({ repository: "org/app", number, state: "merged", merged_at: ago(ms), closed_at: ago(ms) });
	await posted(
		// The dropped PR, not the fix a thread opened, decides a queue alert.
		event("escalated", 60 * MINUTE, { ...queue, pr: 13 }),
		event("escalated", 50 * MINUTE, { pr: 14 }),
		// Its fix merged before the failure came back.
		event("escalated", 40 * MINUTE, { key: "ci:org/app:Weekly:main", pr: 15 }),
	);
	try {
		await insert(db, "pulls", [pull({ repository: "org/app", number: 12 }), closed(13, MINUTE), closed(15, DAY)]);
		expect((await escalations()).active).toBe(3);
		await insert(db, "pulls", [
			{ ...closed(12, MINUTE), updated_at: ago(MINUTE) },
			{ ...closed(14, MINUTE), updated_at: ago(MINUTE) },
		]);
		expect(await escalations()).toMatchObject({ active: 1, escalations: [{ pr: 15 }] });
	} finally {
		await exec(db, "TRUNCATE TABLE pulls");
	}
});

test("health counts every escalation past the ones it lists", async () => {
	await posted(
		...Array.from({ length: 60 }, (_, i) => event("escalated", i * MINUTE, { key: `queue:org/app:${i + 1}` })),
	);
	const check = await escalations();
	expect(check.active).toBe(60);
	expect(check.escalations).toHaveLength(50);
	expect(check.escalations[0]!.key).toBe("queue:org/app:1");
});

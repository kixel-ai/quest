// The webhook alerts `quest-land --alert-url` posts.
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { type Alert, Alerts, alertBody, alertTarget, QUEUE_GRACE, type QueueAlertCheck } from "../src/land-alerts";

const TARGET = { url: "https://alerts.example/alerts", token: "secret" };
const PULL = {
	repository: "Acme/Proj",
	base: "main",
	number: 7,
	url: "https://github.com/Acme/Proj/pull/7",
	id: "PR_7",
	head: "a".repeat(40),
	since: "2026-11-01T12:00:00Z",
};
const ack = () => Response.json({ action: "started", threadId: "t1" });

/** Alerts kept in `state`, answered by `answers` in turn and then acknowledged. */
function setup(state = tempDir(), answers: (() => Response | Promise<Response>)[] = []) {
	const posted: Alert[] = [];
	const warnings: string[] = [];
	const checks: QueueAlertCheck[] = [];
	const clock = { now: 0 };
	const live = { due: async () => true };
	const alerts = new Alerts(TARGET, state, {
		now: () => clock.now,
		warn: (line) => warnings.push(line),
		fetch: (async (_input, init) => {
			posted.push(JSON.parse(String(init?.body)));
			return (answers.shift() ?? ack)();
		}) as typeof fetch,
		stillDue: (check) => {
			checks.push(check);
			return live.due();
		},
	});
	/** Pass `ms`, then make each delivery that is due. */
	const pass = async (ms: number) => {
		clock.now += ms;
		alerts.flush();
		await alerts.settled();
	};
	return { alerts, posted, warnings, checks, clock, live, pass, state };
}

test("a drop is posted once per head and reason, across restarts, in the receiver's shape", async () => {
	const { alerts, posted, pass, state } = setup();
	alerts.drop(PULL, "failed_checks", "Handed back.", "log tail");
	alerts.drop(PULL, "failed_checks", "Handed back again.");
	await pass(QUEUE_GRACE);
	expect(posted).toEqual([
		{
			source: "queue",
			key: "queue:acme/proj:7",
			title: "Acme/Proj#7 dropped from the merge queue: failed_checks",
			repo: "Acme/Proj",
			body: `The merge queue on main dropped ${PULL.url} at ${PULL.head} (failed_checks).\n\nHanded back.\n\nlog tail`,
			url: PULL.url,
			ref: "main",
			event: "failed_checks",
		},
	]);
	const restarted = setup(state);
	restarted.alerts.drop(PULL, "failed_checks", "Handed back.");
	await restarted.pass(QUEUE_GRACE);
	expect(restarted.posted).toEqual([]);
	// Another reason, or a new head, is another failure; a person's removal or a missing review is none to fix.
	restarted.alerts.drop(PULL, "merge_conflict", "Conflicts.");
	restarted.alerts.drop({ ...PULL, head: "b".repeat(40) }, "failed_checks", "Again.");
	restarted.alerts.drop(PULL, "manual", "Removed.");
	restarted.alerts.drop(PULL, "unreviewed", "Unreviewed.");
	await restarted.pass(QUEUE_GRACE);
	expect(restarted.posted.map(({ event }) => event)).toEqual(["merge_conflict", "failed_checks"]);
});

test("a refused, failed, or unacknowledged delivery is retried with backoff, after a restart too, then given up", async () => {
	const unreachable = () => Promise.reject(new Error("connection refused"));
	const { alerts, posted, warnings, clock, pass, state } = setup(undefined, [
		() => new Response(null, { status: 503 }),
		() => new Response("<html>Sign in</html>"),
	]);
	alerts.drop(PULL, "caused_by", "Malformed.");
	await pass(QUEUE_GRACE);
	await pass(30_000);
	expect(posted).toHaveLength(1);
	await pass(30_000);
	expect(posted).toHaveLength(2);
	expect(warnings[0]).toContain("will retry the alert queue:acme/proj:7 after attempt 1: HTTP 503");
	expect(warnings[1]).toContain("no {action, threadId} acknowledgement");
	const restarted = setup(state, Array(5).fill(unreachable));
	for (let minutes = 0; minutes < 300; minutes++) {
		restarted.clock.now = clock.now + minutes * 60_000;
		restarted.alerts.flush();
		await restarted.alerts.settled();
	}
	expect(restarted.posted).toHaveLength(5);
	expect(restarted.warnings.at(-1)).toContain("gave up on the alert queue:acme/proj:7 after attempt 7");
	expect(readFileSync(join(state, "alerts.json"), "utf8")).not.toContain("pending");
});

test("a settled alert is forgotten after the watcher's reread window", async () => {
	const { alerts, pass, state } = setup();
	alerts.drop(PULL, "caused_by", "Malformed.");
	await pass(QUEUE_GRACE);
	await pass(15 * 24 * 60 * 60_000);
	alerts.drop({ ...PULL, number: 8 }, "caused_by", "Malformed.");
	await pass(QUEUE_GRACE);
	expect(Object.keys(JSON.parse(readFileSync(join(state, "alerts.json"), "utf8")))).toEqual([
		JSON.stringify(["Acme/Proj", 8, PULL.head, "caused_by"]),
	]);
});

test("a drop waits out its grace, while a red suite and a landing check send at once and unguarded", async () => {
	const { alerts, posted, checks, pass } = setup();
	const alert = { key: "k", title: "t", repo: "Acme/Proj", body: "b", url: PULL.url, ref: "main", event: "push" };
	alerts.drop(PULL, "failed_checks", "Handed back.");
	alerts.raise(["red"], { ...alert, source: "red_suite" });
	alerts.raise(["landing"], { ...alert, source: "landing_check" });
	await alerts.settled();
	expect(posted.map(({ source }) => source)).toEqual(["red_suite", "landing_check"]);
	await pass(QUEUE_GRACE - 1);
	expect(posted).toHaveLength(2);
	expect(checks).toEqual([]);
	await pass(1);
	expect(posted.map(({ source }) => source)).toEqual(["red_suite", "landing_check", "queue"]);
	expect(checks).toEqual([{ id: PULL.id, head: PULL.head, since: PULL.since }]);
});

test("a drop resolved during its grace is cancelled after a restart too, and a later drop at its head alerts", async () => {
	const first = setup();
	const repairHead = "b".repeat(40);
	first.alerts.drop({ ...PULL, repairHead }, "failed_checks", "Handed back.");
	const { alerts, posted, warnings, checks, live, pass, state } = setup(first.state);
	live.due = async () => false;
	await pass(QUEUE_GRACE);
	expect(checks).toEqual([{ id: PULL.id, head: PULL.head, repairHead, since: PULL.since }]);
	expect(posted).toEqual([]);
	expect(warnings).toEqual([expect.stringContaining("cancelled the alert queue:acme/proj:7 (failed_checks)")]);
	expect(JSON.parse(readFileSync(join(state, "alerts.json"), "utf8"))).toEqual({});
	live.due = async () => true;
	alerts.drop(PULL, "failed_checks", "Handed back again.");
	await pass(QUEUE_GRACE);
	expect(posted).toHaveLength(1);
});

test("a second drop at the same head replaces the one still waiting, even while that one is being cancelled", async () => {
	const { alerts, posted, checks, live, pass } = setup();
	alerts.drop(PULL, "failed_checks", "First.");
	const again = { ...PULL, since: "2026-11-01T12:04:00Z" };
	await pass(QUEUE_GRACE - 1);
	alerts.drop(again, "failed_checks", "Second.");
	await pass(1);
	expect(checks).toEqual([]);
	const third = { ...PULL, since: "2026-11-01T12:09:00Z" };
	live.due = async () => {
		alerts.drop(third, "failed_checks", "Third.");
		return false;
	};
	await pass(QUEUE_GRACE - 1);
	expect(posted).toEqual([]);
	live.due = async () => true;
	await pass(QUEUE_GRACE);
	expect(checks.map(({ since }) => since)).toEqual([again.since, third.since]);
	expect(posted.map(({ body }) => body.split("\n\n")[1])).toEqual(["Third."]);
});

test("a retry is cancelled once its pull request resolves", async () => {
	const { alerts, posted, live, pass } = setup(undefined, [() => new Response(null, { status: 429 })]);
	alerts.drop(PULL, "merge_conflict", "Conflicts.");
	await pass(QUEUE_GRACE);
	expect(posted).toHaveLength(1);
	live.due = async () => false;
	for (let minutes = 0; minutes < 120; minutes++) await pass(60_000);
	expect(posted).toHaveLength(1);
});

test("a drop whose pull request cannot be read is retried with backoff, never sent unchecked, then given up", async () => {
	const failing = async () => {
		throw new Error("HTTP 502");
	};
	const { alerts, posted, warnings, checks, live, pass } = setup();
	live.due = failing;
	alerts.drop(PULL, "failed_checks", "Handed back.");
	await pass(QUEUE_GRACE);
	await pass(30_000);
	expect(checks).toHaveLength(1);
	expect(warnings).toEqual([
		expect.stringContaining("will retry the alert queue:acme/proj:7 after attempt 1: HTTP 502"),
	]);
	live.due = async () => true;
	await pass(30_000);
	expect(posted).toHaveLength(1);
	live.due = failing;
	alerts.drop({ ...PULL, number: 8 }, "failed_checks", "Handed back.");
	for (let minutes = 0; minutes < 300; minutes++) await pass(60_000);
	expect(posted).toHaveLength(1);
	expect(warnings.at(-1)).toContain("gave up on the alert queue:acme/proj:8 after attempt 7");
});

test("a body keeps its text and the end of its log within the receiver's room, with no token", () => {
	const token = `ghs_${"x".repeat(36)}`;
	const body = alertBody("Handed back.", `${"a".repeat(20_000)}\n${token} end\n`);
	expect(body).toHaveLength(16 * 1024);
	expect(body).toStartWith("Handed back.\n\na");
	expect(body).toEndWith("[redacted token] end");
});

test("a body gives each job an equal share of its room, keeping every title and error", () => {
	const jobs = [1, 2, 3].map((id) => ({
		title: `== job ${id} ${"n".repeat(id === 3 ? 20_000 : 0)}`,
		log: `${"a".repeat(20_000)}\nerror ${id}`,
	}));
	const body = alertBody("Handed back.", jobs);
	expect(body.length).toBeLessThanOrEqual(16 * 1024);
	expect(body.length).toBeGreaterThan(16 * 1024 - 10);
	expect(body).toStartWith("Handed back.\n\n== job 1 \na");
	for (const { title, log } of jobs) {
		expect(body).toContain(title.slice(0, 9));
		expect(body).toContain(log.slice(-7));
	}
	expect(alertBody("Handed back.", [{ title: "== job", log: "" }])).toBe("Handed back.\n\n== job");
	expect(alertBody("t".repeat(20_000), jobs)).toBe("t".repeat(16 * 1024));
});

test("the target needs a secure URL and a token from the environment or the systemd credential", () => {
	const url = "https://alerts.example/alerts";
	expect(alertTarget(url, { QUEST_ALERT_TOKEN: " env " })).toEqual({ url, token: "env" });
	const credentials = tempDir();
	expect(() => alertTarget(url, { CREDENTIALS_DIRECTORY: credentials })).toThrow("needs QUEST_ALERT_TOKEN");
	writeFileSync(join(credentials, "alert-token"), "file\n");
	expect(alertTarget(url, { CREDENTIALS_DIRECTORY: credentials })).toEqual({ url, token: "file" });
	const env = { QUEST_ALERT_TOKEN: "env" };
	expect(alertTarget("http://127.0.0.1:8343/alerts", env).token).toBe("env");
	expect(() => alertTarget("http://alerts.example/alerts", env)).toThrow("not an HTTPS URL");
	expect(() => alertTarget("https://user:pass@alerts.example/alerts", env)).toThrow("must not carry credentials");
	expect(() => alertTarget("alerts", env)).toThrow("not a URL");
});

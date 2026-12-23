// The webhook alerts `quest-land --alert-url` posts.
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { type Alert, Alerts, alertBody, alertTarget } from "../src/land-alerts";

const TARGET = { url: "https://alerts.example/alerts", token: "secret" };
const PULL = {
	repository: "Acme/Proj",
	base: "main",
	number: 7,
	url: "https://github.com/Acme/Proj/pull/7",
	head: "a".repeat(40),
};
const ack = () => Response.json({ action: "started", threadId: "t1" });

/** Alerts kept in `state`, answered by `answers` in turn and then acknowledged. */
function setup(state = tempDir(), answers: (() => Response | Promise<Response>)[] = []) {
	const posted: Alert[] = [];
	const warnings: string[] = [];
	const clock = { now: 0 };
	const alerts = new Alerts(TARGET, state, {
		now: () => clock.now,
		warn: (line) => warnings.push(line),
		fetch: (async (_input, init) => {
			posted.push(JSON.parse(String(init?.body)));
			return (answers.shift() ?? ack)();
		}) as typeof fetch,
	});
	return { alerts, posted, warnings, clock, state };
}

test("a drop is posted once per head and reason, across restarts, in the receiver's shape", async () => {
	const { alerts, posted, state } = setup();
	alerts.drop(PULL, "failed_checks", "Handed back.", "log tail");
	alerts.drop(PULL, "failed_checks", "Handed back again.");
	await alerts.settled();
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
	restarted.alerts.flush();
	await restarted.alerts.settled();
	expect(restarted.posted).toEqual([]);
	// Another reason, or a new head, is another failure; a person's removal or a missing review is none to fix.
	restarted.alerts.drop(PULL, "merge_conflict", "Conflicts.");
	restarted.alerts.drop({ ...PULL, head: "b".repeat(40) }, "failed_checks", "Again.");
	restarted.alerts.drop(PULL, "manual", "Removed.");
	restarted.alerts.drop(PULL, "unreviewed", "Unreviewed.");
	await restarted.alerts.settled();
	expect(restarted.posted.map(({ event }) => event)).toEqual(["merge_conflict", "failed_checks"]);
});

test("a refused, failed, or unacknowledged delivery is retried with backoff, after a restart too, then given up", async () => {
	const unreachable = () => Promise.reject(new Error("connection refused"));
	const { alerts, posted, warnings, clock, state } = setup(undefined, [
		() => new Response(null, { status: 503 }),
		() => new Response("<html>Sign in</html>"),
	]);
	const tick = async (minutes: number) => {
		clock.now += minutes * 60_000;
		alerts.flush();
		await alerts.settled();
	};
	alerts.drop(PULL, "caused_by", "Malformed.");
	await alerts.settled();
	await tick(0.5);
	expect(posted).toHaveLength(1);
	await tick(0.5);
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
	const { alerts, clock, state } = setup();
	alerts.drop(PULL, "caused_by", "Malformed.");
	await alerts.settled();
	clock.now = 15 * 24 * 60 * 60_000;
	alerts.flush();
	alerts.drop({ ...PULL, number: 8 }, "caused_by", "Malformed.");
	await alerts.settled();
	expect(Object.keys(JSON.parse(readFileSync(join(state, "alerts.json"), "utf8")))).toEqual([
		JSON.stringify(["Acme/Proj", 8, PULL.head, "caused_by"]),
	]);
});

test("a body keeps its text and the end of its log within the receiver's room, with no token", () => {
	const token = `ghs_${"x".repeat(36)}`;
	const body = alertBody("Handed back.", `${"a".repeat(20_000)}\n${token} end\n`);
	expect(body).toHaveLength(16 * 1024);
	expect(body).toStartWith("Handed back.\n\na");
	expect(body).toEndWith("[redacted token] end");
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

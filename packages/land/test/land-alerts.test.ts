// The webhook alerts `quest-land --alert-url` posts.
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { type Alert, Alerts, alertBody, alertTarget } from "../src/land-alerts";

const TARGET = { url: "https://alerts.example/alerts", token: "secret" };
const HEAD = "a".repeat(40);
const STUCK: Alert = {
	source: "queue",
	key: "queue:acme/proj:7",
	title: "Acme/Proj#7: GitHub refused to restore topic",
	repo: "Acme/Proj",
	body: "Restore it.",
	url: "https://github.com/Acme/Proj/pull/7",
	ref: "main",
	event: "restore_refused",
	candidate_sha: HEAD,
};
const ID = ["Acme/Proj", 7, HEAD, "restore_refused"];
const ack = () => Response.json({ action: "started", threadId: "t1" });

/** Alerts kept in `state`, answered by `answers` in turn and then acknowledged. */
function setup(state = tempDir(), answers: (() => Response | Promise<Response>)[] = []) {
	const posted: Alert[] = [];
	const headers: Headers[] = [];
	const warnings: string[] = [];
	const clock = { now: 0 };
	const alerts = new Alerts(TARGET, state, {
		now: () => clock.now,
		warn: (line) => warnings.push(line),
		fetch: (async (_input, init) => {
			headers.push(new Headers(init?.headers));
			posted.push(JSON.parse(String(init?.body)));
			return (answers.shift() ?? ack)();
		}) as typeof fetch,
	});
	/** Pass `ms`, then make each delivery that is due. */
	const pass = async (ms: number) => {
		clock.now += ms;
		alerts.flush();
		await alerts.settled();
	};
	return { alerts, posted, headers, warnings, clock, pass, state };
}

test("an alert is posted at once, and only once per identity, across restarts", async () => {
	const { alerts, posted, headers, state } = setup();
	alerts.raise(ID, STUCK);
	alerts.raise(ID, { ...STUCK, body: "Again." });
	await alerts.settled();
	expect(posted).toEqual([STUCK]);
	expect(headers.map((sent) => sent.get("authorization"))).toEqual(["Bearer secret"]);
	const restarted = setup(state);
	restarted.alerts.raise(ID, STUCK);
	await restarted.pass(0);
	expect(restarted.posted).toEqual([]);
	// Another stuck head is another failure.
	const next = { ...STUCK, candidate_sha: "b".repeat(40) };
	restarted.alerts.raise(["Acme/Proj", 7, next.candidate_sha, "restore_refused"], next);
	await restarted.alerts.settled();
	expect(restarted.posted).toEqual([next]);
});

test("a refused, failed, or unacknowledged delivery is retried with backoff, after a restart too, then given up", async () => {
	const unreachable = () => Promise.reject(new Error("connection refused"));
	const { alerts, posted, warnings, clock, pass, state } = setup(undefined, [
		() => new Response(null, { status: 503 }),
		() => new Response("<html>Sign in</html>"),
	]);
	alerts.raise(ID, STUCK);
	await alerts.settled();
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
	// What was left in `alerts.json` is sent whole.
	expect(restarted.posted).toEqual(Array(5).fill(STUCK));
	expect(restarted.warnings.at(-1)).toContain("gave up on the alert queue:acme/proj:7 after attempt 7");
	expect(readFileSync(join(state, "alerts.json"), "utf8")).not.toContain("pending");
});

test("a settled alert is forgotten after two weeks", async () => {
	const { alerts, pass, state } = setup();
	alerts.raise(ID, STUCK);
	await alerts.settled();
	await pass(15 * 24 * 60 * 60_000);
	alerts.raise(["other"], STUCK);
	await alerts.settled();
	expect(Object.keys(JSON.parse(readFileSync(join(state, "alerts.json"), "utf8")))).toEqual([
		JSON.stringify(["other"]),
	]);
});

test("a body keeps the receiver's room, with no token", () => {
	const token = `ghs_${"x".repeat(36)}`;
	expect(alertBody(`Refused ${token}.`)).toBe("Refused [redacted token].");
	expect(alertBody("t".repeat(20_000))).toBe("t".repeat(16 * 1024));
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

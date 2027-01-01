import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { type Alert, deliver, describe, failureTail, forward } from "./ci-alert";
import { type Api, HttpError } from "./nightly/github";

const RUN = {
	id: 7,
	workflow_id: 3,
	name: "Nightly for #12",
	event: "schedule",
	conclusion: "timed_out",
	head_branch: "main",
	head_sha: "c0ffee",
	html_url: "https://github.com/Org/Repo/actions/runs/7",
	repository: { full_name: "Org/Repo" },
	head_repository: { full_name: "Org/Repo" } as { full_name: string } | null,
	triggering_actor: { login: "octocat" },
};
/** A protected branch, whose tip is ahead of every run's commit unless `LANDED` is replaced. */
const branch = (isProtected = true) => ({ protected: isProtected, commit: { sha: "beef" } });
const COMPARE = "compare/c0ffee...beef";
const LANDED: Record<string, unknown> = {
	"branches/main": branch(),
	"branches/stable": branch(),
	[COMPARE]: { status: "ahead" },
};
/** GitHub with `run`, and `routes` by path without its paging. Anything else is a 404. */
const github =
	(run: Partial<typeof RUN> = {}, routes: Record<string, unknown> = {}): Api =>
	async (path) => {
		if (path === "actions/runs/7") return { ...RUN, ...run };
		if (path === "actions/workflows/3") return { name: "Nightly" };
		const { pathname, searchParams } = new URL(path, "https://api.github.com/");
		const found = { ...LANDED, ...routes }[pathname.slice(1)];
		if (found === undefined) throw new HttpError(404, path);
		if (found instanceof Error) throw found;
		const page = <T>(items: T[]) => {
			const size = Number(searchParams.get("per_page"));
			return items.slice((Number(searchParams.get("page")) - 1) * size).slice(0, size);
		};
		if (Array.isArray(found)) return page(found);
		return "jobs" in (found as object) ? { jobs: page((found as { jobs: unknown[] }).jobs) } : found;
	};
const ALERT: Alert = { ...(await describe(github(), "7"))!.alert, body: "boom" };

test("an alert names the workflow, not the run, and lowercases only the key's repository", () => {
	expect(ALERT).toEqual({
		source: "ci",
		key: "ci:org/repo:Nightly:main",
		title: "Nightly timed out on Org/Repo main",
		repo: "Org/Repo",
		workflow: "Nightly",
		conclusion: "timed_out",
		ref: "main",
		event: "schedule",
		actor: "octocat",
		url: RUN.html_url,
		body: "boom",
	});
});

test("runs whose code had not landed are refused", async () => {
	const fork = { full_name: "evil/Repo" };
	const refused: [Partial<typeof RUN>, string][] = [
		[{ event: "pull_request", head_repository: fork }, "event is pull_request"],
		[{ event: "pull_request_target" }, "event is pull_request_target"],
		[{ event: "pull_request" }, "event is pull_request"],
		// An outsider's comment runs the default branch's own code.
		[{ event: "issue_comment" }, "event is issue_comment"],
		// A fork's branch named main under any other event.
		[{ event: "workflow_run", head_repository: fork }, "head repository is evil/Repo"],
		[{ head_repository: null }, "head repository is gone"],
		[{ event: "push", head_branch: "quest-queue/main/candidate" }, "is not a protected main"],
		[{ event: "push", head_branch: null as unknown as string }, "is not a protected main"],
	];
	for (const [run, reason] of refused) await expect(describe(github(run), "7")).rejects.toThrow(reason);
	await expect(describe(github(), "7/../8")).rejects.toThrow("Invalid run id");
	expect((await describe(github({ head_branch: "stable" }), "7"))?.alert.ref).toBe("stable");
});

test("only failures alert, so a rerun that is going or passed sends nothing", async () => {
	for (const conclusion of [null, "success", "skipped"])
		expect(await describe(github({ conclusion } as Partial<typeof RUN>), "7")).toBeNull();
	for (const conclusion of ["failure", "startup_failure"])
		expect((await describe(github({ conclusion }), "7"))?.alert.conclusion).toBe(conclusion);
});

test("a cancelled run alerts as timed out only when a job hit its time limit, or when GitHub cannot say", async () => {
	const TIMEOUT = { message: "The job has exceeded the maximum execution time of 6h0m0s" };
	const NOISE = { message: "The operation was canceled." };
	// The limit is on the second page of both listings.
	const jobs = [
		...Array.from({ length: 100 }, () => ({ id: 1, conclusion: "success" })),
		{ id: 2, conclusion: "cancelled" },
	];
	const run = { conclusion: "cancelled" };
	const conclude = async (routes: Record<string, unknown>) =>
		(await describe(github(run, routes), "7"))?.alert.conclusion;
	const listed = { "actions/runs/7/jobs": { jobs } };
	const annotations = "check-runs/2/annotations";
	expect(await conclude({ ...listed, [annotations]: [...Array(100).fill(NOISE), TIMEOUT] })).toBe("timed_out");
	expect(await conclude({ ...listed, [annotations]: [NOISE, { message: null }] })).toBeUndefined();
	expect(await conclude({ "actions/runs/7/jobs": { jobs: [] } })).toBeUndefined();
	expect(await conclude({ ...listed, [annotations]: new HttpError(403, annotations) })).toBe("timed_out");
	expect(await conclude({ "actions/runs/7/jobs": new HttpError(502, "jobs") })).toBe("timed_out");
});

async function* from(lines: string[]) {
	yield* lines;
}

test("the log tail ends at the failure, stays within 16 KiB, and holds no control characters", async () => {
	const cleanup = Array.from({ length: 5000 }, (_, i) => `cleanup ${i}`);
	expect(await failureTail(from(["\x1b[31mred\x1b[0m\r", "##[error]exit 1", ...cleanup]))).toBe("red\n##[error]exit 1");
	expect(await failureTail(from(["a", "b"]))).toBe("a\nb");
	expect(await failureTail(from([`token ghs_\x1b[1m${"a".repeat(36)}`]))).toBe("token [redacted token]");
	const long = await failureTail(from([...cleanup, "##[error]exit 1"]));
	expect(long.endsWith("cleanup 4999\n##[error]exit 1")).toBe(true);
	expect(Buffer.byteLength(long)).toBeLessThanOrEqual(16384);
	expect(Buffer.byteLength(long)).toBeGreaterThan(16000);
	// One line past the limit, cut inside a three-byte character.
	expect(await failureTail(from(["€".repeat(9000)]))).toBe("€".repeat(5461));
});

const servers: Server[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
});

type Reply = { status: number; body?: string; location?: string } | "hang";
/** A receiver at /alerts and a webhook at /discord, recording every request. */
async function serve(receiver: Reply, discord: number | "hang" = 204) {
	const seen: { url: string; auth?: string; body: Record<string, unknown> }[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => {
			seen.push({ url: request.url!, auth: request.headers.authorization, body: body ? JSON.parse(body) : {} });
			const reply = request.url === "/discord" ? discord : receiver;
			if (reply === "hang") return;
			if (typeof reply === "number") return response.writeHead(reply).end();
			response.writeHead(reply.status, reply.location ? { location: reply.location } : {});
			response.end(reply.body);
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { seen, targets: { alertUrl: `${origin}/alerts`, token: "secret", webhook: `${origin}/discord` } };
}
const ACK = JSON.stringify({ action: "started", threadId: "t1" });

test("an acknowledged alert is sent once with the token and never reaches Discord", async () => {
	for (const status of [200, 201]) {
		const { seen, targets } = await serve({ status, body: ACK });
		expect(await deliver(ALERT, targets)).toBeUndefined();
		expect(seen).toEqual([{ url: "/alerts", auth: "Bearer secret", body: { ...ALERT } }]);
	}
});

test("anything but an acknowledgement falls back to Discord, without the log or the token", async () => {
	const replies: [Reply, string][] = [
		[{ status: 503, body: ACK }, "HTTP 503"],
		[{ status: 202, body: ACK }, "HTTP 202"],
		[{ status: 200, body: "<html>" }, "JSON"],
		[{ status: 200, body: "null" }, "no {action, threadId}"],
		[{ status: 200, body: '{"action":"started"}' }, "no {action, threadId}"],
		[{ status: 307, location: "/elsewhere" }, "HTTP 307"],
		["hang", "timed out"],
	];
	for (const [reply, reason] of replies) {
		const { seen, targets } = await serve(reply);
		expect(await deliver(ALERT, targets, reply === "hang" ? { receiverTimeout: 100 } : {})).toContain(reason);
		expect(seen.map(({ url, auth }) => [url, auth])).toEqual([
			["/alerts", "Bearer secret"],
			["/discord", undefined],
		]);
		expect(seen[1].body).toMatchObject({ embeds: [{ title: ALERT.title, url: ALERT.url }] });
		expect(JSON.stringify(seen[1].body)).not.toContain("boom");
	}
});

test("a slow Discord webhook times out on its own deadline", async () => {
	const { targets } = await serve({ status: 503 }, "hang");
	await expect(deliver(ALERT, targets, { fallbackTimeout: 100 })).rejects.toThrow("timed out");
});

test("a receiver without HTTPS is never sent the token", async () => {
	const { seen, targets } = await serve({ status: 200, body: ACK });
	expect(await deliver(ALERT, { ...targets, alertUrl: "http://alerts.example/alerts" })).toContain("not an HTTPS URL");
	expect(seen.map(({ url }) => url)).toEqual(["/discord"]);
});

test("a missing token skips the receiver, and an alert nobody took fails the job", async () => {
	const { seen, targets } = await serve({ status: 200, body: ACK });
	expect(await deliver(ALERT, { ...targets, token: "" })).toBe("ALERT_TOKEN is not set");
	expect(seen.map(({ url }) => url)).toEqual(["/discord"]);
	await expect(deliver(ALERT, { ...targets, token: "", webhook: "" })).rejects.toThrow("DISCORD_WEBHOOK is not set");
	const down = await serve({ status: 503 }, 500);
	await expect(deliver(ALERT, down.targets)).rejects.toThrow("Discord answered HTTP 500");
});

test("a release branch reaches the receiver only while protected", async () => {
	const run = { event: "push", head_branch: "release" };
	const { seen, targets } = await serve({ status: 200, body: ACK });
	const sent = await forward(github(run, { "branches/release": branch() }), "7", targets, async () => "log");
	expect(sent).toBe("Sent ci:org/repo:Nightly:release to the receiver");
	expect(seen).toMatchObject([{ url: "/alerts", body: { ref: "release", body: "log" } }]);
	for (const routes of [{ "branches/release": branch(false) }, {}])
		await expect(describe(github(run, routes), "7")).rejects.toThrow("release is not a protected main");
	const outage = github(run, { "branches/release": new HttpError(502, "branches/release") });
	await expect(describe(outage, "7")).rejects.toThrow("HTTP 502");
});

test("a run of a deleted or moved tag named like a landing branch is refused", async () => {
	for (const head_branch of ["main", "stable", "release"]) {
		const run = { event: "push", head_branch };
		const moved = { [`git/ref/tags/${head_branch}`]: { object: { type: "commit", sha: "dead" } } };
		const branches = { "branches/release": branch() };
		for (const tag of [{}, moved]) {
			// Commits off the branch, or of an unrelated history.
			for (const compared of [{ status: "diverged" }, { status: "behind" }, new HttpError(404, COMPARE)]) {
				const request = github(run, { ...branches, ...tag, [COMPARE]: compared });
				await expect(describe(request, "7")).rejects.toThrow(`${head_branch} is not a protected main`);
			}
			for (const status of ["ahead", "identical"]) {
				const request = github(run, { ...branches, ...tag, [COMPARE]: { status } });
				expect((await describe(request, "7"))?.landed).toBe(true);
			}
		}
	}
	const unprotected = github({}, { "branches/main": branch(false) });
	await expect(describe(unprotected, "7")).rejects.toThrow("main is not a protected main");
	const outage = github({}, { [COMPARE]: new HttpError(502, COMPARE) });
	await expect(describe(outage, "7")).rejects.toThrow("HTTP 502");
});

test("a tag's run goes only to Discord, and its log is never read", async () => {
	const run = { event: "push", head_branch: "cli/v1.0" };
	const tag = "git/ref/tags/cli/v1.0";
	const commit = (sha: string) => ({ object: { type: "commit", sha } });
	const annotated = { [tag]: { object: { type: "tag", sha: "a1" } } };
	const readLog = () => Promise.reject(new Error("read the log"));
	for (const routes of [{ [tag]: commit("c0ffee") }, { ...annotated, "git/tags/a1": commit("c0ffee") }]) {
		const { seen, targets } = await serve({ status: 200, body: ACK });
		await forward(github(run, routes), "7", targets, readLog);
		expect(seen.map(({ url }) => url)).toEqual(["/discord"]);
		expect(seen[0].body).toMatchObject({
			embeds: [{ title: "Nightly timed out on Org/Repo cli/v1.0", url: RUN.html_url }],
		});
		const silent = forward(github(run, routes), "7", { ...targets, webhook: "" }, readLog);
		await expect(silent).rejects.toThrow("DISCORD_WEBHOOK is not set");
	}
	// A tag named like a landed branch.
	for (const head_branch of ["main", "release"]) {
		const routes = { "branches/release": branch(), [`git/ref/tags/${head_branch}`]: commit("c0ffee") };
		expect((await describe(github({ ...run, head_branch }, routes), "7"))?.landed).toBe(false);
	}
	// A tag moved since, and a branch that is no tag.
	for (const routes of [{ [tag]: commit("dead") }, { ...annotated, "git/tags/a1": commit("dead") }, {}])
		await expect(describe(github(run, routes), "7")).rejects.toThrow("cli/v1.0 is not a protected main");
});

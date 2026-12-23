import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { type Alert, deliver, describe, failureTail } from "./ci-alert";
import type { Api } from "./nightly/github";

const RUN = {
	id: 7,
	workflow_id: 3,
	name: "Nightly for #12",
	event: "schedule",
	conclusion: "timed_out",
	head_branch: "main",
	html_url: "https://github.com/Org/Repo/actions/runs/7",
	repository: { full_name: "Org/Repo" },
	head_repository: { full_name: "Org/Repo" } as { full_name: string } | null,
	triggering_actor: { login: "octocat" },
};
const github =
	(run: Partial<typeof RUN> = {}): Api =>
	async (path) => {
		if (path === "actions/runs/7") return { ...RUN, ...run };
		if (path === "actions/workflows/3") return { name: "Nightly" };
		throw new Error(path);
	};
const ALERT: Alert = { ...(await describe(github(), "7"))!, body: "boom" };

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
		[{ event: "push", head_branch: "quest-queue/main/candidate" }, "is not main or stable"],
	];
	for (const [run, reason] of refused) await expect(describe(github(run), "7")).rejects.toThrow(reason);
	await expect(describe(github(), "7/../8")).rejects.toThrow("Invalid run id");
	expect((await describe(github({ head_branch: "stable" }), "7"))?.ref).toBe("stable");
});

test("only failures alert, so a rerun that is going or passed sends nothing", async () => {
	for (const conclusion of [null, "success", "cancelled", "skipped"])
		expect(await describe(github({ conclusion } as Partial<typeof RUN>), "7")).toBeNull();
	for (const conclusion of ["failure", "startup_failure"])
		expect((await describe(github({ conclusion }), "7"))?.conclusion).toBe(conclusion);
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
async function serve(receiver: Reply, discord = 204) {
	const seen: { url: string; auth?: string; body: Record<string, unknown> }[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => {
			seen.push({ url: request.url!, auth: request.headers.authorization, body: body ? JSON.parse(body) : {} });
			if (request.url === "/discord") return response.writeHead(discord).end();
			if (receiver === "hang") return;
			response.writeHead(receiver.status, receiver.location ? { location: receiver.location } : {});
			response.end(receiver.body);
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
		expect(await deliver(ALERT, targets, reply === "hang" ? 100 : undefined)).toContain(reason);
		expect(seen.map(({ url, auth }) => [url, auth])).toEqual([
			["/alerts", "Bearer secret"],
			["/discord", undefined],
		]);
		expect(seen[1].body).toMatchObject({ embeds: [{ title: ALERT.title, url: ALERT.url }] });
		expect(JSON.stringify(seen[1].body)).not.toContain("boom");
	}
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

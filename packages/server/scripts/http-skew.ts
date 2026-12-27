// Exercise the receiving tree's real dispatcher, with only ClickHouse and GitHub replaced. In particular a route's
// authorization, admission, refusal status and response must come from the same code that runs in production.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { routes } from "../src/main";

import { PAYLOADS_DIR, type Wire } from "./skew";

export interface Probe {
	path: string;
	token: string;
	body?: unknown;
	status: number;
	writer?: boolean;
	trusted?: boolean;
	read?: (value: unknown) => void;
}

type Dispatch = (config: Parameters<typeof routes>[0]) => Pick<ReturnType<typeof routes>, "fetch">;
const digest = (token: string) => createHash("sha256").update(token).digest();
const sender = { person: "ada", githubId: 1, host: "desk" };

// A populated lookup makes the server exercise nested writers, attempts, seats and findings, including handBack and
// ordered. The sender's own response parser checks the result. All inserts and unrelated reads return no rows.
async function clickhouse(request: Request) {
	const sql = new URL(request.url).searchParams.get("query") ?? (await request.text());
	const pull = { repository_id: 7, number: 7 };
	if (sql.includes("FROM v_repositories"))
		return Response.json({ name: "kixel-ai/quest", repository_id: 7, installation: 1 });
	if (sql.includes("FROM v_hold_owners"))
		return Response.json({
			...pull,
			key: "LE_1",
			harness: "codex",
			session: "s",
			person: "ada",
			host: "desk",
			gone: "2030-01-01T00:00:00Z",
		});
	if (sql.includes("FROM v_writer_spend"))
		return Response.json({ ...pull, arm: "A", cohort: "c", model: "m", cost: 1.5 });
	if (sql.includes("FROM verified_review_runs FINAL")) {
		if (sql.includes("FROM lookups"))
			return Response.json({
				lookup: 0,
				number: 7,
				head: "a".repeat(40),
				status: "SC_1",
				list: "[]",
				covered: [],
				recorded: true,
			});
		return Response.json({
			...pull,
			level: "M",
			outcome: "findings open",
			disputes: "[]",
			review_order: 1,
			seats: [
				{
					seat: "pick",
					harness: "codex",
					session: "s",
					round: 1,
					score: 6,
					open_findings: [1],
					open_high_findings: [],
				},
			],
		});
	}
	return new Response("");
}

export async function checkRequests(probes: Iterable<Probe>, now: number, dispatch: Dispatch): Promise<string[]> {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: clickhouse });
	const db = { url: server.url.href, user: "test", password: "" };
	const problems: string[] = [];
	try {
		for (const { path, body, token, status, read, writer = true, trusted = false } of probes) {
			const { fetch } = dispatch({
				query: { readonly: db, tokens: [digest("query")] },
				ingest: {
					db,
					now: () => now,
					tokens: [{ digest: digest("ingest"), sender }],
					brokerTokens: [{ digest: digest("broker"), sender, repositories: null }],
					taskCacheTokens: [digest("cache")],
					queueSenders: new Set(trusted ? ["ada@desk"] : []),
					canPush: async () => writer,
					readToken: async () => ({ token: "test", expiresAt: "2030-03-04T12:30:00.000Z" }),
					oidc: {
						owners: new Map([["kixel-ai", 1]]),
						verify: async () => ({
							repository: "kixel-ai/quest",
							owner: "kixel-ai",
							ownerId: 1,
							runId: 1,
							attempt: 1,
							sha: "1".padStart(40, "0"),
							event: "push",
							ref: "refs/heads/main",
						}),
					},
				},
			});
			const method = body === undefined ? "GET" : "POST";
			const send = (bearer: string) =>
				fetch(
					new Request(`http://localhost${path}`, {
						method,
						headers: {
							Authorization: `Bearer ${bearer}`,
							...(body === undefined ? {} : { "Content-Type": "application/json" }),
							...(token === "query" ? { "User-Agent": "quest" } : {}),
						},
						body: JSON.stringify(body),
					}),
				);
			try {
				const response = await send(token);
				if (response.status !== status)
					throw new Error(`expected HTTP ${status}, got ${response.status}: ${await response.text()}`);
				if (read && response.ok) read(await response.json());
				// Check separation of the dedicated credentials as well as the happy path.
				if (response.ok && token !== "job.test.signature") {
					for (const other of ["broker", "ingest", "cache", "query"]) {
						if (other === token) continue;
						const refused = await send(other);
						if (refused.status !== 401) throw new Error(`expected HTTP 401 for ${other} bearer, got ${refused.status}`);
					}
				}
			} catch (error) {
				problems.push(`${method} ${path} (${token}): ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	} finally {
		await server.stop(true);
	}
	return problems;
}

export async function httpSkew(senderRoot: string, sender: Wire, serverRoot: string): Promise<string[]> {
	const client = join(senderRoot, PAYLOADS_DIR, "http.ts");
	// Older releases lack a fixture. Load these requests inside the extracted workspace so all paths and response
	// parsers come from the release's own protocol package, including the pre-migration PR-state reader.
	if (!existsSync(client)) copyFileSync(join(import.meta.dir, "../test/wire/http.ts"), client);
	const source: { requests(payloads: Record<string, unknown[]>): Iterable<Probe> } = await import(
		pathToFileURL(client).href
	);
	const target: { routes: Dispatch } = await import(
		pathToFileURL(join(serverRoot, "packages/server/src/main.ts")).href
	);
	return checkRequests(source.requests(sender.payloads), sender.now, target.routes);
}

import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { readdirSync } from "node:fs";
import { INGEST, INGEST_PRICES, INGEST_REPOSITORIES } from "@kixel-ai/quest-protocol/ingest";
import { GITHUB_READ_TOKEN } from "@kixel-ai/quest-protocol/ingest/github-token";
import { PR_STATE } from "@kixel-ai/quest-protocol/pr-state";
import { TASK_CACHE_EVENTS_PATH } from "@kixel-ai/quest-protocol/task-cache";
import { pages } from "../dashboards/pages";
import { queries } from "../dashboards/queries";
import { routes } from "../src/main";
import { Refused } from "../src/oidc";
import { sharedClickHouse } from "./clickhouse";
import { admit } from "./seed";

const job = "job.test.signature";
const access = "access.test.signature";
const credentials = ["none", "query", "ingest", "broker", "cache", job, access, "signature"] as const;
type Credential = (typeof credentials)[number];
const digest = (token: string) => createHash("sha256").update(token).digest();
const sender = { person: "ada", githubId: 1, host: "desk" };
const repo = "org/repo";
const secret = "test-webhook";
const unexpected = (): never => {
	throw new Error("unexpected GitHub call");
};

test("the dispatcher enforces every route's credential and method, even on cached reads", async () => {
	const { db, reader } = await sharedClickHouse();
	await admit(db, repo);
	const server = routes({
		query: { readonly: reader, tokens: [digest("query")] },
		health: {
			expectedHosts: [],
			staleMinutes: 120,
			disabledStreams: ["queue_snapshots"],
			redelivery: () => ({ status: "unconfigured" }),
			signal: () => new AbortController().signal,
		},
		ingest: {
			db,
			now: Date.now,
			tokens: [{ digest: digest("ingest"), sender }],
			brokerTokens: [{ digest: digest("broker"), sender, repositories: null }],
			taskCacheTokens: [digest("cache")],
			canPush: async () => true,
			readToken: async () => ({ token: "test", expiresAt: "2030-03-04T12:30:00.000Z" }),
			oidc: {
				owners: new Map([["org", 1]]),
				verify: async (token) => {
					if (token !== job) throw new Refused("wrong issuer");
					return {
						repository: repo,
						owner: "org",
						ownerId: 1,
						runId: 1,
						attempt: 1,
						sha: "1".repeat(40),
						event: "push",
						ref: "refs/heads/main",
					};
				},
			},
		},
		verifyAccess: async (request) => (request.headers.get("Cf-Access-Jwt-Assertion") === access ? "ada" : null),
		webhook: {
			db,
			secret,
			owners: ["org"],
			admitted: unexpected,
			tagCommit: unexpected,
			onRef: unexpected,
			seed: unexpected,
			resolve: unexpected,
			culprits: unexpected,
			breakages: unexpected,
		},
	});
	// Supply each JWT at both entry points so the wrong issuer must be refused even in the right header.
	async function check(path: string, allowed: readonly Credential[], verb = "GET", success = 200) {
		for (const token of credentials) {
			for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
				const body = method === "POST" ? (path === "/api/query" ? "SELECT 1" : "{}") : undefined;
				const headers = new Headers();
				if (token === job || token === access) headers.set("Cf-Access-Jwt-Assertion", token);
				if (token === "signature") {
					headers.set("X-GitHub-Event", "ping");
					headers.set(
						"X-Hub-Signature-256",
						"sha256=" +
							createHmac("sha256", secret)
								.update(body ?? "")
								.digest("hex"),
					);
				} else if (token !== "none") headers.set("Authorization", `Bearer ${token}`);
				const response = await server.fetch(new Request(`http://server${path}`, { method, headers, body }));
				const validMethod = method === verb || (path === "/healthz" && method === "HEAD");
				// Assets and dashboard reads authenticate before disclosing the allowed method.
				const expected =
					allowed[0] === access && token !== access
						? 401
						: !validMethod
							? 405
							: allowed.includes(token)
								? success
								: 401;
				expect(response.status, `${method} ${path} with ${token}`).toBe(expected);
				await response.body?.cancel();
			}
		}
	}
	await check("/healthz", credentials);
	await check("/api/health", ["query"]);
	await check("/api/runaways", ["query"]);
	await check("/api/query", ["query"], "POST");
	await check("/webhooks/github", ["signature"], "POST", 204);
	await check(INGEST_PRICES, ["ingest"]);
	await check(INGEST_REPOSITORIES, ["ingest"]);
	await check(`${GITHUB_READ_TOKEN}?repository=${repo}`, ["broker"]);
	// An empty object reaches validation only after authorization. wire/http.ts covers successful writes.
	for (const { path } of Object.values(INGEST))
		await check(path, path === INGEST.ci.path ? ["ingest", job] : ["ingest"], "POST", 400);
	await check(PR_STATE.path, ["ingest"], "POST", 400);
	await check(TASK_CACHE_EVENTS_PATH, ["cache"], "POST", 400);
	for (const name of Object.keys(pages))
		await check(`/dashboard/${name}${name === "project" ? `?repo=${repo}` : ""}`, [access]);
	for (const name of Object.keys(queries)) await check(`/reports/${name}`, [access]);
	const scripts = readdirSync(new URL("../dashboards/ui/", import.meta.url)).filter((name) => name.endsWith(".js"));
	for (const asset of ["", "dashboard.css", "logo.svg", ...scripts]) await check(`/${asset}`, [access]);
});

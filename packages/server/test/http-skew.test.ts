import { expect, test } from "bun:test";
import { join } from "node:path";
import { checkRequests } from "../scripts/http-skew";
import { load } from "../scripts/skew";
import { routes } from "../src/main";
import { requests } from "./wire/http";

const head = await load(join(import.meta.dir, "../../.."));
const probes = [...requests(head.payloads)];
function check(change: (request: Request, response: Response) => Response | Promise<Response>) {
	return checkRequests(probes, head.now, (config) => {
		const server = routes(config);
		return { fetch: async (request) => change(request, await server.fetch(request)) };
	});
}

test("the handler accepts active senders, including CI OIDC, trusted queue and cache, and ignores unposted routes", async () => {
	expect(probes.some((p) => p.path === "/ingest/alerts")).toBe(false);
	expect(await checkRequests(probes, head.now, routes)).toEqual([]);
});

test("the old sender detects missing GETs, query tightening, changed bearer requirements and refusal statuses", async () => {
	const problems = await check((request, response) => {
		const { pathname, searchParams } = new URL(request.url);
		if (pathname === "/ingest/repositories") return new Response(null, { status: 404 });
		if (pathname === "/ingest/github-token" && searchParams.has("exhausted"))
			return new Response(null, { status: 400 });
		if (pathname === "/api/runaways" && response.ok) return new Response(null, { status: 401 });
		if (pathname === "/ingest/task-cache" && request.headers.get("authorization") === "Bearer ingest")
			return new Response(null, { status: 204 });
		if (pathname === "/ingest/pr-state" && response.status === 403) return new Response(null, { status: 404 });
		return response;
	});
	const failures = problems.join("\n");
	expect(failures).toContain("GET /ingest/repositories (ingest): expected HTTP 200, got 404");
	expect(failures).toMatch(/github-token.*expected HTTP 200, got 400/);
	expect(failures).toContain("GET /api/runaways (query): expected HTTP 200, got 401");
	expect(failures).toContain("POST /ingest/task-cache (cache): expected HTTP 401 for ingest bearer, got 204");
	expect(failures).toContain("POST /ingest/pr-state (ingest): expected HTTP 403, got 404");
});

test("the sender checks a populated PR-state response down to the attempt", async () => {
	const problems = await check(async (request, response) => {
		if (!request.url.endsWith("/ingest/pr-state") || !response.ok) return response;
		const value = (await response.json()) as { progress: { attempts: { ordered?: boolean; handBack?: boolean }[] }[] };
		for (const progress of value.progress) {
			const attempt = progress.attempts[0]!;
			expect(attempt.ordered).toBe(true);
			delete attempt.handBack;
		}
		return Response.json(value);
	});
	expect(problems).toHaveLength(2);
	for (const problem of problems) expect(problem).toContain("handBack");
});

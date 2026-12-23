// `quest advisories`: draft and triage advisories and their private forks' open PRs, read from a fake GitHub, with
// nothing written to the response cache or request log and nothing sent anywhere else.
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Output } from "../packages/cli/src/commands/cli";
import { main } from "../packages/cli/src/main";
import { discoveryEnv } from "../packages/cli/src/sys/git";
import { configure, initRepository, tempDir } from "./fixture";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "./stubs";

const API = "https://api.github.com";
const LISTING = "/repos/acme/widget/security-advisories";

type Answer = { status?: number; body: unknown; next?: string };
let routes: Map<string, Answer>;
let requests: string[];
let cache: string;
let state: string;

function advisory(id: string, extra: Record<string, unknown> = {}) {
	return {
		ghsa_id: id,
		severity: "high",
		created_at: "2026-12-01T00:00:00Z",
		updated_at: "2026-12-10T00:00:00Z",
		html_url: `https://github.com/acme/widget/security/advisories/${id}`,
		summary: "secret summary",
		description: "secret description",
		private_fork: null,
		...extra,
	};
}

function fork(name: string) {
	return { full_name: `acme/${name}`, html_url: `https://github.com/acme/${name}` };
}

beforeAll(() => {
	discoveryEnv();
	initRepository();
});

beforeEach(() => {
	routes = new Map();
	requests = [];
	cache = tempDir();
	state = tempDir();
	stubEnv("GH_TOKEN", "test-token");
	stubEnv("GITHUB_TOKEN", "");
	stubEnv("XDG_CACHE_HOME", cache);
	stubEnv("XDG_STATE_HOME", state);
	stubGlobal("fetch", async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const path = `${url.pathname}${url.search}`;
		requests.push(url.origin === API ? path : url.href);
		const answer = routes.get(path);
		if (url.origin !== API || answer === undefined) return new Response('{"message":"Not Found"}', { status: 404 });
		const headers: Record<string, string> = { "content-type": "application/json", etag: `"${path}"` };
		if (answer.next) headers.link = `<${API}${answer.next}>; rel="next"`;
		return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers });
	});
});

afterEach(() => {
	try {
		// Nothing reached the disk cache or the request log.
		expect(existsSync(join(cache, "quest")) ? readdirSync(join(cache, "quest")) : []).toEqual([]);
		expect(existsSync(join(state, "quest", "github-requests"))).toBe(false);
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
});

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	const work = initRepository();
	configure(work, { "remote.origin.url": "git@github.com:acme/widget.git" });
	let stdout = "";
	let stderr = "";
	const out: Output = {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
	};
	const code = await main(["--root", work, "advisories", ...args], out);
	return { code, stdout, stderr };
}

describe("quest advisories", () => {
	test("lists both states across pages with each private fork's open PRs", async () => {
		routes.set(`${LISTING}?state=draft&per_page=100`, {
			body: [advisory("GHSA-aaaa-aaaa-aaaa", { private_fork: fork("widget-ghsa-aaaa") })],
			next: `${LISTING}?state=draft&per_page=100&page=2`,
		});
		routes.set(`${LISTING}?state=draft&per_page=100&page=2`, {
			body: [advisory("GHSA-bbbb-bbbb-bbbb", { severity: null })],
		});
		routes.set(`${LISTING}?state=triage&per_page=100`, {
			body: [
				advisory("GHSA-cccc-cccc-cccc", { private_fork: fork("widget-ghsa-cccc") }),
				advisory("GHSA-dddd-dddd-dddd", { private_fork: fork("widget-ghsa-dddd") }),
			],
		});
		routes.set("/repos/acme/widget-ghsa-dddd/pulls?state=open&per_page=100", {
			body: [
				{
					number: 7,
					html_url: "https://github.com/acme/widget-ghsa-dddd/pull/7",
					draft: false,
					updated_at: "2026-12-11T00:00:00Z",
				},
			],
		});
		routes.set("/repos/acme/widget-ghsa-aaaa/pulls?state=open&per_page=100", {
			body: [
				{
					number: 1,
					html_url: "https://github.com/acme/widget-ghsa-aaaa/pull/1",
					draft: true,
					updated_at: "2026-12-11T00:00:00Z",
				},
			],
			next: "/repos/acme/widget-ghsa-aaaa/pulls?state=open&per_page=100&page=2",
		});
		routes.set("/repos/acme/widget-ghsa-aaaa/pulls?state=open&per_page=100&page=2", {
			body: [
				{
					number: 2,
					html_url: "https://github.com/acme/widget-ghsa-aaaa/pull/2",
					draft: false,
					updated_at: "2026-12-11T12:00:00Z",
				},
			],
		});
		routes.set("/repos/acme/widget-ghsa-cccc/pulls?state=open&per_page=100", {
			status: 404,
			body: { message: "Not Found" },
		});

		const plain = await cli();
		expect(plain.code).toBe(0);
		const lines = plain.stdout.trimEnd().split("\n");
		expect(lines).toEqual([
			expect.stringMatching(/^GHSA-cccc-cccc-cccc triage high created /) as unknown as string,
			"  fork acme/widget-ghsa-cccc https://github.com/acme/widget-ghsa-cccc pulls unavailable (GitHub HTTP 404)",
			expect.stringMatching(/^GHSA-dddd-dddd-dddd triage high created /) as unknown as string,
			"  fork acme/widget-ghsa-dddd https://github.com/acme/widget-ghsa-dddd 1 open PR",
			"    pr #7 ready updated 2026-12-11T00:00:00Z https://github.com/acme/widget-ghsa-dddd/pull/7",
			expect.stringMatching(
				/^GHSA-aaaa-aaaa-aaaa draft high created 2026-12-01T00:00:00Z \(\d+d ago\) updated 2026-12-10T00:00:00Z https:\/\/github\.com\/acme\/widget\/security\/advisories\/GHSA-aaaa-aaaa-aaaa$/,
			) as unknown as string,
			"  fork acme/widget-ghsa-aaaa https://github.com/acme/widget-ghsa-aaaa 2 open PRs",
			"    pr #1 draft updated 2026-12-11T00:00:00Z https://github.com/acme/widget-ghsa-aaaa/pull/1",
			"    pr #2 ready updated 2026-12-11T12:00:00Z https://github.com/acme/widget-ghsa-aaaa/pull/2",
			expect.stringMatching(/^GHSA-bbbb-bbbb-bbbb draft unrated created /) as unknown as string,
			"  no private fork",
		]);
		expect(plain.stdout).not.toContain("secret");

		const json = await cli("--json");
		expect(json.code).toBe(0);
		const found = JSON.parse(json.stdout) as unknown[];
		expect(found).toHaveLength(4);
		expect(found[0]).toEqual({
			ghsaId: "GHSA-cccc-cccc-cccc",
			state: "triage",
			severity: "high",
			createdAt: "2026-12-01T00:00:00Z",
			updatedAt: "2026-12-10T00:00:00Z",
			url: "https://github.com/acme/widget/security/advisories/GHSA-cccc-cccc-cccc",
			privateFork: {
				repository: "acme/widget-ghsa-cccc",
				url: "https://github.com/acme/widget-ghsa-cccc",
				pulls: { status: "unavailable", http: 404 },
			},
		});
		expect(json.stdout).not.toContain("secret");
		expect(requests.every((path) => path.startsWith("/repos/acme/"))).toBe(true);
	});

	test("an empty listing exits 0 as none visible to this token", async () => {
		routes.set(`${LISTING}?state=draft&per_page=100`, { body: [] });
		routes.set(`${LISTING}?state=triage&per_page=100`, { body: [] });
		expect(await cli()).toEqual({
			code: 0,
			stdout: "0 draft/triage advisories visible to this token in acme/widget\n",
			stderr: "",
		});
		expect((await cli("--json")).stdout).toBe("[]\n");
		expect(requests).toEqual([
			`${LISTING}?state=triage&per_page=100`,
			`${LISTING}?state=draft&per_page=100`,
			`${LISTING}?state=triage&per_page=100`,
			`${LISTING}?state=draft&per_page=100`,
		]);
	});

	test.each([403, 404])("a %i on the listing fails naming the permission, probing nothing else", async (status) => {
		routes.set(`${LISTING}?state=triage&per_page=100`, {
			status,
			body: { message: "Resource not accessible by personal access token" },
		});
		const result = await cli();
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("repository_advisories:read");
		expect(result.stderr).toContain("not 0 advisories");
		expect(result.stderr).toContain(`HTTP ${status} (Resource not accessible by personal access token)`);
		expect(requests).toEqual([`${LISTING}?state=triage&per_page=100`]);
	});
});

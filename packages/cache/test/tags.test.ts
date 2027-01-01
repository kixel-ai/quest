import { env } from "cloudflare:test";
import * as fc from "fast-check";
import { afterEach, expect, test, vi } from "vitest";
import { rulesets } from "../src/github";
import type { Job } from "../src/policy";
import { type RulesetApi, tagGuarded } from "../src/tags";

const path = "/repos/kixelated/open";
const ref = "refs/tags/v1";
const job: Job = {
	owner: "kixelated",
	kind: "job",
	claims: {
		repository: "kixelated/open",
		repositoryId: 1,
		ownerId: env.GITHUB_OWNER_IDS.kixelated,
		visibility: "public",
		ref,
		protected: true,
		event: "push",
	},
};
const guard = {
	target: "tag",
	enforcement: "active",
	conditions: { ref_name: { include: ["~ALL"] } },
	bypass_actors: [],
	rules: [{ type: "creation" }, { type: "update" }],
};

function check(details: object[], tag = ref) {
	const api: RulesetApi = {
		async all<T>() {
			return { items: details.map((_, id) => ({ id, enforcement: "active" })) as T[] };
		},
		async get<T>(url: string) {
			return details[Number(url.split("/").at(-1))] as T;
		},
	};
	return tagGuarded(api, path, tag);
}

test("creation and update may be guarded separately, only by active, readable restrictions", async () => {
	const item = fc.record({
		type: fc.constantFrom("creation", "update", "deletion"),
		active: fc.boolean(),
		readable: fc.boolean(),
	});
	await fc.assert(
		fc.asyncProperty(fc.array(item), async (items) => {
			const details = items.map(({ type, active, readable }) => ({
				...guard,
				enforcement: active ? "active" : "evaluate",
				bypass_actors: readable ? [] : undefined,
				rules: [{ type }],
			}));
			const complete = ["creation", "update"].every((type) =>
				items.some((rule) => rule.type === type && rule.active && rule.readable),
			);
			expect(await check(details)).toBe(complete);
		}),
	);
});

test.each([
	["OrganizationAdmin", null, true],
	["EnterpriseOwner", null, true],
	["RepositoryRole", 2, true],
	["RepositoryRole", 5, true],
	["RepositoryRole", 4, false],
	["Team", 1, false],
	["DeployKey", null, false],
	["Integration", 15368, false],
	["Integration", null, false],
	["Integration", 123, true],
	["Unknown", 1, false],
] as const)("bypass by %s %s is trusted only when safe", async (actor_type, actor_id, expected) => {
	expect(
		await check([
			{
				...guard,
				bypass_actors: [
					{ actor_type: "OrganizationAdmin", actor_id: null },
					{ actor_type, actor_id },
				],
			},
		]),
	).toBe(expected);
});

test.each([
	["refs/tags/v*", "", "v1", true],
	["refs/tags/v*", "", "v1/sub", false],
	["refs/tags/v?", "", "v1", true],
	["refs/tags/v?", "", "v12", false],
	["refs/tags/v1.*", "", "v1x2", false],
	["~ALL", "refs/tags/v*", "v1", false],
	["~ALL", "refs/tags/v*", "v1/sub", true],
	["~ALL", "refs/tags/**", "v1", false],
	["refs/tags/[av]*", "", "v1", false],
] as const)("include %s and exclude %s on %s", async (include, exclude, tag, expected) => {
	const conditions = { ref_name: { include: [include], exclude: exclude ? [exclude] : [] } };
	expect(await check([{ ...guard, conditions }], `refs/tags/${tag}`)).toBe(expected);
});

afterEach(() => vi.restoreAllMocks());

test("checks every GitHub page and renews the App client after import failure and ID rotation", async () => {
	const issuers: number[] = [];
	const next = `https://api.github.com${path}/rulesets?page=2`;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const req = new Request(input, init);
		const url = new URL(req.url);
		if (url.pathname.endsWith("/access_tokens")) {
			const payload = req.headers.get("Authorization")!.split(".")[1]!;
			issuers.push(JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/"))).iss);
			return Response.json({ token: "test", expires_at: new Date(Date.now() + 3600000).toISOString() });
		}
		const listed = { target: "tag", enforcement: "active" };
		if (req.url === next) return Response.json([{ ...listed, id: 2 }]);
		if (url.pathname.endsWith("/rulesets"))
			return Response.json([{ ...listed, id: 1 }], { headers: { Link: `<${next}>; rel="next"` } });
		return Response.json({ ...guard, rules: [{ type: url.pathname.endsWith("/1") ? "creation" : "update" }] });
	});
	vi.spyOn(crypto.subtle, "importKey").mockRejectedValueOnce(new Error("import failed"));
	await expect(rulesets(env, job)).rejects.toThrow("import failed");
	expect(await tagGuarded(await rulesets(env, job), path, ref)).toBe(true);
	await rulesets({ ...env, GITHUB_APP_ID: env.GITHUB_APP_ID + 1 }, job);
	expect(issuers).toEqual([env.GITHUB_APP_ID, env.GITHUB_APP_ID + 1]);
});

// Which `quest review` status counts, against a declarative account of the rule: the newest one a writer bound to the
// head's diff, and in doubt once any newer one may be a writer's that outweighs it.

import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { GitHubReader } from "../src/client";
import {
	attestation,
	bodyDigest,
	contributorClearance,
	countedReview,
	reviewStatuses,
	reviewTarget,
	unreviewedProtected,
} from "../src/review-trust";
import { type Node, setup } from "./status-fakes";

const repository = { owner: "example", repo: "project" };
const FROM = "e".repeat(40);
const HEAD = "f".repeat(40);
const REPO = "/repos/example/project";

/** `writer` can push and `reader` cannot; GitHub refuses to show `hidden`'s permission, and `gone` has no account left. */
const ACCOUNTS = ["writer", "reader", "hidden", "bot", "gone"] as const;
const permissions = { writer: "write", reader: "read", hidden: 403, maintainer: "admin" };

interface Status {
	sha: string;
	/** The commit's place: the head, another with the head's diff or another one's, or one GitHub cannot compare. */
	on: "head" | "same" | "other" | "uncomparable";
	by: (typeof ACCOUNTS)[number];
	state: "SUCCESS" | "FAILURE";
	description: string;
	from: string;
}

const mixed = (sha: string) => [...sha].map((each, i) => (i % 2 ? each.toUpperCase() : each)).join("");

/** GitHub holding `statuses`, newest first, on a PR into `base`; it spells each commit as `spell` does. */
function github(base: string, statuses: Status[], spell = (sha: string) => sha, author = "maintainer", body?: string) {
	const nodes = Object.fromEntries(
		[...statuses].reverse().map(({ sha, by, state, description, from }): [string, Node] => [
			spell(sha),
			{
				id: `SC_${sha.slice(0, 8)}`,
				state,
				description,
				targetUrl: reviewTarget(repository, from, sha),
				creator: by === "gone" ? null : { __typename: by === "bot" ? "Bot" : "User", login: by },
			},
		]),
	);
	const git = async (url: URL, init?: RequestInit) => {
		if (body !== undefined && url.pathname === `${REPO}/pulls/1`)
			return Response.json({
				body,
				user: { login: author, type: "User" },
				author_association: "NONE",
				base: { repo: { id: 1 } },
				head: { repo: { id: 2 } },
			});
		if (url.pathname === `${REPO}/git/ref/heads/${base.split("/").map(encodeURIComponent).join("/")}`)
			return Response.json({ object: { sha: spell(FROM) } });
		const range = url.pathname.startsWith(`${REPO}/compare/`) ? url.pathname.slice(`${REPO}/compare/`.length) : null;
		if (range === null) return;
		// A branch's own slashes are escaped, or GitHub would read them as the path's.
		expect(range).not.toContain("/");
		const decoded = decodeURIComponent(range);
		expect(decoded.slice(0, -40)).toBe(`${base}...`);
		const sha = decoded.slice(-40);
		if (new Headers(init?.headers).get("Accept") !== "application/vnd.github.diff")
			return Response.json({ merge_base_commit: { sha: spell(FROM) }, files: [{ filename: "src/a.ts" }] });
		const { on } = statuses.find((each) => each.sha === sha) ?? { on: "head" };
		if (on === "uncomparable") return Response.json({ message: "Not Found" }, { status: 404 });
		return new Response(on === "other" ? `diff of ${sha}` : "the head's diff");
	};
	return new GitHubReader(setup([], { statuses: nodes, permissions, author, git }).deps);
}

const passing = "Review: passed";
const pull = (base: string) => ({ ...repository, number: 1, base });

const branch = fc
	.array(fc.constantFrom("release", "1.x", "a b", "50%", "feat#1", "é", "x+y"), { minLength: 1, maxLength: 4 })
	.map((parts) => parts.join("/"));

const status = fc.record({
	on: fc.constantFrom<Status["on"][]>("same", "same", "other", "uncomparable"),
	by: fc.constantFrom<Status["by"][]>("writer", "writer", "hidden", ...ACCOUNTS),
	state: fc.constantFrom<Status["state"][]>("SUCCESS", "FAILURE"),
	description: fc.constantFrom(passing, "Review: findings open", "Reviewed by something else"),
	from: fc.constantFrom(FROM, FROM, FROM, "9".repeat(40)),
});

/** The PR's statuses, newest first, at most one of them on the head. */
const history = fc
	.tuple(fc.array(status, { minLength: 1, maxLength: 5 }), fc.nat({ max: 5 }))
	.map(([list, head]) =>
		list.map(
			(each, i): Status =>
				i === head ? { ...each, on: "head", sha: HEAD } : { ...each, sha: (i + 1).toString(16).repeat(40) },
		),
	);

/** The rule, stated apart from the walk that applies it. */
function expected(statuses: Status[]) {
	const covers = ({ on }: Status) => on === "head" || on === "same";
	const at = statuses.findIndex(
		(each) =>
			covers(each) &&
			each.by === "writer" &&
			each.from === FROM &&
			(each.state === "FAILURE" || each.description !== "Reviewed by something else"),
	);
	if (at === -1) return null;
	const { sha, on, state } = statuses[at]!;
	const doubted = statuses
		.slice(0, at)
		.some(
			(each) => (each.by === "hidden" && each.on !== "other") || (each.by === "writer" && each.on === "uncomparable"),
		);
	return {
		oid: sha,
		state: doubted ? "unknown" : on === "head" ? "current" : "diff-identical",
		passed: state === "SUCCESS",
	};
}

test("the newest writer's status on the head's diff counts, in doubt below one GitHub cannot fully show", async () => {
	await fc.assert(
		fc.asyncProperty(branch, history, fc.boolean(), async (base, statuses, mixedCase) => {
			const reader = github(base, statuses, mixedCase ? mixed : undefined);
			const read = await reviewStatuses(reader, pull(base));
			expect(read.map(({ oid }) => oid)).toEqual(statuses.map(({ sha }) => sha));
			const { counted } = await countedReview(reader, pull(base), HEAD, read, { report: false, merged: false });
			const rule = expected(statuses);
			if (rule === null) expect(counted).toBeNull();
			else expect(counted).toMatchObject(rule);
			// The gate lands only what a pass in no doubt covers, however the caller spells the head.
			const refusal = await unreviewedProtected(reader, pull(base), mixedCase ? mixed(HEAD) : HEAD);
			expect(refusal === null).toBe(rule?.passed === true && rule.state !== "unknown");
		}),
	);
});

test("a newer failure by an account whose permission GitHub hides leaves an older pass of the same diff in doubt", async () => {
	const pass: Status = { sha: HEAD, on: "head", by: "writer", state: "SUCCESS", description: passing, from: FROM };
	const newer = (by: Status["by"]): Status => ({
		...pass,
		sha: "1".repeat(40),
		on: "same",
		by,
		state: "FAILURE",
		description: "Review: findings open",
	});
	const refusal = (by: Status["by"]) => unreviewedProtected(github("main", [newer(by), pass]), pull("main"), HEAD);
	expect(await refusal("reader")).toBeNull();
	expect(await refusal("hidden")).toMatch(/may be outweighed by a newer status.*cannot read the permission of hidden/);
	expect(await refusal("writer")).toContain("is failure: Review: findings open");
});

test("a contributor's head is cleared only by a clear pass a writer set on it, for the body the PR has now", async () => {
	const body = "What I changed.";
	const read = await bodyDigest(body);
	const stale = await bodyDigest("What I first wrote.");
	const clear = { body: read, pass: "clear" } as const;
	await fc.assert(
		fc.asyncProperty(
			branch,
			fc.constantFrom(...ACCOUNTS),
			fc.constantFrom<Status["on"][]>("head", "same"),
			fc.constantFrom(clear, { ...clear, pass: "failed" as const }, { ...clear, body: stale }, undefined),
			fc.constantFrom(FROM, "9".repeat(40)),
			async (base, by, on, security, from) => {
				const sha = on === "head" ? HEAD : "1".repeat(40);
				const description = attestation("passed", security);
				const reader = github(base, [{ sha, on, by, state: "SUCCESS", description, from }], mixed, "reader", body);
				const clearance = await contributorClearance(reader, pull(base), mixed(HEAD));
				expect(clearance).toMatchObject({ trusted: false, login: "reader", body });
				const cleared = by === "writer" && on === "head" && security === clear && from === FROM;
				expect((clearance as { uncleared: string | null }).uncleared === null).toBe(cleared);
			},
		),
	);
	// No status stands between a writer and their own head.
	expect(await contributorClearance(github("main", [], undefined, "writer", body), pull("main"), HEAD)).toEqual({
		trusted: true,
	});
});

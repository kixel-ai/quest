import { describe, expect, test } from "bun:test";

import { type BaseMergeReaches, GitHubReader } from "../src/client";
import { contributorClearance, failedSince, unreviewedProtected } from "../src/review-trust";
import { A, B, CI, MERGE_BASE, pr, reviewStatus, setup as statusSetup } from "./status-fakes";

describe("the land gate's trust", () => {
	const passing = "Review: passed";
	const open = "Review: findings open";
	const C = "c".repeat(40);
	const REGENERATED = "9".repeat(40);
	/** The PR's statuses as GitHub reads them, with `B` an ordinary commit whose parent is `parent`. */
	function gate(
		statuses: Record<string, ReturnType<typeof reviewStatus>>,
		parent = A,
		permissions?: Record<string, string>,
	) {
		const { deps } = statusSetup(
			[{ data: { repository: { object: null } } }, { data: { repository: { object: null } } }],
			{
				statuses,
				permissions,
				files: [CI],
				diffs: { [A]: "a diff", [B]: "another diff", [C]: "a third diff" },
				git: async (url) =>
					url.pathname === `/repos/example/project/git/commits/${B}`
						? Response.json({ sha: B, tree: { sha: "1".repeat(40) }, parents: [{ sha: parent }] })
						: undefined,
			},
		);
		return new GitHubReader(deps);
	}
	const base = { ...pr, base: "main" };
	const fix = (parent: string) => ({ kind: "check-fix" as const, parent });

	/** A `[land.generated]` regeneration on `parents`, whose first parent regenerated each of `earlier` in turn. */
	const generated = (parents: string[], earlier: string[] = []) => ({ kind: "generated" as const, parents, earlier });
	/** The PR's statuses as GitHub reads them, with `B` a merge of `parents`. */
	const merged = (statuses: Record<string, ReturnType<typeof reviewStatus>>, parents: string[]) =>
		new GitHubReader(
			statusSetup([{ data: { repository: { object: null } } }, { data: { repository: { object: null } } }], {
				statuses,
				files: [CI],
				diffs: { [A]: "a diff", [B]: "another diff", [C]: "a third diff", [REGENERATED]: "a fourth diff" },
				git: async (url) =>
					url.pathname === `/repos/example/project/git/commits/${B}`
						? Response.json({
								sha: B,
								tree: { sha: "1".repeat(40) },
								parents: parents.map((sha) => ({ sha })),
							})
						: undefined,
			}).deps,
		);

	test("only a writer's failure newer than a commit's review counts as a round failed since", async () => {
		const status = (state: string, sha: string, login?: string) =>
			reviewStatus(state, state === "SUCCESS" ? passing : open, sha, login);
		// The fake sets each status later than those listed before it.
		const since = (statuses: Record<string, ReturnType<typeof reviewStatus>>) => failedSince(gate(statuses), pr, C);
		const pass = status("SUCCESS", C);
		expect(await since({ [C]: pass })).toBe(false);
		expect(await since({ [C]: pass, [B]: status("FAILURE", B) })).toBe(true);
		expect(await since({ [B]: status("FAILURE", B), [C]: pass })).toBe(false);
		expect(await since({ [C]: pass, [B]: status("FAILURE", B, "alice") })).toBe(false);
		expect(await since({ [B]: status("SUCCESS", B) })).toBe(true);
	});

	test("carries the reviewed head's pass across a chain of [land.generated] regenerations", async () => {
		// A passed; the watcher regenerated it as REGENERATED, then regenerated that as B on a newer base.
		const medium = { [C]: reviewStatus("FAILURE", open, C), [A]: reviewStatus("SUCCESS", passing, A) };
		const chain = generated([REGENERATED, MERGE_BASE], [A]);
		expect(await unreviewedProtected(merged(medium, [REGENERATED, MERGE_BASE]), base, B, chain)).toBeNull();
		expect(
			await unreviewedProtected(merged(medium, [REGENERATED, MERGE_BASE]), base, B, generated(chain.parents)),
		).toContain(`it regenerates ${REGENERATED}, but for that commit`);
		// The nearest reviewed link decides: a failed review of the regeneration between outranks the older pass.
		const failed = { ...medium, [REGENERATED]: reviewStatus("FAILURE", open, REGENERATED) };
		expect(await unreviewedProtected(merged(failed, [REGENERATED, MERGE_BASE]), base, B, chain)).toContain(
			`it regenerates ${REGENERATED}, but`,
		);
	});

	test("carries a pass across a [land.generated] commit on exactly its parents, and nothing else does", async () => {
		// C's round failed; the reviewed head A passed. The regenerated files may be protected, yet only the base's
		// command made them, so A's pass carries.
		const medium = { [C]: reviewStatus("FAILURE", open, C), [A]: reviewStatus("SUCCESS", passing, A) };
		expect(await unreviewedProtected(merged(medium, [A, MERGE_BASE]), base, B)).toContain(
			`${B} needs a review of its own`,
		);
		expect(await unreviewedProtected(merged(medium, [A, MERGE_BASE]), base, B, generated([A, MERGE_BASE]))).toBeNull();
		expect(await unreviewedProtected(merged(medium, [A]), base, B, generated([A]))).toBeNull();
		// The same commit as a quest check --fix replay needs one parent, and it has two.
		expect(await unreviewedProtected(merged(medium, [A, MERGE_BASE]), base, B, fix(A))).toContain(
			"is not its only parent",
		);
		// GitHub's parents must be exactly the pass's, in order.
		expect(await unreviewedProtected(merged(medium, [MERGE_BASE, A]), base, B, generated([A, MERGE_BASE]))).toContain(
			`its parents are not ${A} then ${MERGE_BASE}, so its [land.generated] regeneration carries nothing`,
		);
		expect(await unreviewedProtected(merged(medium, [A]), base, B, generated([A, MERGE_BASE]))).toContain(
			"regeneration carries nothing",
		);
		// A reviewed head no writer passed carries nothing, and a review of the head's own diff outranks the pass.
		const app = { [C]: reviewStatus("FAILURE", open, C), [A]: reviewStatus("SUCCESS", passing, A, "fixer", "Bot") };
		expect(await unreviewedProtected(merged(app, [A]), base, B, generated([A]))).toContain(
			`it regenerates ${A}, but for that commit`,
		);
		const own = { [A]: reviewStatus("SUCCESS", passing, A), [B]: reviewStatus("FAILURE", open, B) };
		expect(await unreviewedProtected(merged(own, [A]), base, B, generated([A]))).toContain(
			"a review of its own diff outranks",
		);
	});

	test("never lets a regeneration outrank the head's own review", async () => {
		const own = { [A]: reviewStatus("SUCCESS", passing, A), [B]: reviewStatus("FAILURE", open, B) };
		expect(await unreviewedProtected(gate(own), base, B, fix(A))).toContain("a review of its own diff outranks");
	});

	test("allows a base merge to regenerate files only on a writer's PR, never for a security pass", async () => {
		const permissions = { maintainer: "admin", stranger: "read" };
		const setup = (author: string) => {
			const asked: (boolean | undefined)[] = [];
			const baseMergeReaches: BaseMergeReaches = async ({ allowGenerated }) => {
				asked.push(allowGenerated);
				return allowGenerated === true;
			};
			const statuses = { [A]: reviewStatus("SUCCESS", passing, A) };
			const diffs = { [A]: "a diff", [B]: "another diff" };
			const { deps } = statusSetup([], { statuses, files: [CI], diffs, permissions, author, baseMergeReaches });
			return { github: new GitHubReader(deps), asked };
		};
		const writer = setup("maintainer");
		expect(await unreviewedProtected(writer.github, base, B)).toBeNull();
		expect(writer.asked).toEqual([true]);
		const contributor = setup("stranger");
		expect(await unreviewedProtected(contributor.github, base, B)).toContain(`${B} needs a review of its own`);
		expect(await contributorClearance(contributor.github, base, B)).toMatchObject({
			trusted: false,
			uncleared: expect.stringContaining("is missing"),
		});
		expect(contributor.asked).toEqual([false, false]);
	});

	test("holds no head that changes no protected path, reviewed or not", async () => {
		const { deps } = statusSetup([{ data: { repository: { object: null } } }], {
			statuses: {},
			files: ["src/a.ts", "RISK.md"],
		});
		expect(await unreviewedProtected(new GitHubReader(deps), base, B)).toBeNull();
	});
});

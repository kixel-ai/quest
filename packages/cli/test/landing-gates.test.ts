import { expect, test } from "bun:test";
import { exempt, needsFilePick, readGates, readLandingFacts } from "../src/pr/landing-gates";

test("readGates preserves the destructive migration gate supplied by landing", async () => {
	const github = {
		graphql: async () => ({ repository: {} }),
		request: async () => Response.json({}),
	} as never;
	const gates = await readGates(github, { owner: "o", repo: "r", number: 1, base: "main" } as never, {
		sha: "a".repeat(40),
		at: "main",
		files: [],
		own: true,
		destructiveMigration: "db/migrations/002.sql drops or truncates stored data",
	});
	expect(gates.destructiveMigration).toContain("drops or truncates");
});

test("the file gates follow both ends of a rename and fail closed without its source", async () => {
	const head = { base: "main", baseSha: "a", sha: "b", branch: "retire/quest/m0/example" };
	const policy = (previous_filename?: string) =>
		readLandingFacts({} as never, { owner: "o", repo: "r" }, head, {
			files: [{ filename: "docs/old.md", status: "renamed", previous_filename }],
		});
	expect((await policy("quest/m0/example.md")).questDrop).toContain("drops");
	expect((await policy("AGENTS.md")).agentRules).toContain("steers agents");
	expect((await policy("old.sql")).destructiveMigration).toContain("old.sql");
	expect((await policy()).repoDecisions).toContain("maintainer pick");
	for (const path of [".github/workflows/ci.yml", ".github/actions/a/action.yml", "CODEOWNERS"]) {
		const facts = await policy(path);
		expect(facts.protectedPath).toContain(path);
		// A native queue entry records no pick, so a bot's token never makes one.
		expect(needsFilePick(facts, true)).toBe(true);
	}
	expect((await policy()).protectedPath).toBe("it changes more files than GitHub lists");
	const routine = await policy("docs/older.md");
	expect([routine.protectedPath, needsFilePick(routine, false)]).toEqual([null, false]);
	for (const path of [
		"packages/core/src/policy/guard.ts",
		"packages/github/src/policy/guard.ts",
		"packages/cli/src/policy/guard.ts",
		"packages/land/src/policy/guard.ts",
		"packages/cli/src/pr/body.ts",
		"packages/core/src/pr-body.ts",
		"packages/github/src/permission.ts",
	]) {
		const renamed = await policy(path);
		expect(renamed.agentRules, path).toContain("steers agents");
		expect(needsFilePick(renamed, true), path).toBe(true);
	}
});

test("no exemption covers a change to a workflow, an action, or the code owners", async () => {
	const pr = { owner: "o", repo: "r", number: 1, base: "main" } as never;
	// The caller's own filing is otherwise exempt before anything is read.
	const judged = (filename: string, previous_filename?: string) =>
		exempt({} as never, pr, { sha: "a", at: "main", own: true, files: [{ filename, previous_filename }] }, null, true);
	expect(await judged("src/a.ts")).toBe("exempt");
	for (const path of [".github/workflows/ci.yml", ".github/actions/a/action.yml", ".github/CODEOWNERS"]) {
		expect(await judged(path), path).toBe("not_exempt");
		expect(await judged("docs/old", path), path).toBe("not_exempt");
	}
});

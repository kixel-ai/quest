import { expect, test } from "bun:test";
import { readGates, readLandingFacts } from "../src/pr/landing-gates";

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
});

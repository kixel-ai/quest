import { expect, test } from "bun:test";
import { readGates } from "../src/pr/landing-gates";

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

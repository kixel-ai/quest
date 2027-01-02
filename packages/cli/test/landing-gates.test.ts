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
});

test("an unreadable quest cannot exempt a parking PR from review", async () => {
	const pr = { owner: "o", repo: "r", number: 1, base: "main" };
	const sha = "a".repeat(40);
	const old = "b".repeat(40);
	const repo = { id: 1 };
	const github = {
		request: async (url: string) =>
			Response.json(
				url.endsWith("/pulls/1")
					? {
							base: { repo, ref: "main" },
							head: { repo, ref: "quest-park/a", sha },
							body: `Supersedes: #2 (head ${old})`,
						}
					: { head: { repo, ref: "quest/m0/a", sha: old }, state: "open", draft: true },
			),
		graphql: async (_query: string, { f0 }: { f0: string }) => ({
			repository: { f0: { text: f0.startsWith(sha) ? ">".repeat(2000) : "# [S] Work" } },
		}),
	} as never;
	const files = [{ filename: "quest/m0/a.md", status: "modified" }];
	expect(await exempt(github, pr, { sha, at: "main", files }, null, false)).toBe("not_exempt");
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

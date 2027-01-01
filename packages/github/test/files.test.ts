import { expect, test } from "bun:test";
import { headTreePaths } from "../src/files";

test("a capped compare resolves slash branches by segment and missing tree evidence never clears a migration", async () => {
	const base = "a".repeat(40);
	const head = "b".repeat(40);
	const paths: string[] = [];
	const github = {
		request: async (path: string) => {
			paths.push(path);
			if (path.includes("/git/ref/")) return Response.json({ object: { sha: base } });
			if (path.endsWith("?per_page=1")) return Response.json({ merge_base_commit: { sha: "c".repeat(40) } });
			return Response.json({ files: Array.from({ length: 300 }, (_, i) => ({ filename: `file-${i}` })) });
		},
	} as never;
	expect(await headTreePaths(github, { owner: "o", repo: "r" }, "release/a#b", head)).toBeNull();
	expect(paths).toContain("/repos/o/r/git/ref/heads/release/a%23b");
	expect(paths).toContain(`/repos/o/r/compare/${base}...${head}?per_page=1`);
});

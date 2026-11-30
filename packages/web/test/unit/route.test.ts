import { expect, test } from "vitest";
import { route } from "../../scripts/route";

test("quests and docs run no test", () => {
	expect(route([])).toEqual([]);
	expect(route(["quest/m0/a.md", "quest/README.md", "README.md", "migrations/AGENTS.md"])).toEqual([]);
});

test("changed test files run alone, and the browser script runs its Node tests and the one test of its bundle", () => {
	expect(route(["quest/m0/a.md", "test/records.test.ts", "test/unit/diff.test.ts"])).toEqual([
		"test/records.test.ts",
		"test/unit/diff.test.ts",
	]);
	expect(route(["src/client/app.ts", "src/client/focus.ts", "test/records.test.ts"])).toEqual([
		"test/unit/",
		"test/ui.test.ts",
		"test/records.test.ts",
	]);
});

test("anything a test can reach runs every test", () => {
	for (const path of [
		"src/index.tsx",
		// Read by the asset build, which folds them into the index's revision.
		"src/reread/a.md",
		"test/fake-github.ts",
		"test/fixtures/a.md",
		"migrations/0034_a.sql",
		"wrangler.jsonc",
		"vitest.config.ts",
		"package.json",
		"bun.lock",
		"patches/miniflare.patch",
		"scripts/runner.ts",
		".github/workflows/check.yml",
		"justfile",
	])
		expect(route(["test/records.test.ts", path]), path).toBe("all");
});

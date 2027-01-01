import { expect, test } from "bun:test";

import { plan } from "./fast";

const biome = (...files: string[]) => ["biome", "check", "--error-on-warnings", "--no-errors-on-unmatched", ...files];
const missing = new Set(["packages/core/test/toml.test.ts", "packages/core/src/gone.ts"]);
const exists = (path: string) => !missing.has(path);
const TSC = ["bun", "run", "tsc", "-b"];
const bunTest = (...files: string[]) => ["bun", "test", "--timeout", "300000", ...files.map((file) => `./${file}`)];
const BOUNDARIES = "scripts/boundaries.test.ts";

test("a source runs the test of its name, and a test itself", () => {
	const source = "packages/core/src/manifest-decisions.ts";
	const own = "packages/core/test/manifest-decisions.test.ts";
	const script = "scripts/nightly/batch.ts";
	expect(plan([source, own, script], exists)).toEqual({
		commands: [biome(source, own, script), TSC, bunTest(BOUNDARIES, own, "scripts/nightly/batch.test.ts")],
		untested: [],
	});
});

test("only TypeScript and JSON reach tsc, and only sources a test", () => {
	const docs = ["docs/ci.md", "quest.toml"];
	expect(plan(docs, exists)).toEqual({ commands: [biome(...docs)], untested: [] });
	expect(plan(["tsconfig.json"], exists)).toEqual({ commands: [biome("tsconfig.json"), TSC], untested: [] });
});

test("a deleted source is still type-checked", () => {
	expect(plan(["packages/core/src/gone.ts"], exists)).toEqual({ commands: [TSC], untested: [] });
});

test("the server's suites run through the runner that starts ClickHouse", () => {
	const files = ["packages/server/src/health.ts", "tests/e2e/schema.test.ts"];
	expect(plan(files, exists).commands.slice(2)).toEqual([
		bunTest(BOUNDARIES),
		[
			"bun",
			"packages/server/test/run.ts",
			"--timeout",
			"300000",
			"./packages/server/test/health.test.ts",
			"./tests/e2e/schema.test.ts",
		],
	]);
});

test("a file without a test here is reported, and a live test never runs", () => {
	const files = ["packages/core/src/toml.ts", "packages/cache/test/cache.test.ts", "test/live/review-sandbox.test.ts"];
	const { commands, untested } = plan(files, exists);
	expect(commands).toEqual([biome(...files), TSC, bunTest(BOUNDARIES)]);
	expect(untested).toEqual([
		"packages/core/src/toml.ts: no packages/core/test/toml.test.ts; run `just test`",
		"packages/cache/test/cache.test.ts: needs the Worker's own toolchain; run `just check` and `just test`",
		"test/live/review-sandbox.test.ts: spends the agent CLIs' logins; run `just review-sandbox`",
	]);
});

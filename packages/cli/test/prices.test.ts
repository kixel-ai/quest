import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import dated from "../assets/prices/dated.json";
import type { HarnessName } from "../src/review/harness";
import { ADVICE, type Model, REVIEWS, WRITERS } from "../src/review/models";
import { digest } from "../src/sys/user-config";
import { catalogDigest, catalogFile } from "../src/telemetry/prices";
import { packed } from "../src/telemetry/prices-packed";
import { tempDir } from "./fixture";

/** The parts of the catalog that price a model, by provider and then model. */
type Catalog = Record<string, { models: Record<string, { cost?: Record<string, unknown> }> }>;

/** The catalog provider token-max bills each harness's sessions to. */
const PROVIDERS: Record<HarnessName, string> = { claude: "anthropic", codex: "openai", agy: "google" };

const ROUTED: Model[] = [
	...Object.values(WRITERS).flat(),
	...Object.values(ADVICE).flat(),
	...Object.values(REVIEWS).flatMap((ladder) => ladder.models),
];

const read = (path: string): Catalog => JSON.parse(readFileSync(path, "utf8"));
const shipped = () => read(join(import.meta.dirname, "../assets/prices/models.json"));

/** The routed models, as `provider/model`, that `catalog` lacks an input, output, or cache-read rate for. */
function unpriced(catalog: Catalog): string[] {
	const missing = ROUTED.filter(({ harness, model }) => {
		const cost = catalog[PROVIDERS[harness]]?.models[model]?.cost;
		return !["input", "output", "cache_read"].every((rate) => Number(cost?.[rate]) > 0);
	});
	return [...new Set(missing.map(({ harness, model }) => `${PROVIDERS[harness]}/${model}`))];
}

test("the shipped catalog prices every routed model", () => {
	const catalog = shipped();
	// On a failure, run `just prices`.
	expect(unpriced(catalog)).toEqual([]);

	// Codex/Astra is banned from advice work across every size.
	for (const entry of Object.values(ADVICE).flat()) {
		expect(entry.harness).not.toBe("codex");
		expect(entry.model).not.toMatch(/astra/i);
	}

	const { harness, model } = WRITERS.XS[0]!;
	delete catalog[PROVIDERS[harness]]!.models[model];
	expect(unpriced(catalog)).toEqual([`${PROVIDERS[harness]}/${model}`]);
});

test("a dated rate holds until it ends, then the catalog's own does, under another digest", () => {
	const env = { XDG_CACHE_HOME: tempDir() };
	const end = Date.parse("2027-01-01T00:00:00Z");
	const input = (path: string, model: string) => read(path).google!.models[model]!.cost!.input;

	const before = catalogFile(env, end - 1);
	const after = catalogFile(env, end);
	expect(["gemini-3.6-flash", "gemini-3.8-flash"].map((m) => [input(before, m), input(after, m)])).toEqual([
		[0.75, 1.5],
		[0.75, 1.5],
	]);
	expect(catalogDigest(end - 1)).not.toBe(catalogDigest(end));
	// Past every dated rate, only the observed ACP label may differ from the shipped catalog.
	const expected = shipped();
	const google = expected.google!.models;
	google["gemini-4-hydrogen-tiered"] ??= google["gemini-4-hydrogen"]!;
	expect(read(catalogFile(env, Math.max(...dated.map(({ until }) => Date.parse(until)))))).toEqual(expected);
});

test("a pre-alias cache cannot hide Antigravity's Hydrogen rate or suppress repricing", () => {
	const env = { XDG_CACHE_HOME: tempDir() };
	const dir = join(env.XDG_CACHE_HOME, "quest", "prices");
	mkdirSync(dir, { recursive: true });
	const oldDigest = digest(JSON.stringify([packed.digest, dated]));
	writeFileSync(join(dir, `${oldDigest}.json`), JSON.stringify(shipped()));
	expect(catalogDigest(0)).not.toBe(oldDigest);
	const models = read(catalogFile(env, 0)).google!.models;
	expect(models["gemini-4-hydrogen-tiered"]!.cost).toEqual(models["gemini-4-hydrogen"]!.cost);
});

test("the catalog is written once and leaves no draft", () => {
	const env = { XDG_CACHE_HOME: tempDir() };
	const path = catalogFile(env, 0);
	writeFileSync(path, "kept");
	expect(catalogFile(env, 0)).toBe(path);
	expect(readFileSync(path, "utf8")).toBe("kept");
	expect(readdirSync(join(env.XDG_CACHE_HOME, "quest", "prices"))).toHaveLength(1);
});

// Each case merges into the expected models.json and retired.json, or fails with each line of its `error`.
describe.skipIf(process.platform === "win32")("just prices-merge", () => {
	const cases = join(import.meta.dirname, "fixtures/prices");
	for (const name of readdirSync(cases))
		test(name, () => {
			const dir = join(cases, name);
			const out = tempDir();
			const ran = spawnSync("just", ["prices-merge", dir, join(dir, "api.json"), out], {
				cwd: join(import.meta.dirname, "../../.."),
				encoding: "utf8",
			});
			if (ran.error) throw ran.error;
			const error = join(dir, "error");
			if (existsSync(error)) {
				expect(ran.status).not.toBe(0);
				for (const line of readFileSync(error, "utf8").trimEnd().split("\n")) expect(ran.stderr).toContain(line);
				return;
			}
			expect(ran.stderr).toBe("");
			for (const file of ["models.json", "retired.json"])
				expect(readFileSync(join(out, file), "utf8")).toBe(readFileSync(join(dir, "expect", file), "utf8"));
		});
});

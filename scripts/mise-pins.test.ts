// The flake's own `checks.bun-version` and `checks.biome-version` compare package.json and mise.toml with the Bun and
// Biome Nix provides, so these tests make one pin of each tool.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseToml } from "../packages/core/src/toml";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const { tools } = parseToml(read("mise.toml")) as { tools: Record<"biome" | "bun", string> };
const lock = parseToml(read("mise.lock")) as { tools: Record<"biome" | "bun", { version: string }[]> };

test("mise.toml and mise.lock pin the Bun package.json names", () => {
	const { packageManager } = JSON.parse(read("package.json")) as { packageManager: string };
	expect(`bun@${tools.bun}`).toBe(packageManager.replace(/\+.*/, ""));
	expect(lock.tools.bun.map(({ version }) => version)).toEqual([tools.bun]);
});

test("mise.lock pins the Biome mise.toml names", () => {
	expect(lock.tools.biome.map(({ version }) => version)).toEqual([tools.biome]);
});

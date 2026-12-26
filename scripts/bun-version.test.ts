// The flake's own `checks.bun-version` compares package.json with the Bun Nix provides, so this makes one pin of all three.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseToml } from "../packages/core/src/toml";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("mise.toml and mise.lock pin the Bun package.json names", () => {
	const { packageManager } = JSON.parse(read("package.json")) as { packageManager: string };
	const { tools } = parseToml(read("mise.toml")) as { tools: { bun: string } };
	const lock = parseToml(read("mise.lock")) as { tools: { bun: { version: string }[] } };
	expect(`bun@${tools.bun}`).toBe(packageManager.replace(/\+.*/, ""));
	expect(lock.tools.bun.map(({ version }) => version)).toEqual([tools.bun]);
});

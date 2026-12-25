// What every `quest` start loads: each command's metadata, and none of the code only its action runs.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, relative } from "node:path";

const PACKAGES = dirname(dirname(import.meta.dir));

/** The repository modules `entry` imports statically, however deep, relative to `packages/`. */
function loaded(entry: string): string[] {
	const transpiler = new Bun.Transpiler({ loader: "ts" });
	const seen = new Set<string>();
	const visit = (path: string) => {
		if (seen.has(path)) return;
		seen.add(path);
		for (const { kind, path: specifier } of transpiler.scanImports(readFileSync(path, "utf8"))) {
			if (kind !== "import-statement" || !/^(\.|@kixel-ai\/)/.test(specifier)) continue;
			const target = Bun.resolveSync(specifier, dirname(path));
			if (target.endsWith(".ts")) visit(target);
		}
	};
	visit(entry);
	return [...seen].map((path) => relative(PACKAGES, path).replaceAll("\\", "/")).sort();
}

test("starting the CLI loads no command's implementation", () => {
	const modules = loaded(`${PACKAGES}/cli/src/bin.ts`);
	expect(modules).toContain("cli/src/commands/check.ts");
	// The review engine, CI and gate code, GitHub's client, and the quest parser load inside the actions that use them.
	const heavy = /^(github|land)\/|^cli\/src\/(ci|pr)\/|^cli\/src\/review\/review\.ts$|^core\/src\/(doc|rules)\.ts$/;
	expect(modules.filter((path) => heavy.test(path))).toEqual([]);
});

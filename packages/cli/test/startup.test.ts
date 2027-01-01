// What every `quest` start loads: each command's metadata, and none of the code only its action runs.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));

/** A top-level static import or re-export, except a type-only one, which loads nothing. */
const STATIC = /^(?:import|export)\b(?! type\b)[^;"]*"([^"]+)";$/gm;

/** The repository modules `entry` imports statically, however deep, as paths under `packages/`. */
function loaded(entry: string): string[] {
	const seen = new Set<string>();
	const visit = (path: string) => {
		if (seen.has(path)) return;
		seen.add(path);
		for (const [, specifier] of readFileSync(resolve(PACKAGES, path), "utf8").matchAll(STATIC)) {
			const named = /^@kixel-ai\/quest-([^/]+)\/(.+)$/.exec(specifier!);
			if (named) visit(`${named[1]}/src/${named[2]}.ts`);
			else if (specifier!.startsWith(".")) {
				const target = posix.join(posix.dirname(path), specifier!);
				if (!posix.extname(target)) visit(`${target}.ts`);
			}
		}
	};
	visit(entry);
	return [...seen].sort();
}

test("starting the CLI loads no command's implementation", () => {
	const modules = loaded("cli/src/bin.ts");
	expect(modules).toContain("cli/src/commands/check.ts");
	// The review engine, CI and gate code, GitHub's client, and the quest parser load inside the actions that use them.
	// Of telemetry, only the variables' names, the route options, and what starts a flush in the background.
	const heavy =
		/^(github|land)\/|^cli\/src\/(ci|pr)\/|^cli\/src\/telemetry\/(?!(variables|route-command|start-flush)\.ts$)|^cli\/src\/review\/review\.ts$|^core\/src\/(doc|manifest-(parse|plan|validate)|rules)\.ts$/;
	expect(modules.filter((path) => heavy.test(path))).toEqual([]);
});

// What `quest check` without --fix or --issues, and `quest resolve`, import inside their actions.
test.each(["ci/manifest", "pr/landed", "quest/rules", "quest/setup", "quest/tree", "quest/resolve"])(
	"checking or merging quests through %s loads neither telemetry, a review, nor GitHub's client",
	(entry) => {
		const modules = loaded(`cli/src/${entry}.ts`);
		expect(modules).toContain(`cli/src/${entry}.ts`);
		expect(modules).not.toContain("cli/src/ci/task-cache.ts");
		expect(modules.filter((path) => /^(github|land)\/|^cli\/src\/(telemetry|review)\//.test(path))).toEqual([]);
	},
);

test.each(["dispatch", "agy"])(
	"handling a hook through %s loads neither the sender, a review, GitHub's client, nor the quest parser",
	(entry) => {
		const modules = loaded(`cli/src/quest/hooks/${entry}.ts`);
		expect(modules).toContain("cli/src/telemetry/queue.ts");
		const heavy =
			/^(github|land)\/|^cli\/src\/telemetry\/(send|sessions|records)\.ts$|^cli\/src\/review\/(review|models)\.ts$|^core\/src\/(doc|rules)\.ts$/;
		expect(modules.filter((path) => heavy.test(path))).toEqual([]);
	},
);

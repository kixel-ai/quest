import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ManifestTask } from "@kixel-ai/quest-core/manifest-types";
import { jsWorkspace, parseBunLock } from "../src/ci/js-workspace";
import { inputFiles, unitSelected } from "../src/ci/task-cache";
import type { TreeFile } from "../src/ci/task-tree";
import { tempDir } from "./fixture";

const lock = JSON.stringify({ workspaces: { "": {}, "packages/a": {}, "packages/b": {} }, packages: {} });
const files = (extra: Record<string, string> = {}) => ({
	"package.json": JSON.stringify({ workspaces: ["packages/*"] }),
	"bun.lock": lock,
	"packages/a/package.json": JSON.stringify({ name: "a" }),
	"packages/b/package.json": JSON.stringify({ name: "b" }),
	...extra,
});
function fixture(extra: Record<string, string> = {}) {
	const top = tempDir();
	for (const [path, text] of Object.entries(files(extra))) {
		const at = join(top, path);
		mkdirSync(join(at, ".."), { recursive: true });
		writeFileSync(at, text);
	}
	return top;
}
const task = (unitInputs: Record<string, string[]> = {}, unitScope: "coarse" | "package" = "coarse"): ManifestTask =>
	({ name: "js", inputs: [], unitInputs, unitScope, exclude: [], paths: ["packages/"] }) as unknown as ManifestTask;
const tree = (paths: string[]): TreeFile[] => paths.map((path) => ({ path, mode: "100644", oid: path }));

test("parseBunLock accepts Bun trailing commas", () => {
	expect(parseBunLock('{"workspaces":{},"packages":{},}')).toEqual({ workspaces: {}, packages: {} });
});

test("JS workspace defaults to a fail-closed whole-tree key", () => {
	const top = fixture({ "packages/a/a.test.ts": "", "packages/b/b.test.ts": "", "docs/context.md": "old" });
	const listed = Object.keys(
		files({ "packages/a/a.test.ts": "", "packages/b/b.test.ts": "", "docs/context.md": "old" }),
	);
	const workspace = jsWorkspace(top, listed);
	const members = workspace.forTask(task());
	const a = { kind: "js", member: members.find((member) => member.name === "a")!, dirs: workspace.dirs } as const;
	expect(inputFiles(task(), tree(["packages/a/a.test.ts", "docs/context.md"]), [], a).map((file) => file.path)).toEqual(
		["packages/a/a.test.ts", "docs/context.md"],
	);
	expect(unitSelected(task(), [], a, ["docs/context.md"])).toBe(true);
});

test("unit_scope explicitly opts into package-scoped keys", () => {
	const top = fixture({ "packages/a/a.test.ts": "", "packages/b/b.test.ts": "", "docs/context.md": "old" });
	const listed = Object.keys(
		files({ "packages/a/a.test.ts": "", "packages/b/b.test.ts": "", "docs/context.md": "old" }),
	);
	const workspace = jsWorkspace(top, listed);
	const scopedTask = task({ a: ["docs/context.md"] }, "package");
	const members = workspace.forTask(scopedTask);
	const a = { kind: "js", member: members.find((member) => member.name === "a")!, dirs: workspace.dirs } as const;
	expect(
		inputFiles(scopedTask, tree(["packages/a/a.test.ts", "docs/context.md"]), [], a).map((file) => file.path),
	).toEqual(["packages/a/a.test.ts", "docs/context.md"]);
});

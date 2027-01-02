// This repository's gate, checked against its real manifest and workspace by quest-check.
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { jsWorkspace } from "../packages/cli/src/ci/js-workspace";
import { readManifest } from "../packages/cli/src/ci/manifest";
import { reads } from "../packages/cli/src/ci/task-cache";
import { git } from "../packages/cli/src/sys/git";
import { chosenTasks, unitMatches } from "../packages/core/src/manifest-plan";

const root = resolve(import.meta.dirname, "..");
const manifest = readManifest(root);
const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
const workspace = jsWorkspace(root, listed);

test("each test belongs to exactly one of just check and just test", () => {
	for (const { name, kind, tags } of manifest.tasks) {
		if (kind === "test") expect(tags.includes("check"), name).not.toBe(tags.includes("test"));
	}
});

test("each workspace member runs in exactly one package test task", () => {
	const tasks = ["test-packages", "test-server-packages"].map((name) => manifest.tasks.find((t) => t.name === name)!);
	for (const { name } of workspace.packages) {
		const included = tasks.filter((task) => !task.excludeUnits.some((pattern) => unitMatches(pattern, name)));
		expect(included, name).toHaveLength(1);
	}
});

test("the CLI gate keys its external inputs and leaves docs, quests and the install hook to their own checks", () => {
	const task = manifest.tasks.find((t) => t.name === "test-packages")!;
	const member = workspace.forTask(task).find((m) => m.name === "@kixel-ai/quest-cli")!;
	const keyed = reads(task, manifest.repo.invalidateAll, { kind: "js", member, dirs: workspace.dirs });
	const selected = (path: string) =>
		chosenTasks(manifest, {
			platform: manifest.repo.primary,
			tier: "gate",
			only: null,
			tags: null,
			changed: [path],
			base: manifest,
		});
	for (const path of [
		"justfile",
		"quest.toml",
		"mise.toml",
		"mise.lock",
		"nix/mk-flake.nix",
		"nix/mbx-shell-hook.sh",
		"scripts/test.ts",
		".agents/skills/quest-start/SKILL.md",
		".claude/skills/quest-start/SKILL.md",
		"VISION.md",
	]) {
		expect(selected(path).has(task.name), path).toBe(true);
		expect(keyed(path, "100644"), path).toBe(true);
	}
	for (const path of ["docs/context.md", "docs/vision.md", "quest/README.md", "nix/node-modules-hook.sh"]) {
		const tasks = selected(path);
		expect(tasks.has(task.name), path).toBe(false);
		expect(keyed(path, "100644"), path).toBe(false);
		expect(tasks.has("docs") && tasks.has("quest-check"), path).toBe(true);
		if (path.endsWith(".sh")) expect(tasks.has("test-scripts")).toBe(true);
	}
});

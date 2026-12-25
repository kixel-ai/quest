// The runnable export example, with an installed quest and with a checkout's, and the walkthrough image beside it.

import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { scratchDir } from "../packages/test-support/src/state";
import { DEMO_SVG, renderDemo } from "./demo-svg";
import { mock, type Ran, run } from "./shell";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEMO = join(ROOT, "examples/export/demo.sh");
// The CLI imports its Markdown assets as text, which this checkout's bunfig.toml sets.
const CLI = `${process.execPath} --config=${join(ROOT, "bunfig.toml")} ${join(ROOT, "packages/cli/src/bin.ts")}`;

/** Only what the demo may rely on: no token, no login, and no Git identity. */
function demo(cwd: string, env: Record<string, string>): Ran {
	const home = join(cwd, "home");
	mkdirSync(home);
	return run("bash", [DEMO], { PATH: process.env.PATH, HOME: home, TMPDIR: cwd, ...env }, { cwd });
}

/** What `$ command` printed, once per run of it. */
function printed(stdout: string, command: string): string[] {
	return stdout
		.split("\n$ ")
		.filter((block) => block.startsWith(`${command}\n`))
		.map((block) =>
			block
				.slice(command.length + 1)
				.split("\n\n")[0]!
				.trimEnd(),
		);
}

function walked({ status, stdout, stderr }: Ran): void {
	expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
	expect(printed(stdout, "quest unblocked")).toEqual([
		"1\tquest/m0/export.md",
		"1\tquest/m0/progress.md\n1\tquest/m0/retry.md",
		"0\tquest/m0/download.md",
	]);
	expect(printed(stdout, "quest unblocked quest/m0/download.md")[0]).toStartWith("quest/m0/export.md\n");
	expect(printed(stdout, "quest start quest/m0/export.md")[0]).toMatch(/\nquest\/m0\/export\n\/.*\/\.worktrees\/\S+$/);
	expect(stdout).toContain("Auto-merging quest/m0/download.md\nMerge made by");
}

test("the demo runs the quest on PATH, outside a checkout, and leaves nothing behind", () => {
	const cwd = scratchDir("quest-demo-");
	const bin = join(cwd, "bin");
	mkdirSync(bin);
	mock(bin, "quest", `#!/bin/sh\nexec ${CLI} "$@"\n`);
	walked(demo(cwd, { PATH: `${bin}:${process.env.PATH}`, GIT_CEILING_DIRECTORIES: join(cwd, "..") }));
	expect(readdirSync(cwd).sort()).toEqual(["bin", "home"]);
});

test("the demo runs QUEST from the caller's directory, inside a checkout, and leaves nothing in its .tmp", () => {
	const cwd = scratchDir("quest-demo-");
	run("git", ["init", "-q", cwd], process.env);
	// As in this checkout, a script only the caller's package.json names.
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { quest: CLI } }));
	walked(demo(cwd, { QUEST: `${process.execPath} run --silent quest` }));
	expect(readdirSync(join(cwd, ".tmp"))).toEqual([]);
});

test("design/demo.svg is what scripts/demo-svg.ts renders", () => {
	expect(readFileSync(DEMO_SVG, "utf8")).toBe(renderDemo());
});

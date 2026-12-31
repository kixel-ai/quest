import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scratchDir } from "../packages/test-support/src/state";

const SCRIPT = fileURLToPath(new URL("../.github/scripts/find-red-pr.sh", import.meta.url));

test("finds the exact branch across merged PRs and leaves missing branches empty", () => {
	const root = scratchDir("find-red-pr-");
	const bin = join(root, "bin");
	mkdirSync(bin);
	const args = join(root, "args");
	const gh = join(bin, "gh");
	writeFileSync(
		gh,
		`#!/usr/bin/env bash\nprintf '%s\\n' "$*" > ${JSON.stringify(args)}\nif [[ "$RED_TEST_MODE" == merged ]]; then printf '42\\n'; fi\n`,
	);
	chmodSync(gh, 0o755);
	const run = (branch: string, mode = "merged") =>
		spawnSync("bash", [SCRIPT, branch], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RED_TEST_MODE: mode },
		});
	const merged = run("quest-land/red-unit-abc123");
	expect(merged.status, merged.stderr).toBe(0);
	expect(merged.stdout).toBe("42\n");
	expect(readFileSync(args, "utf8")).toContain("--state all --limit 100 --head quest-land/red-unit-abc123");
	const missing = run("quest-land/red-unit-missing", "none");
	expect(missing.status, missing.stderr).toBe(0);
	expect(missing.stdout).toBe("");
	const empty = run("");
	expect(empty.status, empty.stderr).toBe(0);
	expect(empty.stdout).toBe("");
});

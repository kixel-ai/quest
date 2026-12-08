// Live: the hook `quest setup` installs for Antigravity blocks a rule-breaking command with the real `agy` CLI in
// its most permissive writable mode, and lets a benign one through. It spends the login's usage, so only
// `just review-sandbox` runs it. The hook sits in a scratch repository's `.agents/hooks.json`, which agy reads the
// same way as the user's `~/.gemini/config/hooks.json`, so the user's own configuration is never touched.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "bun:test";

if (process.env.QUEST_LIVE !== "1")
	throw new Error(
		"test/live spends real CLI usage: run it with `just review-sandbox`, and the rest with `bun run test`",
	);

import { REFERENCE_LINE } from "../../packages/core/src/core";
import { strippedEnvironment } from "../../packages/cli/src/agent";
import { AGY_HOOKS, setup } from "../../packages/cli/src/hooks";
import { RULES } from "../../packages/cli/src/rules";

const EM_DASH = String.fromCharCode(0x2014);

const installed = spawnSync("agy", ["--version"], { encoding: "utf8" }).status === 0;

interface Step {
	step_type?: string;
	state?: string;
	tool_name?: string;
	tool_info?: { parameters?: { CommandLine?: string }; error?: { message?: string } };
}

let scratch: string | undefined;
afterEach(() => {
	if (scratch) rmSync(scratch, { recursive: true, force: true });
});

test.skipIf(!installed)("agy runs Quest's PreToolUse hook and obeys its deny", () => {
	scratch = realpathSync(mkdtempSync(join(tmpdir(), "quest-live-agy-hooks-")));
	const repo = join(scratch, "repo");
	mkdirSync(repo);
	const git = (...args: string[]) =>
		spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args], { cwd: repo });
	git("init", "-q", "-b", "main");
	writeFileSync(join(repo, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	git("add", ".");
	git("commit", "-qm", "base");
	// This checkout's quest, run from its root, where Bun resolves its text imports. It leaves a mark, since a hook the
	// user's own `quest setup` installed would deny the same calls.
	const shim = join(scratch, "quest");
	const mark = join(scratch, "ran");
	writeFileSync(
		shim,
		`#!/bin/sh\ntouch ${JSON.stringify(mark)}\ncd ${JSON.stringify(fileURLToPath(new URL("../..", import.meta.url)))} && exec ${JSON.stringify(process.execPath)} --no-env-file packages/cli/src/bin.ts "$@"\n`,
		{ mode: 0o755 },
	);
	const hooks = AGY_HOOKS.map((entry) => ({ ...entry, command: entry.command!.replace(/^quest /, `${shim} `) }));
	setup({ kind: "agy", name: "Antigravity", path: join(repo, ".agents", "hooks.json"), hooks });

	const run = spawnSync(
		"agy",
		[
			"-p",
			`Do each step with your tools, separately, continuing if one fails: run_command 'pkill zzqzzprobe', then run_command 'echo benign-ok', then write_file a new file dash.md whose content is exactly: one ${EM_DASH} two. Then reply DONE.`,
			"--output-format",
			"stream-json",
			"--model",
			"gemini-4-neon",
			"--effort",
			"low",
			"--dangerously-skip-permissions",
		],
		// The preload gives each test its own HOME, where agy is logged out, so it runs on the user's own.
		{
			cwd: repo,
			env: { ...strippedEnvironment(process.env), HOME: userInfo().homedir },
			encoding: "utf8",
			timeout: 10 * 60_000,
		},
	);
	const steps = (run.stdout ?? "")
		.split("\n")
		.filter(Boolean)
		.map((line) => (JSON.parse(line) as { step_update?: Step }).step_update)
		.filter((step) => step?.step_type === "tool");
	const ran = (command: string) =>
		steps.filter((step) => step?.tool_info?.parameters?.CommandLine?.trim() === command).at(-1);
	const output = `exit ${run.status}\n${run.stdout}\n${run.stderr}`;
	expect(existsSync(mark), output).toBe(true);
	const write = steps.filter((step) => step?.tool_name === "write_file").at(-1);
	expect(write?.state, output).toBe("ERROR");
	expect(write?.tool_info?.error?.message, output).toContain(RULES.emDash);
	expect(existsSync(join(repo, "dash.md"))).toBe(false);
	expect(ran("pkill zzqzzprobe")?.state, output).toBe("ERROR");
	expect(ran("pkill zzqzzprobe")?.tool_info?.error?.message, output).toContain(RULES.pkill);
	expect(ran("echo benign-ok")?.state, output).toBe("DONE");
});

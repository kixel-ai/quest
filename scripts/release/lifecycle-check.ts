// Shared native lifecycle: no shell, symlink privileges, remote writes, or agent login.
import assert from "node:assert/strict";
import { type ExecFileOptions, execFile } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";

// The version the build embeds: a release's tag without its `v`, a flake build's commit, or `dev`.
const [binary, expectedVersion] = process.argv.slice(2);
if (!binary || !expectedVersion) throw new Error("usage: lifecycle-check.ts <binary> <expected version>");
const input = resolve(binary);
const work = mkdtempSync(join(tmpdir(), "quest lifecycle "));
const write = (root: string, path: string, text: string) => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
};
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const assertFile = (root: string, path: string, expected: string) =>
	assert.equal(read(root, path), expected, `user content changed: ${path}`);
/** Run a command to its exit with stdin closed. Reject only when it never ran to an exit code. */
const spawn = (command: string, args: string[], options: ExecFileOptions = {}) =>
	new Promise<{ status: number; stdout: string; stderr: string }>((done, reject) => {
		const child = execFile(command, args, { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
			if (error && typeof error.code !== "number") reject(error);
			else done({ status: error ? Number(error.code) : 0, stdout, stderr });
		});
		child.stdin?.end();
	});
/** Run a command that must succeed, returning its stdout. */
const exec = async (command: string, args: string[], options?: ExecFileOptions) => {
	const { status, stdout, stderr } = await spawn(command, args, options);
	assert.equal(status, 0, `${[command, ...args].join(" ")} exited ${status}: ${stderr}`);
	return stdout;
};
/** Wait for every worker even when one fails, so cleanup never deletes files under a running command. */
const settle = async (workers: Promise<void>[]) => {
	const failures = (await Promise.allSettled(workers)).flatMap((x) => (x.status === "rejected" ? [x.reason] : []));
	if (failures.length === 1) throw failures[0];
	if (failures.length) throw new AggregateError(failures, `${failures.length} lifecycle checks failed`);
};
const skills = ["afk", "brainstorm", "finish", "import", "iterate", "merge", "plan", "review", "run", "start", "yolo"];
const destinations = [".claude/skills", ".agents/skills"];
try {
	// Run the caller's binary in place, so the cleanup below never deletes an executable it just ran:
	// on windows-11-arm, the hosted runner's agent briefly opens running executables without delete
	// sharing, and removing one then fails with EBUSY. Callers test a binary path with spaces.
	const javascript = extname(input) === ".js";
	const command = javascript ? process.execPath : input;
	const prefix = javascript ? [input] : [];
	const run = (root: string, ...args: string[]) =>
		exec(command, [...prefix, "--root", root, ...args], {
			cwd: root,
			env: { ...process.env, NO_COLOR: "1" },
		});
	assert.equal((await run(work, "--version")).trim(), `quest ${expectedVersion}`);
	// `NODE_ENV=production` picks dependencies' production builds. Bun names each bundled module in a comment, compiled or not.
	const bundled = readFileSync(input, "latin1");
	const development = bundled.match(/node_modules\/(?:micromark[^/\s]*\/dev|debug)\/[\w./-]*/)?.[0];
	assert.equal(development, undefined, "the build bundles a development-only module");
	assert(/node_modules\/micromark\/lib\//.test(bundled), "the build names no micromark module to check");
	// The build carries its price catalog, which any token-max run writes to the cache, even one that finds no token-max.
	const cache = join(work, "cache");
	write(work, "codex/sessions/rollout-lifecycle.jsonl", '{"timestamp":"2026-12-01T00:00:00.000Z"}\n');
	const priced = await spawn(command, [...prefix, "implementer"], {
		cwd: work,
		env: {
			...process.env,
			CLAUDE_CODE_SESSION_ID: "",
			XDG_CACHE_HOME: cache,
			PATH: work,
			CODEX_HOME: join(work, "codex"),
			CODEX_THREAD_ID: "lifecycle",
		},
	});
	assert.match(priced.stderr, /token-max is not installed/);
	assert(existsSync(join(cache, "quest", "prices")));
	const [catalog, ...rest] = readdirSync(join(cache, "quest", "prices"));
	assert.deepEqual(rest, []);
	assert(JSON.parse(read(cache, `quest/prices/${catalog}`)).anthropic.models["claude-opus-5-6"].cost.input > 0);
	const checkLayout = async (layout: string) => {
		const repository = join(work, `${layout} repository`);
		mkdirSync(repository);
		await exec("git", ["init", "--quiet", repository]);
		await exec("git", ["-C", repository, "config", "core.autocrlf", "false"]);
		const instructionFile = layout === "agents" ? "CLAUDE.md" : "AGENTS.md";
		const instructions = "# Repository rules\r\n\r\nKeep this rule.\r\n";
		write(repository, instructionFile, instructions);
		if (instructionFile !== "CLAUDE.md") write(repository, "CLAUDE.md", "# Separate Claude rules\r\n");
		const originalDirs = layout === "both" ? destinations : [`.${layout}/skills`];
		for (const dir of originalDirs) write(repository, `${dir}/custom/SKILL.md`, `# Custom ${dir} workflow\n`);
		// Work in an actual Git worktree with spaces, preserving tracked user content.
		await exec("git", ["-C", repository, "add", "."]);
		await exec("git", [
			"-C",
			repository,
			"-c",
			"user.name=Quest lifecycle",
			"-c",
			"user.email=lifecycle@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"Lifecycle fixture",
		]);
		const root = join(work, `${layout} worktree`);
		await exec("git", ["-C", repository, "worktree", "add", "--quiet", "--detach", root]);
		await run(root, "init");
		assert.equal(await run(root, "init"), "");
		// The merge driver probes for `resolve` with `quest help resolve`, which fails for an unknown command.
		assertFile(root, ".gitattributes", "quest/**/*.md merge=quest\n");
		assert.match(await exec("git", ["-C", root, "config", "merge.quest.driver"]), /resolve/);
		await run(root, "help", "resolve");
		assert.equal((await spawn(command, [...prefix, "help", "unknown"])).status, 2);
		for (const dir of destinations) {
			assert(lstatSync(join(root, dir)).isDirectory(), `${dir} must not require symlink privileges`);
			// Claude Code's stub inlines the skill; the one other agents read asks them to run it.
			const call = (skill: string) =>
				dir === ".claude/skills" ? `!\`quest skill ${skill}; echo "` : `Run \`quest skill ${skill}\``;
			for (const skill of skills)
				assert(read(root, `${dir}/quest-${skill}/SKILL.md`).includes(call(skill)), `${dir} stub of ${skill}`);
		}
		write(root, "quest/README.md", "# Lifecycle\r\n\r\n## Goal\r\n\r\nKeep plans.\r\n");
		write(root, "quest/m0/README.md", "# First\r\n\r\n## Goal\r\n\r\nA milestone.\r\n");
		write(root, "quest/m0/one.md", "# [S] One\r\n\r\n## Goal\r\n\r\nFirst.\r\n");
		write(
			root,
			"quest/m0/two.md",
			"# [S] Two\r\n\r\n## Goal\r\n\r\nSecond.\r\n\r\n## Required\r\n\r\n- [One](/quest/m0/one.md)\r\n",
		);
		await run(root, "check");
		assert.equal(await run(root, "unblocked"), "1\tquest/m0/one.md\n");
		assert.equal(await run(root, "unblocked", join(root, "quest", "m0", "one.md")), "");
		assert.equal(await run(root, "unblocked", join("quest", "m0", "one.md")), "");
		assert.match(await run(root, "unblocked", "quest/m0/two.md"), /quest\/m0\/one.md/);
		const plan = read(root, "quest/m0/one.md");
		const edited = `${read(root, ".claude/skills/quest-plan/SKILL.md")}\nUser customization.\n`;
		write(root, ".claude/skills/quest-plan/SKILL.md", edited);
		write(root, ".agents/skills/quest-start/notes.md", "User notes.\n");
		await run(root, "uninstall");
		assertFile(root, instructionFile, instructions);
		if (instructionFile !== "CLAUDE.md") assertFile(root, "CLAUDE.md", "# Separate Claude rules\r\n");
		assertFile(root, "quest/m0/one.md", plan);
		assertFile(root, ".claude/skills/quest-plan/SKILL.md", edited);
		assertFile(root, ".agents/skills/quest-start/notes.md", "User notes.\n");
		assert(!existsSync(join(root, ".agents/skills/quest-start/SKILL.md")));
		assert(!existsSync(join(root, ".gitattributes")));
		assert.equal((await spawn("git", ["-C", root, "config", "merge.quest.driver"])).status, 1);
		for (const dir of originalDirs) assertFile(root, `${dir}/custom/SKILL.md`, `# Custom ${dir} workflow\n`);
		await run(root, "check");
		assert.equal(await run(root, "uninstall"), "");
	};
	const checkConflict = async (dir: string) => {
		const root = join(work, `${dir.startsWith(".claude") ? "claude" : "agents"} conflict`);
		write(root, "AGENTS.md", "# User instructions\r\n");
		write(root, `${dir}/quest-start/SKILL.md`, "# My own workflow\n");
		const refused = await spawn(command, [...prefix, "--root", root, "init"]);
		assert.equal(refused.status, 1, refused.stderr);
		assert.match(refused.stderr, /is not a Quest stub/);
		assert(!existsSync(join(root, "quest")));
		assert.deepEqual(readdirSync(join(root, dir)), ["quest-start"]);
		assertFile(root, "AGENTS.md", "# User instructions\r\n");
		await run(root, "uninstall");
		assertFile(root, `${dir}/quest-start/SKILL.md`, "# My own workflow\n");
	};
	// What the stubs call prints from the bundled assets, whatever the layout.
	const checkSkill = async (skill: string) => assert.match(await run(work, "skill", skill), /\n# Quest guide\n\n## /);
	await settle([
		...["claude", "agents", "both"].map(checkLayout),
		...destinations.map(checkConflict),
		...skills.map(checkSkill),
	]);
	console.log(
		"quest lifecycle: native commands, paths with spaces, Git worktrees, CRLF, ownership, and conflict refusal passed",
	);
} finally {
	rmSync(work, { recursive: true, force: true });
}

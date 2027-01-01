import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { scratchDir } from "../packages/test-support/src/state";

// Importing all of Bun's types would change the Node suite's global fetch signature.
const { YAML } = (globalThis as unknown as { Bun: { YAML: { parse(text: string): unknown } } }).Bun;
const SCRIPT = fileURLToPath(new URL("../.github/scripts/bisect.sh", import.meta.url));

function fixture(questBody: string) {
	const root = scratchDir("bisect-");
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	git("init", "--quiet");
	git("config", "user.name", "test");
	git("config", "user.email", "test@example.com");
	writeFileSync(`${root}/state`, "good\n");
	git("add", "state");
	git("commit", "--quiet", "-m", "good");
	const good = git("rev-parse", "HEAD");
	writeFileSync(`${root}/state`, "still-good\n");
	git("commit", "--quiet", "-am", "still good");
	writeFileSync(`${root}/state`, "bad\n");
	git("commit", "--quiet", "-am", "bad");
	const bad = git("rev-parse", "HEAD");
	git("update-ref", "refs/remotes/origin/main", bad);
	// Outside the repository, which the script cleans.
	const outside = scratchDir("bisect-out-");
	const quest = `${outside}/quest`;
	writeFileSync(quest, `#!/usr/bin/env bash\nset -eu\n${questBody}\n`);
	chmodSync(quest, 0o755);
	const output = `${outside}/output`;
	const run = (env: Record<string, string> = {}, cwd = root) =>
		spawnSync("bash", [SCRIPT], {
			cwd,
			encoding: "utf8",
			env: {
				...process.env,
				SUITE: "unit",
				GOOD_SHA: good,
				BAD_SHA: bad,
				BASE_REF: "main",
				MAX_STEPS: "10",
				QUEST: quest,
				GITHUB_OUTPUT: output,
				...env,
			},
		});
	return { root, outside, git, good, bad, run, output };
}

test("bisect isolates the first bad commit after verifying both endpoints", () => {
	const item = fixture('grep -q "good" state');
	const ran = item.run();
	expect(ran.status, ran.stderr).toBe(0);
	expect(readFileSync(item.output, "utf8")).toBe(`culprit=${item.bad}\noutcome=culprit\n`);
	expect(ran.stdout).toContain("Verifying bad SHA");
	expect(ran.stdout).toContain("Verifying good SHA");
});

test.each([
	["a passing bad SHA", "exit 0", "bad_sha passes"],
	["a failing good SHA", "exit 1", "good_sha fails"],
])("reports %s as non-reproducible", (_name, command, message) => {
	const item = fixture(command);
	const ran = item.run();
	expect(ran.status, ran.stderr).toBe(0);
	expect(readFileSync(item.output, "utf8")).toBe("outcome=flake\n");
	expect(ran.stderr).toContain(message);
});

test("fails loud when quest reports a platform mismatch", () => {
	const item = fixture('echo "platform mismatch for unit"; exit 2');
	const ran = item.run();
	expect(ran.status).toBe(1);
	expect(readFileSync(item.output, "utf8")).toBe("outcome=platform-error\n");
	expect(ran.stderr).toContain("platform mismatch or quest test error at bad_sha");
});

test("does not classify exit 1 by platform-mismatch text", () => {
	const item = fixture('echo "unsupported platform"; exit 1');
	const ran = item.run();
	expect(ran.status).toBe(0);
	expect(readFileSync(item.output, "utf8")).toBe("outcome=flake\n");
});

test("aborts instead of blaming a commit when a bisect step cannot run", () => {
	const item = fixture(
		'if grep -q "still-good" state; then echo "platform mismatch"; exit 2; elif grep -q "good" state; then exit 0; else exit 1; fi',
	);
	const ran = item.run();
	expect(ran.status).toBe(1);
	expect(readFileSync(item.output, "utf8")).toBe("outcome=bisect-error\n");
	expect(ran.stderr).toContain("could not run natively");
});

test("cleans what each suite leaves, so a dirty tree neither blocks a checkout nor changes a verdict", () => {
	// Fails once anything, ignored files and nested repositories included, survives from an earlier run.
	const item = fixture(
		"test ! -e left && test ! -e nested || exit 1; cp state was; echo dirty > state; echo left > .gitignore; touch left; git init -q nested; grep -q good was",
	);
	writeFileSync(`${item.root}/state`, "dirty\n");
	writeFileSync(`${item.root}/left`, "");
	const ran = item.run();
	expect(ran.status, ran.stderr).toBe(0);
	expect(readFileSync(item.output, "utf8")).toBe(`culprit=${item.bad}\noutcome=culprit\n`);
	expect(item.git("status", "--porcelain", "--ignored")).toBe("");
});

test("bisects in a linked worktree, whose .git is a file", () => {
	const item = fixture('grep -q "good" state');
	const tree = `${item.outside}/tree`;
	item.git("worktree", "add", "--quiet", "--detach", tree);
	const ran = item.run({}, tree);
	expect(ran.status, ran.stderr).toBe(0);
	expect(readFileSync(item.output, "utf8")).toBe(`culprit=${item.bad}\noutcome=culprit\n`);
});

test("gives up at max_steps without naming a culprit", () => {
	const item = fixture('grep -q "good" state');
	for (const state of ["bad 1", "bad 2", "bad 3"]) {
		writeFileSync(`${item.root}/state`, `${state}\n`);
		item.git("commit", "--quiet", "-am", state);
	}
	const BAD_SHA = item.git("rev-parse", "HEAD");
	item.git("update-ref", "refs/remotes/origin/main", BAD_SHA);
	const ran = item.run({ BAD_SHA, MAX_STEPS: "1" });
	expect(ran.status).toBe(1);
	expect(readFileSync(item.output, "utf8")).toBe("outcome=bisect-error\n");
});

test("refuses endpoints that are not in order on base_ref, before running the suite", () => {
	const item = fixture(`touch "$(dirname "$0")/ran"`);
	item.git("checkout", "--quiet", "-b", "side", item.good);
	item.git("commit", "--quiet", "--allow-empty", "-m", "side");
	const side = item.git("rev-parse", "HEAD");
	const refused: [Record<string, string>, string][] = [
		[{ BAD_SHA: side }, "is not on main"],
		[{ GOOD_SHA: side }, "is not an ancestor of bad_sha"],
		[{ GOOD_SHA: item.bad, BAD_SHA: item.good }, "is not an ancestor of bad_sha"],
		[{ BASE_REF: "stable" }, "is not on stable"],
		[{ BAD_SHA: "HEAD" }, "expected a full commit SHA"],
	];
	for (const [env, message] of refused) {
		const ran = item.run(env);
		expect(ran.status).toBe(2);
		expect(ran.stderr).toContain(message);
	}
	expect(existsSync(`${item.outside}/ran`)).toBe(false);
	expect(existsSync(item.output)).toBe(false);
});

test("bisects a base_ref other than main", () => {
	const item = fixture('grep -q "good" state');
	item.git("update-ref", "refs/remotes/origin/release/1.0", item.bad);
	item.git("update-ref", "-d", "refs/remotes/origin/main");
	const ran = item.run({ BASE_REF: "release/1.0" });
	expect(ran.status, ran.stderr).toBe(0);
	expect(readFileSync(item.output, "utf8")).toBe(`culprit=${item.bad}\noutcome=culprit\n`);
});

test("the workflow runs only on its protected base_ref, compared with case", () => {
	const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/bisect.yml", import.meta.url), "utf8")) as {
		jobs: { bisect: { steps: { name?: string; if?: string; run?: string }[] } };
	};
	const [guard] = workflow.jobs.bisect.steps;
	expect(guard.name).toBe("Require the protected base");
	expect(guard.if).toBeUndefined();
	const allowed = (BASE_REF: string, GITHUB_REF: string, GITHUB_REF_PROTECTED = "true") =>
		spawnSync("bash", ["-eo", "pipefail", "-c", guard.run!], {
			env: { PATH: process.env.PATH, BASE_REF, GITHUB_REF, GITHUB_REF_PROTECTED },
		}).status === 0;
	expect(allowed("main", "refs/heads/main")).toBe(true);
	expect(allowed("release/1.0", "refs/heads/release/1.0")).toBe(true);
	expect(allowed("Main", "refs/heads/main")).toBe(false);
	expect(allowed("side", "refs/heads/main")).toBe(false);
	expect(allowed("main", "refs/tags/main")).toBe(false);
	expect(allowed("main", "refs/heads/main", "false")).toBe(false);
});

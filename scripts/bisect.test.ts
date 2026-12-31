import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { scratchDir } from "../packages/test-support/src/state";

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
	const quest = `${root}/quest`;
	writeFileSync(quest, `#!/usr/bin/env bash\nset -eu\n${questBody}\n`);
	chmodSync(quest, 0o755);
	const output = `${root}/output`;
	const run = () =>
		spawnSync("bash", [SCRIPT], {
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				SUITE: "unit",
				GOOD_SHA: good,
				BAD_SHA: bad,
				MAX_STEPS: "10",
				QUEST: quest,
				GITHUB_OUTPUT: output,
			},
		});
	return { root, good, bad, run, output };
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

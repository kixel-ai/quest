// The queue workflow and queue-run action run in real shells against mocked tools.

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { scratchDir } from "../packages/test-support/src/state";
import { WINDOWS_SENSITIVE_PATHS, windowsNeeded, windowsPathMatches } from "./queue-build";
import { mock, run } from "./shell";

// Importing all of Bun's types would change the Node suite's global fetch signature.
const { YAML } = (globalThis as unknown as { Bun: { YAML: { parse(text: string): unknown } } }).Bun;
const ACTION = new URL("../.github/actions/queue-run/", import.meta.url);
type Steps = { steps: { name: string; run?: string }[] };
const { steps } = (YAML.parse(readFileSync(new URL("action.yml", ACTION), "utf8")) as { runs: Steps }).runs;
const { jobs } = YAML.parse(readFileSync(new URL("../../workflows/queue-build.yml", ACTION), "utf8")) as {
	jobs: { select: Steps; build: Steps };
};

const REPO = "kixel-ai/quest";
const sha = (digit: string) => digit.repeat(40);
const BASE = sha("0");
const HEAD = sha("e");

/** Give the workflow Git's NUL-delimited output and only the merge base from GitHub. */
function selectWindows(paths: string[], base = BASE, diffStatus = 0) {
	const work = scratchDir("queue-select-");
	const output = join(work, "output");
	mock(
		work,
		"gh",
		`#!/usr/bin/env bash
[[ "$*" == "api repos/${REPO}/compare/main...${HEAD}?per_page=1 --jq .merge_base_commit.sha" ]] || exit 2
echo "${base}"
`,
	);
	mock(
		work,
		"git",
		`#!/usr/bin/env bash
[[ "$*" == "diff -z --no-renames --name-only ${BASE} ${HEAD} --" ]] || exit 2
cat
exit ${diffStatus}
`,
	);
	const env = { PATH: `${work}:${process.env.PATH}`, GITHUB_REPOSITORY: REPO, GITHUB_SHA: HEAD, GITHUB_OUTPUT: output };
	const ran = step("Select the Windows gate", env, work, paths.map((path) => `${path}\0`).join(""));
	if (ran.status !== 0) throw new Error(ran.stderr || `selection exited ${ran.status}`);
	return readFileSync(output, "utf8");
}

test.each([
	"packages/cli/src/ci/mise.ts",
	"packages/cli/src/ci/mise-lock.ts",
	"packages/cli/src/review/claude-sandbox.ts",
	"packages/cli/src/review/harnesses/codex.ts",
	"packages/cli/src/pr/worktree-root.ts",
	"packages/cli/src/quest/hooks/settings.ts",
	"packages/cli/src/quest/rules.ts",
	"packages/cli/src/quest/codex-hooks.ts",
	"packages/core/src/wrappers.ts",
	"packages/cli/src/sys/disk-cache.ts",
	"packages/cli/src/ci/job.ts",
	"packages/cli/src/sys/job-win.ts",
	"packages/test-support/src/temp.ts",
])("selects the Windows gate for %s", (path) => {
	expect(selectWindows([path])).toBe("windows=true\n");
});

test("the Bash selector agrees with the reference on every pattern and its boundaries", () => {
	for (const pattern of WINDOWS_SENSITIVE_PATHS) {
		const prefix = pattern.replace(/\*$/, "");
		for (const path of [prefix, `${prefix}sub/file.ts`, prefix.slice(0, -1), prefix.replaceAll("/", "\\")])
			expect(selectWindows([path])).toBe(`windows=${windowsNeeded([path])}\n`);
	}
});

test("selection handles filenames with newlines and matches beyond the compare API's 300 files", () => {
	const paths = Array.from({ length: 301 }, (_, i) => `docs/${i}\npackages/cli/src/quest/rules.ts`);
	expect(selectWindows(paths)).toBe("windows=false\n");
	expect(selectWindows([...paths, "packages/cli/src/quest/rules.ts"])).toBe("windows=true\n");
});

test("a missing merge base or a failed diff fails selection", () => {
	expect(() => selectWindows([], "null")).toThrow("Missing candidate merge base");
	expect(() => selectWindows(["packages/cli/src/quest/rules.ts"], BASE, 7)).toThrow("selection exited 7");
});

test.each([
	["success", "success", "true", "success", 0],
	["success", "success", "false", "skipped", 0],
	["failure", "skipped", "", "skipped", 1],
	["cancelled", "skipped", "", "skipped", 1],
	["success", "failure", "true", "success", 1],
	["success", "cancelled", "false", "skipped", 1],
	["success", "success", "true", "failure", 1],
	["success", "success", "true", "cancelled", 1],
	["success", "success", "true", "skipped", 1],
	["success", "success", "", "skipped", 1],
] as const)(
	"build requires select=%s, Linux=%s, selected=%s, Windows=%s",
	(SELECT, LINUX, SELECTED, WINDOWS, status) => {
		expect(step("Require every selected gate", { SELECT, LINUX, SELECTED, WINDOWS }).status).toBe(status);
	},
);

test("every Windows-sensitive pattern matches a tracked file", () => {
	const result = spawnSync("git", ["ls-files"], {
		cwd: fileURLToPath(new URL("..", import.meta.url)),
		encoding: "utf8",
	});
	expect(result.status).toBe(0);
	const tracked = result.stdout.split(/\r?\n/).filter(Boolean);
	// The planned sys/job* location is also covered while job.ts lives in ci/.
	for (const pattern of WINDOWS_SENSITIVE_PATHS.filter((path) => path !== "packages/cli/src/sys/job*"))
		expect(tracked.some((path) => windowsPathMatches(path, pattern))).toBe(true);
});

test.each(["README.md", "packages/cli/src/main.ts", "packages/server/src/ingest.ts", "packages/cli/test/main.test.ts"])(
	"keeps unrelated changes on the Linux path (%s)",
	(path) => expect(selectWindows([path])).toBe("windows=false\n"),
);

/** Run the step `name` as GitHub runs `shell: bash`. */
function step(name: string, env: Record<string, string>, cwd = scratchDir("queue-run-"), input?: string) {
	const script = [...steps, ...jobs.select.steps, ...jobs.build.steps].find((each) => each.name === name)?.run;
	if (script === undefined) throw new Error(`no queue step named ${name}`);
	return run(
		"bash",
		["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
		{ PATH: process.env.PATH, ...env },
		{ cwd, input },
	);
}

interface Commit {
	parents: string[];
	subject: string;
}
interface Pull {
	ref: string;
	sha?: string;
	base?: string;
	repo?: string | null;
}

/** The picks.sh outcome on a candidate for `branch` at `tip`, with GitHub answering for `commits` and `pulls` alone. */
function discover(tip: string, commits: Record<string, Commit>, pulls: Record<number, Pull>, branch = "main") {
	const work = scratchDir("queue-build-");
	const bin = join(work, "bin");
	const api = join(work, "api");
	mkdirSync(bin);
	mkdirSync(api);
	const answer = (path: string, body: unknown) =>
		writeFileSync(join(api, `repos/${REPO}/${path}`.replaceAll("/", "_")), JSON.stringify(body));
	// A back-sync brings in more commits than GitHub lists, so only the merge base may be read from here.
	answer(`compare/${branch}...${tip}?per_page=1`, {
		total_commits: 400,
		commits: [{ sha: sha("9") }],
		merge_base_commit: { sha: BASE },
	});
	for (const [commit, { parents, subject }] of Object.entries(commits))
		answer(`commits/${commit}`, {
			sha: commit,
			parents: parents.map((parent) => ({ sha: parent })),
			commit: { message: `${subject}\n\nBody (#99)` },
		});
	for (const [number, { ref, sha: head = HEAD, base = "main", repo = REPO }] of Object.entries(pulls))
		answer(`pulls/${number}`, {
			head: { ref, sha: head, repo: repo === null ? null : { full_name: repo } },
			base: { ref: base },
		});
	mock(
		bin,
		"gh",
		`#!/usr/bin/env bash\n[[ "$1" == api && "$3" == --jq ]] || exit 2\nexec jq -r "$4" "${api}/\${2//\\//_}"\n`,
	);
	const output = join(work, "output");
	writeFileSync(output, "");
	const ran = run("bash", [fileURLToPath(new URL("picks.sh", ACTION))], {
		PATH: `${bin}:${process.env.PATH}`,
		REPO,
		SHA: tip,
		BASE_BRANCH: branch,
		GITHUB_OUTPUT: output,
	});
	const lines = readFileSync(output, "utf8").split("\n").filter(Boolean);
	return { status: ran.status, stderr: ran.stderr, base: lines[0], picks: lines.slice(2, -1) };
}

const squash = (parent: string, number: number): Commit => ({ parents: [parent], subject: `Pick (#${number})` });
const merge = (parent: string): Commit => ({ parents: [parent, HEAD], subject: "Sync (#7)" });
const SYNC: Pull = { ref: "quest-sync/stable-to-main" };

test("lists a batch of squashed picks in pick order", () => {
	const commits = { [sha("1")]: squash(BASE, 1), [sha("2")]: squash(sha("1"), 2), [sha("3")]: squash(sha("2"), 3) };
	const found = discover(sha("3"), commits, {
		1: { ref: "quest/m0/a" },
		2: { ref: "fork-topic", repo: "someone/quest" },
		3: { ref: "gone", repo: null },
	});
	expect(found).toEqual({
		status: 0,
		stderr: "",
		base: `base=${BASE}`,
		picks: [`${sha("1")} ${BASE} quest/m0/a`, `${sha("2")} ${sha("1")} fork-topic`, `${sha("3")} ${sha("2")} gone`],
	});
});

test("lists a back-sync's merge commit alone, whatever its second parent brings in", () => {
	const found = discover(sha("1"), { [sha("1")]: merge(BASE) }, { 7: { ...SYNC, repo: "Kixel-AI/Quest" } });
	expect(found).toEqual({
		status: 0,
		stderr: "",
		base: `base=${BASE}`,
		picks: [`${sha("1")} ${BASE} quest-sync/stable-to-main`],
	});
});

const one = sha("1");
const two = sha("2");
const long = Array.from({ length: 33 }, (_, index) => (index + 16).toString(16).repeat(20));
test.each<[string, string, Record<string, Commit>, Record<number, Pull>, string]>([
	["no picks", BASE, {}, {}, "holds no picks"],
	["a merge on a pick", two, { [one]: squash(BASE, 1), [two]: merge(one) }, { 1: { ref: "a" }, 7: SYNC }, "not alone"],
	["a pick on a merge", two, { [one]: merge(BASE), [two]: squash(one, 2) }, { 2: { ref: "a" }, 7: SYNC }, "not alone"],
	["a fork's merge", one, { [one]: merge(BASE) }, { 7: { ...SYNC, repo: "someone/quest" } }, "does not merge"],
	["a deleted fork's merge", one, { [one]: merge(BASE) }, { 7: { ...SYNC, repo: null } }, "does not merge"],
	["another branch's merge", one, { [one]: merge(BASE) }, { 7: { ref: "topic" } }, "does not merge"],
	["a promotion's merge", one, { [one]: merge(BASE) }, { 7: { ref: "quest-sync/main-to-stable" } }, "does not merge"],
	["a merge into stable", one, { [one]: merge(BASE) }, { 7: { ...SYNC, base: "stable" } }, "does not merge"],
	["a merge of another head", one, { [one]: merge(BASE) }, { 7: { ...SYNC, sha: sha("d") } }, "does not merge"],
	["an untitled squash", one, { [one]: { parents: [BASE], subject: "Pick" } }, {}, "not one pick's commit"],
	["a root commit", one, { [one]: { parents: [], subject: "Pick (#1)" } }, {}, "not one pick's commit"],
	["an octopus", one, { [one]: { parents: [BASE, HEAD, two], subject: "Pick (#1)" } }, {}, "not one pick's commit"],
	[
		"a walk past the cap",
		long[0]!,
		Object.fromEntries(long.map((commit, index) => [commit, squash(long[index + 1] ?? BASE, 1)])),
		{ 1: { ref: "a" } },
		"not a short run",
	],
])("refuses %s", (_, tip, commits, pulls, why) => {
	const found = discover(tip, commits, pulls);
	expect(found.status).toBe(1);
	expect(found.stderr).toContain(why);
	expect(found.base).toBeUndefined();
});

test("fails when GitHub does not answer", () => {
	expect(discover(one, {}, {}).status).not.toBe(0);
});

const PROMOTION: Pull = { ref: "quest-sync/main-to-stable", base: "stable" };

test("lists a promotion's merge commit into stable", () => {
	const found = discover(one, { [one]: merge(BASE) }, { 7: PROMOTION }, "stable");
	expect(found).toEqual({
		status: 0,
		stderr: "",
		base: `base=${BASE}`,
		picks: [`${one} ${BASE} quest-sync/main-to-stable`],
	});
});

test("lists a squashed pick on nightly", () => {
	const found = discover(one, { [one]: squash(BASE, 1) }, { 1: { ref: "a", base: "nightly" } }, "nightly");
	expect(found.picks).toEqual([`${one} ${BASE} a`]);
});

test.each<[string, string, Pull, string]>([
	["a back-sync's merge into stable", "stable", { ...SYNC, base: "stable" }, "does not merge"],
	["a promotion based on main", "stable", { ...PROMOTION, base: "main" }, "does not merge"],
	["a back-sync's merge into nightly", "nightly", { ...SYNC, base: "nightly" }, "takes no sync"],
	["a promotion's merge into nightly", "nightly", { ...PROMOTION, base: "nightly" }, "takes no sync"],
	["another base", "release", SYNC, "base must be"],
	["an empty base", "", SYNC, "base must be"],
])("refuses %s", (_, branch, pull, why) => {
	const found = discover(one, { [one]: merge(BASE) }, { 7: pull }, branch);
	expect(found.status).toBe(1);
	expect(found.stderr).toContain(why);
	expect(found.base).toBeUndefined();
});

const PUSH = {
	BASE_BRANCH: "main",
	MBX: "true",
	CHECK_PICKS: "false",
	GITHUB_EVENT_NAME: "push",
	GITHUB_REF: "refs/heads/quest-queue/main/candidate",
};

test("checks the ref before anything else, and checks out before running the candidate", () => {
	expect(steps.map(({ name }) => name)).toEqual([
		"Check the inputs and the candidate ref",
		"Find the base and the picks",
		"Check out the candidate",
		"Check that each pick leaves its quest accurate",
		"Set up mbx",
		"Build the candidate",
	]);
});

test.each(["main", "nightly", "stable"])("admits a push to %s's candidate", (branch) => {
	const env = { ...PUSH, BASE_BRANCH: branch, GITHUB_REF: `refs/heads/quest-queue/${branch}/candidate` };
	expect(step("Check the inputs and the candidate ref", env)).toEqual({ status: 0, stdout: "", stderr: "" });
});

test.each<[string, Partial<typeof PUSH>, string]>([
	["a pull request", { GITHUB_EVENT_NAME: "pull_request" }, "requires a push"],
	["another branch", { GITHUB_REF: "refs/heads/main" }, "requires a push"],
	["another base's candidate", { GITHUB_REF: "refs/heads/quest-queue/stable/candidate" }, "requires a push"],
	["the retired bisection branch", { GITHUB_REF: "refs/heads/quest-queue/main/candidate-b" }, "requires a push"],
	["a ref in another case", { GITHUB_REF: "refs/heads/Quest-Queue/main/candidate" }, "requires a push"],
	["an unknown base", { BASE_BRANCH: "topic", GITHUB_REF: "refs/heads/quest-queue/topic/candidate" }, "base must be"],
	["a base in another case", { BASE_BRANCH: "Main" }, "base must be"],
	["a pattern as base", { BASE_BRANCH: "*" }, "base must be"],
	["a mistyped mbx", { MBX: "no" }, "mbx must be"],
	["a mistyped check-picks", { CHECK_PICKS: "True" }, "check-picks must be"],
])("the guard refuses %s", (_, env, why) => {
	const ran = step("Check the inputs and the candidate ref", { ...PUSH, ...env });
	expect(ran.status).toBe(1);
	expect(ran.stderr).toContain(why);
});

/** Check two picks in a real repository with a quest that logs its run and exits as `quest` says. */
function check(quest: string) {
	const work = scratchDir("queue-run-");
	const tree = join(work, "tree");
	const log = join(work, "log");
	mkdirSync(tree);
	const git = (...args: string[]) => {
		const ran = run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], process.env, {
			cwd: tree,
		});
		if (ran.status !== 0) throw new Error(ran.stderr);
		return ran.stdout.trim();
	};
	git("init", "--quiet");
	const [base, first, second] = ["base", "first", "second"].map((subject) => {
		git("commit", "--quiet", "--allow-empty", "-m", subject);
		return git("rev-parse", "HEAD");
	}) as [string, string, string];
	writeFileSync(log, "");
	mock(work, "a-quest", `#!/usr/bin/env bash\necho "$(git -C "$2" rev-parse HEAD) $*" >>"${log}"\n${quest}\n`);
	const env = {
		GITHUB_WORKSPACE: tree,
		QUEST_BIN: join(work, "a-quest"),
		PICKS: `${first} ${base} quest/a\n${second} ${first} topic`,
		SHA: second,
	};
	const { status } = step("Check that each pick leaves its quest accurate", env, work);
	const flags = `--root ${tree} check --no-stubs`;
	return {
		status,
		tip: git("rev-parse", "HEAD") === second,
		log: readFileSync(log, "utf8").split("\n").filter(Boolean),
		expected: [
			`${first} ${flags} --base ${base} --branch quest/a`,
			`${second} ${flags} --base ${first} --branch topic`,
		],
	};
}

test("checks each pick at its own commit, then returns to the tip", () => {
	const { status, tip, log, expected } = check("exit 0");
	expect({ status, tip, log }).toEqual({ status: 0, tip: true, log: expected });
});

test("fails on the first pick quest refuses", () => {
	const { status, log, expected } = check("exit 3");
	expect({ status, log }).toEqual({ status: 3, log: expected.slice(0, 1) });
});

test.each<[string, Record<string, string>, string]>([
	["the picks' base", { PICKS_BASE: BASE, BASE: "job" }, BASE],
	["the job's own BASE without picks", { PICKS_BASE: "", BASE: "job" }, "job"],
	["no BASE without either", { PICKS_BASE: "" }, "unset"],
])("builds with %s", (_, env, base) => {
	const COMMAND = `echo "\${BASE-unset} '\${COMMAND-unset}' \${PICKS_BASE-unset} \${QUEST_LAND_BASE-unset}"`;
	expect(step("Build the candidate", { COMMAND, ...env })).toEqual({
		status: 0,
		stdout: `${base} 'unset' unset ${env.PICKS_BASE || "unset"}\n`,
		stderr: "",
	});
});

test.each(["exit 7", "false; true", "false | true"])("fails when the command does: %s", (COMMAND) => {
	expect(step("Build the candidate", { COMMAND, PICKS_BASE: "" }).status).not.toBe(0);
});

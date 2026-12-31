// Nix cache workflows' shell steps, run in a real shell against mocked commands.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { scratchDir } from "../packages/test-support/src/state";
import { mock, run } from "./shell";

// Importing all of Bun's types would change the Node suite's global fetch signature.
const { YAML } = (globalThis as unknown as { Bun: { YAML: { parse(text: string): unknown } } }).Bun;
const { steps } = (
	YAML.parse(readFileSync(new URL("../.github/workflows/nix-cache.yml", import.meta.url), "utf8")) as {
		jobs: { push: { steps: { id?: string; run?: string }[] } };
	}
).jobs.push;
const script = (id: string) => steps.find((step) => step.id === id)?.run as string;
const publishWorkflow = YAML.parse(
	readFileSync(new URL("../.github/workflows/nix-cache-publish.yml", import.meta.url), "utf8"),
) as { jobs: { publish: { steps: { name?: string; run?: string }[] } } };
const verifyScript = publishWorkflow.jobs.publish.steps.find(
	(step) => step.name === "Check a fresh store substitutes them",
)?.run as string;
const publishScripts = publishWorkflow.jobs.publish.steps.map((step) => step.run ?? "").join("\n");

const REPO = "kixel-ai/quest";
const HEAD = "e".repeat(40);
const X64 = "ubuntu-latest";
const ARM = "ubuntu-24.04-arm";

interface Compare {
	status?: string;
	total_commits?: number;
	files?: { filename: string; previous_filename?: string }[];
}
interface History {
	/** Each earlier run, newest first: its commit, and the architectures whose job succeeded. */
	runs?: { sha: string; passed: string[] }[];
	/** What changed from each commit to the pushed one; GitHub refuses any other request. */
	compare?: Record<string, Compare>;
	env?: Record<string, string>;
}

/** The files `names`, changed over one commit. */
const changed = (...names: string[]): Compare => ({ files: names.map((filename) => ({ filename })) });

/** The check's answer on `runner`, and each request it sent. */
function check(runner: string, { runs = [], compare = {}, env = {} }: History) {
	const work = scratchDir("nix-cache-");
	const bin = join(work, "bin");
	const api = join(work, "api");
	mkdirSync(bin);
	mkdirSync(api);
	const answer = (path: string, body: unknown) =>
		writeFileSync(join(api, `repos/${REPO}/${path}`.replaceAll("/", "_")), JSON.stringify(body));
	// GitHub lists the run asking first, still in progress.
	answer("actions/workflows/nix-cache.yml/runs?branch=main&per_page=10", {
		workflow_runs: [{ sha: HEAD }, ...runs].map(({ sha }, i) => ({ id: 100 - i, head_sha: sha })),
	});
	for (const [i, { passed }] of runs.entries())
		answer(`actions/runs/${99 - i}/jobs?per_page=100`, {
			jobs: [X64, ARM].map((name, id) => ({
				id,
				name: `push (${name})`,
				conclusion: passed.includes(name) ? "success" : "failure",
			})),
		});
	for (const [sha, body] of Object.entries(compare))
		answer(`compare/${sha}...${HEAD}`, { status: "ahead", total_commits: 1, files: [], ...body });
	const log = join(work, "log");
	writeFileSync(log, "");
	mock(
		bin,
		"gh",
		`#!/usr/bin/env bash\n[[ "$1" == api && "$3" == --jq ]] || exit 2\necho "$2" >> "${log}"\nexec jq -r "$4" "${api}/\${2//\\//_}"\n`,
	);
	const output = join(work, "output");
	writeFileSync(output, "");
	// GitHub runs a step that names no shell with `bash -e`.
	const ran = run("bash", ["-e", "-c", script("inputs")], {
		PATH: `${bin}:${process.env.PATH}`,
		RUNNER: runner,
		GITHUB_REPOSITORY: REPO,
		GITHUB_EVENT_NAME: "push",
		GITHUB_REF: "refs/heads/main",
		GITHUB_SHA: HEAD,
		GITHUB_RUN_ID: "100",
		GITHUB_RUN_ATTEMPT: "1",
		GITHUB_OUTPUT: output,
		...env,
	});
	expect(ran.status).toBe(0);
	return { output: readFileSync(output, "utf8"), requests: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}
const shells = (runner: string, history: History) => check(runner, history).output;

const PUBLISH = "shells=true\n";
const SKIP = "shells=false\n";
const PASSED = [{ sha: "a", passed: [X64, ARM] }];

test("a code-only push skips the dev shells", () => {
	const code = changed(
		"packages/cli/src/main.ts",
		"bun.lock",
		"package.json",
		"packages/x/flake.nix",
		"docs/nix/a.md",
		"nix/checks/mk-flake.nix",
	);
	expect(shells(X64, { runs: PASSED, compare: { a: code } })).toBe(SKIP);
	expect(shells(X64, { runs: PASSED, compare: { a: {} } })).toBe(SKIP);
});

test("a push that changes, adds, or renames a dev shell input publishes them", () => {
	for (const input of [
		"flake.nix",
		"flake.lock",
		"nix/mk-flake.nix",
		"nix/mbx-shell-hook.sh",
		"quest.toml",
		".github/workflows/nix-cache.yml",
		".github/actions/setup-nix/action.yml",
	])
		expect([input, shells(X64, { runs: PASSED, compare: { a: changed("README.md", input) } })]).toEqual([
			input,
			PUBLISH,
		]);
	const renamed = { files: [{ filename: "docs/old.nix", previous_filename: "nix/old.nix" }] };
	expect(shells(X64, { runs: PASSED, compare: { a: renamed } })).toBe(PUBLISH);
});

test("each architecture compares against its own last success", () => {
	// ARM failed on the commit that changed the shell, so only x64 published it.
	const history: History = {
		runs: [
			{ sha: "b", passed: [X64] },
			{ sha: "a", passed: [X64, ARM] },
		],
		compare: { b: changed("README.md"), a: changed("README.md", "flake.lock") },
	};
	expect(shells(X64, history)).toBe(SKIP);
	expect(shells(ARM, history)).toBe(PUBLISH);
});

test("without a complete diff from an earlier success, the dev shells publish", () => {
	const files = changed(...Array.from({ length: 300 }, (_, i) => `docs/${i}.md`));
	for (const history of [
		{},
		{ runs: [{ sha: "a", passed: [] }], compare: { a: {} } },
		{ runs: [{ sha: HEAD, passed: [X64] }], compare: { [HEAD]: {} } },
		// GitHub refuses the comparison.
		{ runs: PASSED },
		{ runs: PASSED, compare: { a: { status: "diverged" } } },
		{ runs: PASSED, compare: { a: { total_commits: 250 } } },
		{ runs: PASSED, compare: { a: files } },
	])
		expect(shells(X64, history)).toBe(PUBLISH);
	// Just under GitHub's limits, the diff is whole.
	const whole = { total_commits: 249, files: files.files?.slice(1) };
	expect(shells(X64, { runs: PASSED, compare: { a: whole } })).toBe(SKIP);
});

test("a rerun, schedule, dispatch, or other ref publishes the dev shells without asking GitHub", () => {
	const elsewhere: Record<string, string>[] = [
		{ GITHUB_RUN_ATTEMPT: "2" },
		{ GITHUB_EVENT_NAME: "schedule" },
		{ GITHUB_EVENT_NAME: "workflow_dispatch" },
		{ GITHUB_REF: "refs/heads/stable" },
	];
	for (const env of elsewhere)
		expect(check(X64, { runs: PASSED, compare: { a: {} }, env })).toEqual({ output: PUBLISH, requests: [] });
});

/** The publish step's outcome given the check's answer, and the arguments it gave each command. */
function publish(answer: string, env: Record<string, string> = {}) {
	const work = scratchDir("nix-cache-");
	const log = join(work, "log");
	mock(
		work,
		"nix",
		`#!/usr/bin/env bash\necho "nix $*" >> "${log}"\nprintf '/nix/store/%s\\n' quest bundle\nexit "$NIX"\n`,
	);
	mock(work, "bun", `#!/usr/bin/env bash\necho "bun $*" >> "${log}"\necho "$PUSHED" >&2\nexit "$PUSH"\n`);
	// Bun's pipes are sockets, which the step's `tee /dev/stderr` cannot open, so its log goes to a file.
	const { status } = run("bash", ["-e", "-c", `exec 2> "${work}/stderr"\n${script("publish")}`], {
		PATH: `${work}:${process.env.PATH}`,
		SHELLS: answer,
		RUNNER_TEMP: "/tmp/runner",
		NIX: "0",
		PUSH: "0",
		PUSHED: "quest: pushed 2 paths to public-ci",
		...env,
	});
	return { status, log: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

test("the publish step pushes only the package and bundle unless the dev shells changed", () => {
	const build = "nix build --out-link /tmp/runner/out --print-out-paths .#default .#default.bundle";
	const push = "bun run --silent quest cache push";
	expect(publish("false")).toEqual({
		status: 0,
		log: [build, `${push} /nix/store/quest /nix/store/bundle`],
	});
	expect(publish("true", { PUSHED: "quest: pushed 0 paths to public-ci" })).toEqual({
		status: 0,
		log: [push],
	});
	// A failed build pushes nothing, and a push that fails or reports no count fails the step.
	expect(publish("false", { NIX: "1" })).toMatchObject({ status: 1, log: [build] });
	expect(publish("true", { PUSH: "1" }).status).toBe(1);
	expect(publish("true", { PUSHED: "quest: pushed 2 paths to private" }).status).toBe(1);
});

/** The fresh-store verification step's outcome and the arguments it gave nix. */
function verify(published: string) {
	const work = scratchDir("nix-cache-verify-");
	const runnerTemp = join(work, "runner-temp");
	const fresh = join(runnerTemp, "fresh");
	const log = join(work, "log");
	mkdirSync(runnerTemp);
	writeFileSync(join(runnerTemp, "published"), published);
	mock(
		work,
		"nix",
		`#!/usr/bin/env bash
printf '%s\\n' "$@" > "${log}"
`,
	);
	const ran = run("bash", ["-euo", "pipefail", "-c", verifyScript], {
		PATH: `${work}:${process.env.PATH}`,
		RUNNER_TEMP: runnerTemp,
	});
	return { ...ran, args: existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [], fresh };
}

test("the fresh-store verification passes every published path to nix", () => {
	const result = verify("/nix/store/first\n/nix/store/second\n");
	expect(result.status).toBe(0);
	expect(result.args).toEqual([
		"copy",
		"--from",
		"https://nix.kixel.quest",
		"--to",
		result.fresh,
		"--option",
		"trusted-public-keys",
		"nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=",
		"/nix/store/first",
		"/nix/store/second",
	]);
});

test("the fresh-store verification rejects an empty published file", () => {
	const result = verify("");
	expect(result.status).not.toBe(0);
	expect(result.stderr).toContain("::error::quest cache push published no outputs");
	expect(result.args).toEqual([]);
});

test("the fresh-store verification preserves a final line without a newline", () => {
	const result = verify("/nix/store/final");
	expect(result.status).toBe(0);
	expect(result.args.at(-1)).toBe("/nix/store/final");
});

test("the fresh-store verification skips blank published lines", () => {
	const result = verify("\n/nix/store/first\n\n/nix/store/second\n\n");
	expect(result.status).toBe(0);
	expect(result.args.at(-2)).toBe("/nix/store/first");
	expect(result.args.at(-1)).toBe("/nix/store/second");
});

test("the publish steps use no Bash 4-only syntax", () => {
	expect(publishScripts).not.toMatch(
		/\b(?:mapfile|readarray)\b|\b(?:declare|local|typeset)\s+-\w*A|\|&|\$\{!?\w+(?:\[[^\]]*\])?[,^]/,
	);
});

// queue-build.yml's first step, run in a real shell against a mocked `gh`.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { scratchDir } from "../test/state";
import { mock, run } from "./shell";

// Importing all of Bun's types would change the Node suite's global fetch signature.
const { YAML } = (globalThis as unknown as { Bun: { YAML: { parse(text: string): unknown } } }).Bun;
const [step] = (
	YAML.parse(readFileSync(new URL("../.github/workflows/queue-build.yml", import.meta.url), "utf8")) as {
		jobs: { build: { steps: { name: string; run: string }[] } };
	}
).jobs.build.steps;

const REPO = "kixel-ai/quest";
const sha = (digit: string) => digit.repeat(40);
const BASE = sha("0");
const HEAD = sha("e");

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

/** The step's outcome on a candidate at `tip`, with GitHub answering for `commits` and `pulls` alone. */
function discover(tip: string, commits: Record<string, Commit>, pulls: Record<number, Pull>) {
	const work = scratchDir("queue-build-");
	const bin = join(work, "bin");
	const api = join(work, "api");
	mkdirSync(bin);
	mkdirSync(api);
	const answer = (path: string, body: unknown) =>
		writeFileSync(join(api, `repos/${REPO}/${path}`.replaceAll("/", "_")), JSON.stringify(body));
	// A back-sync brings in more commits than GitHub lists, so only the merge base may be read from here.
	answer(`compare/main...${tip}?per_page=1`, {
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
	// GitHub runs a step that names no shell with `bash -e`.
	const ran = run("bash", ["-e", "-c", step!.run], {
		PATH: `${bin}:${process.env.PATH}`,
		REPO,
		SHA: tip,
		GITHUB_EVENT_NAME: "push",
		GITHUB_REF: "refs/heads/quest-queue/main/candidate",
		GITHUB_ENV: join(work, "env"),
		GITHUB_OUTPUT: output,
		RUNNER_TEMP: work,
		GITHUB_RUN_ID: "1",
		GITHUB_RUN_ATTEMPT: "1",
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
	[
		"a merge on a pick",
		two,
		{ [one]: squash(BASE, 1), [two]: merge(one) },
		{ 1: { ref: "a" }, 7: SYNC },
		"not alone",
	],
	[
		"a pick on a merge",
		two,
		{ [one]: merge(BASE), [two]: squash(one, 2) },
		{ 2: { ref: "a" }, 7: SYNC },
		"not alone",
	],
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

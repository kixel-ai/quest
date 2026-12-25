// `quest pr classify-bot` against a fake GitHub: which bot PRs may request their own landing.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { main } from "../src/main";
import { botAction } from "../src/pr/bot";
import { described, tempDir } from "./fixture";

const URL_ = "https://github.com/acme/widget/pull/7";
const HEAD = "a".repeat(40);
const PULL = "/repos/acme/widget/pulls/7";

type File = { filename: string; previous_filename?: string };
type Commit = { author: string | null; committer: string | null; verified: boolean };
const DEPENDABOT: Commit = { author: "dependabot[bot]", committer: "web-flow", verified: true };
const PERSON: Commit = { author: "octocat", committer: "octocat", verified: true };

interface Fake {
	commits: Commit[];
	/** The PR's own commit count when it disagrees with `commits`. */
	commitCount?: number;
	author: string;
	source: string | null;
	state: string;
	files: File[];
	/** `changed_files` when it disagrees with `files`. */
	count?: number;
	checks: string[];
	rules: object[];
	/** What the PR becomes once its files are listed. */
	shift?: Partial<Fake> & { sha?: string; base?: string };
}

let fake: Fake;
let output: string;

beforeEach(() => {
	fake = {
		author: "dependabot[bot]",
		source: "acme/widget",
		state: "open",
		files: [{ filename: "Cargo.lock" }],
		commits: [DEPENDABOT],
		checks: ["CI"],
		rules: [],
	};
	let listed = false;
	const dir = tempDir();
	output = join(dir, "output");
	writeFileSync(output, "");
	stubEnv("GH_TOKEN", "test-token");
	stubEnv("XDG_CACHE_HOME", dir);
	stubEnv("XDG_STATE_HOME", dir);
	stubEnv("GITHUB_OUTPUT", output);
	stubGlobal("fetch", async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.pathname === PULL) {
			const now = { sha: HEAD, base: "main", ...fake, ...(listed ? fake.shift : {}) };
			return Response.json({
				state: now.state,
				user: { login: now.author },
				changed_files: now.count ?? now.files.length,
				commits: now.commitCount ?? now.commits.length,
				head: { sha: now.sha, repo: now.source && { full_name: now.source } },
				base: { ref: now.base },
			});
		}
		if (url.pathname === `${PULL}/files`) {
			listed = true;
			const page = Number(url.searchParams.get("page") ?? 1);
			const more = page * 100 < fake.files.length;
			return Response.json(fake.files.slice((page - 1) * 100, page * 100), {
				headers: more
					? { link: `<https://api.github.com${PULL}/files?per_page=100&page=${page + 1}>; rel="next"` }
					: {},
			});
		}
		if (url.pathname === `${PULL}/commits`)
			return Response.json(
				fake.commits.map(({ author, committer, verified }, index) => ({
					sha: String(index).repeat(40),
					author: author && { login: author },
					committer: committer && { login: committer },
					commit: { verification: { verified } },
				})),
			);
		if (url.pathname === "/repos/acme/widget/branches/main")
			return Response.json({
				protected: true,
				protection: {
					enabled: true,
					required_status_checks: { checks: fake.checks.map((context) => ({ context, app_id: null })) },
				},
			});
		if (url.pathname === "/repos/acme/widget/rules/branches/main") return Response.json(fake.rules);
		return Response.json({ message: "Not Found" }, { status: 404 });
	});
});

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

async function classify(change: Partial<Fake> = {}, ...args: string[]) {
	Object.assign(fake, change);
	let stdout = "";
	let stderr = "";
	const out = {
		stdout: (text: string) => {
			stdout += text;
		},
		stderr: (text: string) => {
			stderr += text;
		},
	};
	const code = await main(["pr", "classify-bot", URL_, "--head", HEAD, ...args], out);
	if (stdout.startsWith("{")) described(botAction, JSON.parse(stdout));
	return { code, stdout, stderr };
}

async function lands(change: Partial<Fake>, ...args: string[]) {
	expect(await classify(change, ...args)).toEqual({ code: 0, stdout: '{"action":"request_landing"}\n', stderr: "" });
}

async function handsOff(change: Partial<Fake>, reason: string, ...args: string[]) {
	const { code, stdout } = await classify(change, ...args);
	expect(code).toBe(0);
	expect(JSON.parse(stdout)).toEqual({ action: "writer_handoff", reason: expect.stringContaining(reason) });
}

async function fails(change: Partial<Fake>, message: string) {
	const { code, stdout, stderr } = await classify(change, "--github-output");
	expect({ code, stdout, output: readFileSync(output, "utf8") }).toEqual({ code: 1, stdout: "", output: "" });
	expect(stderr).toContain(message);
}

describe("dependabot", () => {
	test("lands an update, reading every page of files", () =>
		lands({ files: Array.from({ length: 250 }, (_, index) => ({ filename: `crates/${index}/Cargo.toml` })) }));

	test.each([".github/workflows/ci.yml", ".github/actions/setup/action.yml", ".GitHub/Workflows/ci.yml"])(
		"hands off %s",
		(filename) => handsOff({ files: [{ filename: "Cargo.lock" }, { filename }] }, filename),
	);

	test.each([
		{ filename: ".github/workflows/ci.yml", previous_filename: "ci.yml" },
		{ filename: "ci.yml", previous_filename: ".github/workflows/ci.yml" },
	])("hands off a rename across .github/workflows/", (file) => handsOff({ files: [file] }, ".github/workflows/ci.yml"));

	test("hands off a denied path, whichever pattern matches", async () => {
		const files = [{ filename: "test/smoke/flake.lock" }];
		await handsOff({ files }, "--deny test/smoke/flake.lock", "--deny", "docs/", "test/smoke/flake.lock");
		await handsOff({ files }, "--deny **/flake.lock", "--deny=docs/", "--deny=**/flake.lock");
		await lands({ files }, "--deny=docs/");
	});

	test("a backslash cannot move a path out of a guarded directory", () =>
		handsOff({ files: [{ filename: ".github/workflows/a\\..\\..\\..\\x" }] }, "protected"));
});

describe("a commit the bot did not make hands off", () => {
	test.each([
		["a person's push", [DEPENDABOT, PERSON]],
		["a person's amend", [{ ...PERSON, author: DEPENDABOT.author }]],
		["an unsigned lookalike", [{ ...DEPENDABOT, verified: false }]],
	] as [string, Commit[]][])("%s", (_, commits) => handsOff({ commits }, "dependabot[bot] did not make"));
});

describe("the base", () => {
	test("hands off without a merge queue or required check", () =>
		handsOff({ checks: [], rules: [{ type: "pull_request" }] }, "no merge queue"));
	test("lands on a merge queue alone", () => lands({ checks: [], rules: [{ type: "merge_queue" }] }));
	test("lands on a ruleset's required check alone", () =>
		lands({
			checks: [],
			rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "quest land" }] } }],
		}));
});

describe("fails closed on", () => {
	test.each(["octocat", "moq-bot[bot]"])("another author, %s", (author) => fails({ author }, `is by ${author}`));
	test("a fork", () => fails({ source: "octocat/widget" }, "comes from octocat/widget"));
	test("a deleted fork", () => fails({ source: null }, "comes from a deleted fork"));
	test("a closed PR", () => fails({ state: "closed" }, "is not open"));
	test("a moved head", () => fails({ shift: { sha: "b".repeat(40) } }, "head moved"));
	test("a file count that shifts", () => fails({ shift: { count: 2 } }, "files changed from 1 to 2"));
	test("a retarget", () => fails({ shift: { base: "dev" } }, "base changed from main to dev"));
	test("a short listing", () => fails({ count: 2 }, "changes 2 files, but GitHub listed 1"));
	test("a short commit listing", () => fails({ commitCount: 251 }, "has 251 commits, but GitHub listed 1"));
	test("3,000 files", () => fails({ count: 3000 }, "at or above the 3000"));
	test("no files", () => fails({ count: 0 }, "no changed files"));
});

describe("arguments and output", () => {
	test("--github-output writes the outcome and escapes the notice", async () => {
		expect(await classify({}, "--github-output")).toMatchObject({
			code: 0,
			stdout: "The update can request landing\n",
		});
		expect(readFileSync(output, "utf8")).toBe("request_landing=true\n");
		writeFileSync(output, "");
		const { code, stdout } = await classify(
			{ files: [{ filename: "a\n::error::%b" }] },
			"--github-output",
			"--deny=a*",
		);
		expect(code).toBe(0);
		expect(stdout).toMatch(/^::notice::.*a%0A::error::%25b.*quest merge .*\n$/);
		expect(stdout).toContain(`quest merge ${URL_} --land ${HEAD}`);
		expect(readFileSync(output, "utf8")).toBe("request_landing=false\n");
	});

	test("refuses a short or uppercase head, a bad pattern, and no $GITHUB_OUTPUT", async () => {
		for (const head of ["abc", "A".repeat(40)]) expect((await classify({}, "--head", head)).code).toBe(2);
		expect((await classify({}, "--deny", "/flake.lock")).code).toBe(2);
		stubEnv("GITHUB_OUTPUT", "");
		expect((await classify({}, "--github-output")).code).toBe(2);
	});
});

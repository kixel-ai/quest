// `classifyBot` against a fake GitHub: which bot PRs may request their own landing.
import { beforeEach, describe, expect, test } from "bun:test";
import { GitHubReader } from "@kixel-ai/quest-github/client";
import { classifyBot } from "../src/pr/bot";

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
	/** The last commit SHA when GitHub's commit listing is stale. */
	commitHead?: string;
	checks: string[];
	rules: object[];
	/** What the PR becomes once its files are listed. */
	shift?: Partial<Fake> & { sha?: string; base?: string };
}

let fake: Fake;
let answer: (input: string | URL | Request) => Promise<Response>;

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
	answer = async (input) => {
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
		if (url.pathname === `${PULL}/commits`)
			return Response.json(
				fake.commits.map(({ author, committer, verified }, index) => ({
					sha: index === fake.commits.length - 1 ? (fake.commitHead ?? HEAD) : String(index).repeat(40),
					author: author && { login: author },
					committer: committer && { login: committer },
					commit: { verification: { verified } },
				})),
			);
		if (url.pathname === `${PULL.replace(/\/pulls\/7$/, "")}/compare/${encodeURIComponent("main...")}${HEAD}`) {
			listed = true;
			return Response.json({ files: fake.files });
		}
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
	};
});

async function classify(change: Partial<Fake> = {}, ...deny: string[]) {
	Object.assign(fake, change);
	const github = new GitHubReader({
		readToken: "test-token",
		quota: "fail",
		fetch: answer as typeof fetch,
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
	});
	return classifyBot(github, { owner: "acme", repo: "widget", number: 7 }, { head: HEAD, deny });
}

async function lands(change: Partial<Fake>, ...deny: string[]) {
	expect(await classify(change, ...deny)).toEqual({ action: "request_landing", base: "main" });
}

async function handsOff(change: Partial<Fake>, reason: string, ...deny: string[]) {
	expect(await classify(change, ...deny)).toEqual({
		action: "writer_handoff",
		reason: expect.stringContaining(reason),
	});
}

async function fails(change: Partial<Fake>, message: string) {
	await expect(classify(change)).rejects.toThrow(message);
}

describe("dependabot", () => {
	test("lands an update below GitHub's compare limit", () =>
		lands({ files: Array.from({ length: 250 }, (_, index) => ({ filename: `crates/${index}/Cargo.toml` })) }));

	test.each([".github/workflows/ci.yml", ".github/actions/setup/action.yml", ".GitHub/Workflows/ci.yml"])(
		"hands off %s",
		(filename) => handsOff({ files: [{ filename: "Cargo.lock" }, { filename }] }, filename),
	);

	test.each([
		{ filename: ".github/workflows/ci.yml", previous_filename: "ci.yml" },
		{ filename: "ci.yml", previous_filename: ".github/workflows/ci.yml" },
	])("hands off a rename across .github/workflows/", (file) => handsOff({ files: [file] }, ".github/workflows/ci.yml"));

	test.each([
		{ filename: "AGENTS.md" },
		{ filename: "packages/cli/assets/context/rust.md" },
		{ filename: "docs/old.md", previous_filename: "AGENTS.md" },
	])("hands off agent rules: %j", (file) => handsOff({ files: [file] }, "steers agents"));

	test("hands off a denied path, whichever pattern matches", async () => {
		const files = [{ filename: "test/smoke/flake.lock" }];
		await handsOff({ files }, "--deny test/smoke/flake.lock", "docs/", "test/smoke/flake.lock");
		await handsOff({ files }, "--deny **/flake.lock", "docs/", "**/flake.lock");
		await lands({ files }, "docs/");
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
	test("a stale commit listing", () => fails({ commitHead: "b".repeat(40) }, "commit listing does not end"));
	test("no files", () => fails({ count: 0 }, "no changed files"));
});

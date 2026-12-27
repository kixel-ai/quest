// `classifyBot` against a fake GitHub: which bot PRs may request their own landing.
import { beforeEach, describe, expect, test } from "bun:test";
import { GitHubReader } from "@kixel-ai/quest-github/client";
import { type BotRules, classifyBot } from "../src/bot";

const HEAD = "a".repeat(40);
const PULL = "/repos/acme/widget/pulls/7";

type File = { filename: string; previous_filename?: string };
type Commit = { author: string | null; committer: string | null; verified: boolean; message?: string };

/** A commit message as Dependabot writes it, updating one dependency for each of `sizes`, null for one it cannot size. */
const message = (...sizes: (string | null)[]) =>
	[
		"chore(deps): bump the cargo group with updates\n\nBumps the cargo group.\n",
		"---\nupdated-dependencies:",
		...sizes.map(
			(size, index) =>
				`- dependency-name: "@scope/dep-${index}"\n  dependency-version: 1.2.3\n  dependency-type: direct:production${
					size === null ? "" : `\n  update-type: version-update:semver-${size}`
				}\n  dependency-group: cargo`,
		),
		"...\n\nSigned-off-by: dependabot[bot] <support@github.com>",
	].join("\n");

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
		files: [{ filename: "Cargo.toml" }],
		commits: [DEPENDABOT],
		checks: ["quest land"],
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
				fake.commits.map(({ author, committer, verified, message: text = message("minor", "patch") }, index) => ({
					sha: index === fake.commits.length - 1 ? (fake.commitHead ?? HEAD) : String(index).repeat(40),
					author: author && { login: author },
					committer: committer && { login: committer },
					commit: { message: text, verification: { verified } },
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

async function classify(change: Partial<Fake> = {}, rules: Partial<BotRules> = {}) {
	Object.assign(fake, change);
	const github = new GitHubReader({
		readToken: "test-token",
		quota: "fail",
		fetch: answer as typeof fetch,
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
	});
	const pr = { owner: "acme", repo: "widget", number: 7 };
	return classifyBot(github, pr, HEAD, { deny: [], allow: [], allowMajor: false, ...rules });
}

async function lands(change: Partial<Fake>, rules?: Partial<BotRules>) {
	expect(await classify(change, rules)).toEqual({ action: "request_landing", base: "main" });
}

async function handsOff(change: Partial<Fake>, reason: string, rules?: Partial<BotRules>) {
	expect(await classify(change, rules)).toEqual({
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
		(filename) => handsOff({ files: [{ filename: "Cargo.toml" }, { filename }] }, filename, { allow: ["**"] }),
	);

	test.each([
		{ filename: ".github/workflows/ci.yml", previous_filename: "ci.yml" },
		{ filename: "ci.yml", previous_filename: ".github/workflows/ci.yml" },
	])("hands off a rename across .github/workflows/", (file) => handsOff({ files: [file] }, ".github/workflows/ci.yml"));

	test.each([
		{ filename: "AGENTS.md" },
		{ filename: "packages/cli/assets/context/rust.md" },
		{ filename: "docs/old.md", previous_filename: "AGENTS.md" },
	])("hands off agent rules: %j", (file) => handsOff({ files: [file] }, "steers agents", { allow: ["**"] }));

	test.each([
		{ filename: "CODEOWNERS" },
		{ filename: ".github/CODEOWNERS" },
		{ filename: "docs/CODEOWNERS" },
		{ filename: "owners.txt", previous_filename: ".github/CODEOWNERS" },
	])("hands off code owners, whatever is allowed: %j", (file) =>
		handsOff({ files: [file] }, "sets the repository's code owners", { allow: ["**"], allowMajor: true }),
	);

	test("hands off a denied path, whichever pattern matches, even one allowed", async () => {
		const files = [{ filename: "test/smoke/flake.lock" }];
		for (const pattern of ["test/smoke/flake.lock", "**/flake.lock"])
			await handsOff({ files }, `--deny ${pattern}`, { deny: ["docs/", pattern], allow: ["**"] });
		await lands({ files }, { deny: ["docs/"], allow: ["**/flake.lock"] });
	});

	test.each([
		"flake.lock",
		"nix/shell.nix",
		"bun.lock",
		"bun.lockb",
		"web/package-lock.json",
		"npm-shrinkwrap.json",
		"pnpm-lock.yaml",
		"yarn.lock",
		"crates/a/Cargo.lock",
		"uv.lock",
		"poetry.lock",
		"Pipfile.lock",
		"Gemfile.lock",
		"web/Yarn.LOCK",
	])("hands off %s until its path is allowed", async (filename) => {
		const files = [{ filename: "manifest.toml" }, { filename }];
		await handsOff({ files }, `it changes ${filename}`);
		await handsOff({ files }, "no --allow pattern matches it", { allow: ["elsewhere/"], allowMajor: true });
		await lands({ files }, { allow: [filename] });
	});

	test("one allowed lockfile does not allow another, nor either side of a rename the other", async () => {
		const allow = ["Cargo.lock"];
		await handsOff({ files: [{ filename: "Cargo.lock" }, { filename: "bun.lock" }] }, "bun.lock", { allow });
		await handsOff({ files: [{ filename: "Cargo.lock", previous_filename: "a/Cargo.lock" }] }, "a/Cargo.lock", {
			allow,
		});
	});

	test("a backslash cannot move a lockfile into an allowed directory", () =>
		handsOff({ files: [{ filename: "web\\..\\Cargo.lock" }] }, "no --allow", { allow: ["web*"] }));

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

describe("a bump", () => {
	const commit = (text: string): Commit => ({ ...DEPENDABOT, message: text });

	test("lands when every dependency's is minor or patch", () =>
		lands({ commits: [commit(message("minor")), commit(message("patch", "minor"))] }));

	test.each<[string, Commit[], string]>([
		["a major", [commit(message("major"))], "it bumps @scope/dep-0 by a major version"],
		["a major among others", [commit(message("patch", "major"))], "it bumps @scope/dep-1 by a major version"],
		["a major in an earlier commit", [commit(message("major")), DEPENDABOT], "major version"],
		["one of no stated size", [commit(message("patch", null))], "does not say whether its bump of @scope/dep-1"],
		["one of an unknown size", [commit(message("huge"))], "does not say whether"],
		["a message with no metadata", [commit("chore(deps): bump a from 1.0.0 to 1.0.1")], "does not list what"],
		["metadata listing nothing", [commit(message())], "does not list what"],
		["metadata that never ends", [commit(message("minor").replace("\n...\n", "\n"))], "does not list what"],
		["metadata that is not YAML", [commit("---\nupdated-dependencies:\n- {\n...\n")], "does not list what"],
		["metadata given twice", [commit(`${message("major")}\n${message("minor")}`)], "does not list what"],
	])("hands off %s until majors are allowed", async (_, commits, reason) => {
		await handsOff({ commits }, reason, { allow: ["**"] });
		await handsOff({ commits }, "--allow-major is off");
		await lands({ commits }, { allowMajor: true });
	});
});

describe("the base", () => {
	test.each<[string, string[]]>([
		["no check", []],
		["only another check", ["CI"]],
	])("hands off when it requires %s", (_, checks) =>
		handsOff({ checks, rules: [{ type: "pull_request" }] }, "main does not require quest land"),
	);
	test("hands off on GitHub's merge queue, even beside the watcher's check and with all allowed", () =>
		handsOff({ rules: [{ type: "merge_queue" }] }, "GitHub's merge queue", { allow: ["**"], allowMajor: true }));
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

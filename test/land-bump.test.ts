// The pin bump pass against a fake GitHub and a local target repository, with the host's Nix and quest faked.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

import { beforeEach, describe, expect, mock, test, vi } from "bun:test";

import { GitHub, type GitHubDependencies, requirements } from "../packages/core/src/github/client";
import { land } from "../packages/cli/src/hold";
import { Refusal } from "../packages/core/src/core";
import {
	BUMP_BRANCH,
	type BumpContext,
	type BumpTools,
	bumpBody,
	bumpPass,
	DISK_ATTEMPTS,
	latestRelease,
	discoverTargets,
	hostTools,
	latestRuns,
	pullRequestTriggered,
	requestRegate,
	unpin,
} from "../packages/cli/src/land-bump";
import { questInput } from "../packages/cli/src/quest-pins";
import { configure, eventFile, GIT_SETTINGS, readRemote, tempDir } from "./fixture";
import { mocked } from "./stubs";

mock.module("../packages/cli/src/hold", () => ({ land: vi.fn(async () => {}) }));
const landed = mocked(land);

const SOURCE = { owner: "moq-dev", repo: "quest" };
const OLD = "1".repeat(40);
const NEW = "2".repeat(40);

/** A release whose tag `v1.0.0` names `sha`. */
const release = (sha: string) => ({ tag: "v1.0.0", sha });

/** A flake.lock whose root input `quest` locks the source at `rev`, pinned in its URL when `pinned`. */
function lockFile(rev: string, pinned: boolean): string {
	const original = { owner: "moq-dev", repo: "quest", type: "github", ...(pinned ? { rev } : {}) };
	return `${JSON.stringify(
		{
			nodes: {
				nixpkgs: { locked: { type: "github", owner: "NixOS", repo: "nixpkgs", rev: "9".repeat(40) } },
				quest_2: { locked: { type: "github", owner: "moq-dev", repo: "quest", rev }, original },
				root: { inputs: { nixpkgs: "nixpkgs", quest: "quest_2", follows: ["nixpkgs"] } },
			},
			root: "root",
			version: 7,
		},
		null,
		2,
	)}\n`;
}

const flakeNix = (rev?: string) =>
	`{\n  inputs.quest.url = "github:moq-dev/quest${rev ? `/${rev}` : ""}";\n  outputs = { ... }: { };\n}\n`;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** The target's repository, its `main` pinning the source at `OLD` in flake.nix's URL. */
function target(): { remote: string; base: string } {
	const work = tempDir();
	git(work, "init", "--quiet", "--initial-branch=main");
	configure(work, GIT_SETTINGS);
	writeFileSync(join(work, "flake.nix"), flakeNix(OLD));
	writeFileSync(join(work, "flake.lock"), lockFile(OLD, true));
	git(work, "add", ".");
	git(work, "commit", "--quiet", "-m", "init");
	const remote = tempDir();
	git(remote, "clone", "--quiet", "--bare", work, ".");
	configure(remote, { "uploadpack.allowAnySHA1InWant": "true" });
	return { remote: `file://${remote}`, base: git(work, "rev-parse", "HEAD") };
}

interface World {
	target: { owner: string; repo: string };
	remote: string;
	base: string;
	pulls: {
		number: number;
		head: string;
		state: string;
		draft: boolean;
		auto_merge: unknown;
		body?: string;
		base?: string;
	}[];
	rules: { type: string }[] | "free";
	allowAutoMerge: boolean;
	/** Each check on a head, as `statusCheckRollup` contexts. */
	checks: Record<string, Record<string, unknown>[]>;
	/** Each check suite on a head. */
	suites: Record<string, { status: string; latest_check_runs_count: number; app: { slug: string } }[]>;
	/** Each workflow run on a head. */
	runs: Record<string, { status: string; conclusion: string | null; [field: string]: unknown }[]>;
	requests: string[];
	/** Each comment posted, by its body. */
	comments: string[];
	/** The flake.lock GitHub serves on `main`, when it differs from the remote's. */
	lock?: string;
	/** How GitHub compares a PR's shown head with the recorded one, `diverged` unless set. */
	compare?: string;
}

function deps(world: World): GitHubDependencies {
	const path = `/repos/${world.target.owner}/${world.target.repo}`;
	const json = (value: unknown, status = 200) => Response.json(value, { status });
	return {
		token: "test",
		quota: "wait",
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: (async (input: URL, init?: RequestInit) => {
			const url = new URL(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			world.requests.push(`${method} ${url.pathname}${url.search}`);
			if (url.pathname === "/graphql") {
				const query = String(body.query);
				if (query.includes("statusCheckRollup")) {
					const nodes = world.checks[body.variables.oid] ?? [];
					return json({
						data: {
							repository: {
								object: {
									statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: false } } },
								},
							},
						},
					});
				}
				const mutation = /mutation[^{]*\{\s*(\w+)/.exec(query)?.[1];
				const pull = world.pulls.find((candidate) => `PR_${candidate.number}` === body.variables.id)!;
				if (mutation === "disablePullRequestAutoMerge") pull.auto_merge = null;
				if (mutation === "convertPullRequestToDraft") pull.draft = true;
				if (mutation === "markPullRequestReadyForReview") pull.draft = false;
				return json({ data: {} });
			}
			if (url.pathname === "/installation/repositories")
				return json({ repositories: [{ owner: { login: world.target.owner }, name: world.target.repo }] });
			if (url.pathname === path) return json({ default_branch: "main", allow_auto_merge: world.allowAutoMerge });
			if (url.pathname === `${path}/git/ref/heads/main`) return json({ object: { sha: world.base } });
			if (url.pathname === `${path}/contents/flake.lock`) {
				const text =
					world.lock ??
					git(
						world.remote.slice("file://".length),
						"show",
						`${url.searchParams.get("ref") ?? "main"}:flake.lock`,
					);
				return json({ content: Buffer.from(text).toString("base64") });
			}
			if (url.pathname === `${path}/actions/runs`) {
				const listed = world.runs[url.searchParams.get("head_sha")!] ?? [];
				return json({ total_count: listed.length, workflow_runs: listed });
			}
			const suites = new RegExp(`^${path}/commits/(\\w+)/check-suites$`).exec(url.pathname);
			if (suites) {
				const listed = world.suites[suites[1]] ?? [];
				return json({ total_count: listed.length, check_suites: listed });
			}
			if (url.pathname.startsWith(`${path}/compare/`)) return json({ status: world.compare ?? "diverged" });
			if (url.pathname === `${path}/branches/main`) return json({ protection: { enabled: false } });
			if (url.pathname === `${path}/rules/branches/main`) {
				if (world.rules === "free")
					return json(
						{ message: "Upgrade to GitHub Pro or make this repository public to enable this feature." },
						403,
					);
				return json(world.rules);
			}
			const view = (pull: World["pulls"][number]) => ({
				number: pull.number,
				node_id: `PR_${pull.number}`,
				state: pull.state,
				draft: pull.draft,
				auto_merge: pull.auto_merge,
				head: { sha: pull.head },
				base: { ref: pull.base ?? "main" },
			});
			if (url.pathname === `${path}/pulls` && method === "GET") {
				expect(url.searchParams.get("head")).toBe(`${world.target.owner}:${BUMP_BRANCH}`);
				return json(world.pulls.filter((pull) => pull.state === "open").map(view));
			}
			if (url.pathname === `${path}/pulls` && method === "POST") {
				const head = git(world.remote.slice("file://".length), "rev-parse", body.head);
				const pull = { number: 7, head, state: "open", draft: body.draft, auto_merge: null, body: body.body };
				world.pulls.push(pull);
				return json(view(pull), 201);
			}
			const number = /\/(?:pulls|issues)\/(\d+)/.exec(url.pathname)?.[1];
			const pull = world.pulls.find((candidate) => candidate.number === Number(number));
			if (pull && url.pathname === `${path}/pulls/${number}`) {
				if (method === "PATCH") {
					if (body.state) pull.state = body.state;
					if (body.base) pull.base = body.base;
					if (body.body) pull.body = body.body;
					if (body.body) pull.head = git(world.remote.slice("file://".length), "rev-parse", BUMP_BRANCH);
				}
				return json(view(pull));
			}
			if (pull && url.pathname === `${path}/issues/${number}/comments`) {
				if (method === "GET") return json([]);
				world.comments.push(body.body);
				return json({ id: 1 }, 201);
			}
			throw new Error(`unexpected request ${method} ${url.pathname}`);
		}) as typeof fetch,
	};
}

/** Each release's SHA256SUMS the fake tools serve: the Windows asset's digest changes with the tag. */
const SUMS: Record<string, string> = {
	"v0.9.0": `${"a".repeat(64)}  quest-x86_64-pc-windows-msvc.zip\n${"b".repeat(64)}  quest-installer.sh\n`,
	"v1.0.0": `${"c".repeat(64)}  quest-x86_64-pc-windows-msvc.zip\n${"d".repeat(64)}  quest-installer.sh\n`,
};

/** Tools that lock as Nix would and a quest whose `init` writes a stub and whose `check --fix` passes unless told. */
function tools(findings?: string): BumpTools & { locks: string[] } {
	const locks: string[] = [];
	return {
		locks,
		sums: async (tag) => SUMS[tag],
		lock: (checkout, input, url) => {
			locks.push(`${input} ${url}`);
			const rev = url.split("/").at(-1)!;
			writeFileSync(join(checkout, "flake.lock"), lockFile(rev, false));
		},
		quest: (sha) => `quest-${sha}`,
		run: (quest, checkout, args) => {
			if (args[0] === "init") writeFileSync(join(checkout, "stub.md"), `${quest}\n`);
			return findings !== undefined && args[0] === "check"
				? { status: 1, output: findings }
				: { status: 0, output: "" };
		},
	};
}

/** A context whose clock, read once a pass, moves a minute each pass, as the daemon's passes do. */
function context(world: World, faked = tools(), gate?: string): BumpContext {
	let clock = 0;
	return {
		source: SOURCE,
		gate,
		now: () => (clock += 60_000),
		installations: async () => [deps(world)],
		state: tempDir(),
		reader: async () => "reader",
		tools: faked,
		free: () => Number.MAX_SAFE_INTEGER,
		connect: () => ({ remote: world.remote, deps: deps(world), token: async () => "push", read: readRemote }),
	};
}

function world(overrides: Partial<World> = {}): World {
	const { remote, base } = target();
	return {
		target: { owner: "moq-dev", repo: "widget" },
		remote,
		base,
		pulls: [],
		rules: [{ type: "merge_queue" }],
		allowAutoMerge: true,
		checks: {},
		suites: {},
		runs: {},
		requests: [],
		comments: [],
		...overrides,
	};
}

const bare = (world: World) => world.remote.slice("file://".length);

/** Commit `files` onto the target's `main` and move its base there. */
function commitBase(target: World, files: Record<string, string>): void {
	const work = tempDir();
	git(work, "clone", "--quiet", bare(target), ".");
	configure(work, GIT_SETTINGS);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(work, path)), { recursive: true });
		writeFileSync(join(work, path), text);
	}
	git(work, "add", ".");
	git(work, "commit", "--quiet", "-m", "files");
	git(work, "push", "--quiet", "origin", "HEAD:main");
	target.base = git(work, "rev-parse", "HEAD");
}

/** A Windows job's step that installs the quest release `tag`, whose Windows asset has digest `sha256`. */
const nightly = (tag: string, sha256: string) =>
	`jobs:\n  windows:\n    steps:\n      - name: Install quest\n        env:\n          QUEST_TAG: ${tag}\n          QUEST_SHA256: "${sha256}" # SHA256SUMS\n        run: curl -fsSLo quest.zip "https://github.com/moq-dev/quest/releases/download/$QUEST_TAG/quest-x86_64-pc-windows-msvc.zip"\n`;

beforeEach(() => landed.mockClear());

/** A workflow run as `GET /actions/runs` lists it, before its status. */
const STARTED = { id: 1, workflow_id: 10, event: "push", check_suite_id: 100, run_started_at: "2026-11-12T12:00:00Z" };

describe("questInput", () => {
	test("finds the one root input locking the source, skipping follows and other inputs", () => {
		expect(questInput(JSON.parse(lockFile(OLD, true)), SOURCE)).toEqual({
			input: "quest",
			locked: OLD,
			pinned: OLD,
		});
		expect(questInput(JSON.parse(lockFile(OLD, false)), { owner: "Moq-Dev", repo: "Quest" })).toEqual({
			input: "quest",
			locked: OLD,
		});
	});

	test("reports a tag in the URL as a pin, which `nix flake update` would resolve again", () => {
		const lock = JSON.parse(lockFile(OLD, false));
		lock.nodes.quest_2.original.ref = "v1.0.0";
		expect(questInput(lock, SOURCE)).toEqual({ input: "quest", locked: OLD, pinned: "v1.0.0" });
	});

	test("fails on a lock with no such input, or more than one", () => {
		expect(() => questInput(JSON.parse(lockFile(OLD, false)), { owner: "moq-dev", repo: "other" })).toThrow(
			"0 root inputs",
		);
		const lock = JSON.parse(lockFile(OLD, false));
		lock.nodes.root.inputs.again = "quest_2";
		expect(() => questInput(lock, SOURCE)).toThrow("2 root inputs");
	});
});

describe("unpin", () => {
	test("drops the revision from the source's URL", () => {
		expect(unpin(flakeNix(OLD), SOURCE, OLD)).toBe(flakeNix());
	});

	test("drops a tag from the source's URL", () => {
		expect(unpin(flakeNix("v1.0.0"), SOURCE, "v1.0.0")).toBe(flakeNix());
	});

	test("drops a ref from the source's query", () => {
		const url = (query: string) => flakeNix().replace('"github:moq-dev/quest"', `"github:moq-dev/quest${query}"`);
		expect(unpin(url("?ref=main"), SOURCE, "main")).toBe(flakeNix());
		expect(unpin(url("?dir=nix&ref=main"), SOURCE, "main")).toBe(url("?dir=nix"));
		expect(unpin(url("?ref=main&dir=nix"), SOURCE, "main")).toBe(url("?dir=nix"));
	});

	test("matches the source's name in any case", () => {
		expect(unpin(flakeNix(OLD).replace("moq-dev/quest", "Moq-Dev/Quest"), SOURCE, OLD)).toBe(flakeNix());
	});

	test("fails unless the pinned URL appears exactly once", () => {
		expect(() => unpin(flakeNix(), SOURCE, OLD)).toThrow("0 times");
		expect(() => unpin(flakeNix(OLD) + flakeNix(OLD), SOURCE, OLD)).toThrow("2 times");
	});
});

test("bumpBody waits on a maintainer only for findings", () => {
	const options = {
		source: SOURCE,
		input: "quest",
		from: OLD,
		to: NEW,
		tag: "v1.0.0",
		unpinned: false,
		pins: [],
		changed: ["flake.lock"],
	};
	expect(bumpBody(options)).toContain("to release v1.0.0 (`2222222`)");
	expect(bumpBody(options)).not.toContain("## Waiting");
	// It records no review, which a maintainer's fix would need.
	expect(bumpBody(options)).not.toContain("## Review");
	expect(bumpBody({ ...options, findings: "quest/a.md: <bad>" })).toContain(
		"## Waiting\n\n- Maintainer (action): the bump found problems",
	);
	expect(bumpBody({ ...options, findings: "quest/a.md: <bad>" })).toContain("&lt;bad>");
	expect(bumpBody(options)).toContain("lands it with no review");
});

test("bumpBody states that a high bump needs a review, and never that it lands without one", () => {
	const body = bumpBody({
		source: SOURCE,
		input: "quest",
		from: OLD,
		to: NEW,
		tag: "v1.0.0",
		unpinned: false,
		pins: [".github/workflows/nightly.yml"],
		changed: ["flake.lock", ".github/workflows/nightly.yml", "stub.md"],
		high: "it changes flake.lock, which is always high: it supplies the release shell",
	});
	expect(body).toContain("## Waiting\n\n- Maintainer (action): this bump is high, since it changes flake.lock");
	expect(body).toContain("`quest review`");
	expect(body).not.toContain("no review");
	expect(body).toContain("pins in `.github/workflows/nightly.yml` to v1.0.0");
	expect(body).toContain("changed `stub.md`.");
});

describe("latestRelease", () => {
	const github = (releases: Record<string, string>) =>
		new GitHub({
			...deps(world()),
			fetch: (async (input: string | URL | Request) => {
				const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
				if (path === "/repos/moq-dev/quest/releases/latest") {
					const [tag] = Object.keys(releases);
					return tag === undefined ? new Response("{}", { status: 404 }) : Response.json({ tag_name: tag });
				}
				const commit = /^\/repos\/moq-dev\/quest\/commits\/(.+)$/.exec(path);
				if (commit) return Response.json({ sha: releases[decodeURIComponent(commit[1])] });
				return new Response("{}", { status: 500 });
			}) as typeof fetch,
		});

	test("names the latest release's tag and the commit it tags", async () => {
		expect(await latestRelease(github({ "v1.0.0": NEW }), SOURCE)).toEqual({ tag: "v1.0.0", sha: NEW });
	});

	test("is undefined before the first release", async () => {
		expect(await latestRelease(github({}), SOURCE)).toBeUndefined();
	});
});

describe("requirements", () => {
	test("reads no rules from a private repository on GitHub Free", async () => {
		const free = world({ rules: "free" });
		expect(
			(
				await requirements(
					new (await import("../packages/core/src/github/client")).GitHub(deps(free)),
					free.target,
					"main",
				)
			).rules,
		).toEqual([]);
	});
});

describe("bumpPass", () => {
	test("opens a bump PR on a gated base, unpinning the URL, and queues it once", async () => {
		const target = world();
		const ctx = context(target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([
			`bump moq-dev/widget 7 v1.0.0 ${NEW}`,
			"bump landing moq-dev/widget 7",
		]);

		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		expect(git(bare(target), "show", "-s", "--format=%P %an", head)).toBe(`${target.base} moq-bot`);
		expect(git(bare(target), "show", `${head}:flake.nix`)).toBe(flakeNix().trim());
		expect(JSON.parse(git(bare(target), "show", `${head}:flake.lock`)).nodes.quest_2.locked.rev).toBe(NEW);
		expect(git(bare(target), "show", `${head}:stub.md`)).toBe(`quest-${NEW}`);
		expect(target.pulls[0]).toMatchObject({ draft: false });
		expect(target.pulls[0].body).toContain("drops the revision");
		expect(target.pulls[0].body).toContain("changed `stub.md`");
		expect(landed).toHaveBeenCalledTimes(1);
		expect(landed).toHaveBeenCalledWith(
			{ ...target.target, number: 7 },
			{ sha: head, direct: false, check: expect.any(Function) },
			expect.anything(),
		);

		// The next pass at the same commit asks GitHub nothing.
		target.requests.length = 0;
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(target.requests).toEqual([]);
	});

	test("moves an open bump PR forward with a merge, disarming its auto-merge first", async () => {
		const target = world();
		const ctx = context(target);
		await bumpPass(ctx, release(OLD.replace(/1/g, "3")));
		const first = git(bare(target), "rev-parse", BUMP_BRANCH);
		target.pulls[0].auto_merge = { enabled_at: "now" };
		landed.mockClear();

		expect(await bumpPass(ctx, release(NEW))).toEqual([
			`bump moq-dev/widget 7 v1.0.0 ${NEW}`,
			"bump landing moq-dev/widget 7",
		]);
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		expect(git(bare(target), "show", "-s", "--format=%P", head)).toBe(`${first} ${target.base}`);
		expect(JSON.parse(git(bare(target), "show", `${head}:flake.lock`)).nodes.quest_2.locked.rev).toBe(NEW);
		expect(target.pulls[0].auto_merge).toBeNull();
		expect(target.pulls).toHaveLength(1);
		expect(landed).toHaveBeenCalledOnce();
	});

	test("leaves findings --fix cannot resolve as a draft for a maintainer", async () => {
		const target = world();
		expect(await bumpPass(context(target, tools("quest/a.md: broken")), release(NEW))).toEqual([
			`bump moq-dev/widget 7 v1.0.0 ${NEW} waiting`,
		]);
		expect(target.pulls[0]).toMatchObject({ draft: true });
		expect(target.pulls[0].body).toContain("## Waiting");
		expect(target.pulls[0].body).toContain("quest/a.md: broken");
		expect(landed).not.toHaveBeenCalled();
	});

	test("leaves a bump touching a path RISK.md holds high for review, never landing it", async () => {
		const target = world();
		commitBase(target, { "RISK.md": "# Risk\n\n## High\n\n- `flake.lock` - it supplies the release shell\n" });
		const ctx = context(target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([`bump moq-dev/widget 7 v1.0.0 ${NEW} review`]);
		// Ready, not a draft, which GitHub Free's private repositories cannot open.
		expect(target.pulls[0]).toMatchObject({ draft: false });
		expect(target.pulls[0].body).toContain(
			"this bump is high, since it changes flake.lock, which is always high: it supplies the release shell",
		);
		expect(target.pulls[0].body).not.toContain("no review");
		// Later passes at the same release leave it to the maintainer.
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(landed).not.toHaveBeenCalled();
	});

	test("moves a workflow's QUEST_TAG and QUEST_SHA256 pin to the release and its asset's digest", async () => {
		const target = world();
		commitBase(target, { ".github/workflows/nightly.yml": nightly("v0.9.0", "a".repeat(64)) });
		expect(await bumpPass(context(target), release(NEW))).toEqual([`bump moq-dev/widget 7 v1.0.0 ${NEW} review`]);
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		expect(git(bare(target), "show", `${head}:.github/workflows/nightly.yml`)).toBe(
			nightly("v1.0.0", "c".repeat(64)).trimEnd(),
		);
		expect(target.pulls[0].body).toContain("pins in `.github/workflows/nightly.yml` to v1.0.0");
		// Workflows are always high, so the bump waits for a review rather than landing.
		expect(target.pulls[0].body).toContain("since it changes .github/workflows/nightly.yml");
		expect(target.pulls[0]).toMatchObject({ draft: false });
		expect(landed).not.toHaveBeenCalled();
	});

	test("leaves a workflow pin it cannot rewrite exactly as it is, as a finding", async () => {
		const target = world();
		const partial = "jobs:\n  windows:\n    env:\n      QUEST_TAG: v0.9.0\n";
		const unknown = nightly("v0.9.0", "e".repeat(64));
		commitBase(target, { ".github/workflows/a.yml": partial, ".github/workflows/b.yml": unknown });
		expect(await bumpPass(context(target), release(NEW))).toEqual([`bump moq-dev/widget 7 v1.0.0 ${NEW} waiting`]);
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		expect(git(bare(target), "show", `${head}:.github/workflows/a.yml`)).toBe(partial.trimEnd());
		expect(git(bare(target), "show", `${head}:.github/workflows/b.yml`)).toBe(unknown.trimEnd());
		expect(target.pulls[0].body).toContain(".github/workflows/a.yml:4: QUEST_TAG has no QUEST_SHA256");
		expect(target.pulls[0].body).toContain(".github/workflows/b.yml:6: QUEST_SHA256 matches 0 assets");
		expect(target.pulls[0]).toMatchObject({ draft: true });
		expect(landed).not.toHaveBeenCalled();
	});

	test("leaves an open bump carrying a maintainer's commit as it is on a newer release", async () => {
		const target = world();
		const ctx = context(target);
		await bumpPass(ctx, release(OLD.replace(/1/g, "3")));
		const work = tempDir();
		git(work, "clone", "--quiet", "--branch", BUMP_BRANCH, bare(target), ".");
		configure(work, GIT_SETTINGS);
		writeFileSync(join(work, "fix.md"), "maintainer\n");
		git(work, "add", ".");
		git(work, "commit", "--quiet", "-m", "fix");
		git(work, "push", "--quiet", "origin", `HEAD:${BUMP_BRANCH}`);
		const amended = git(work, "rev-parse", "HEAD");
		target.pulls[0].head = amended;
		landed.mockClear();

		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump held moq-dev/widget 7"]);
		expect(git(bare(target), "rev-parse", BUMP_BRANCH)).toBe(amended);
		expect(target.comments.at(-1)).toContain(`${amended}, not `);
		expect(landed).not.toHaveBeenCalled();
		// The release is settled: later passes neither comment again nor push.
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(git(bare(target), "rev-parse", BUMP_BRANCH)).toBe(amended);
	});

	test("counts its own head as its own after a push whose PR update failed", async () => {
		const target = world();
		const ctx = context(target);
		await bumpPass(ctx, release(OLD.replace(/1/g, "3")));
		const fetcher = ctx.connect(target.target).deps.fetch;
		let failed = false;
		ctx.connect = (repository) => {
			const connection = context(target).connect(repository);
			connection.deps.fetch = (async (input: URL, init?: RequestInit) => {
				if (!failed && init?.method === "PATCH") {
					failed = true;
					return new Response("{}", { status: 422 });
				}
				return fetcher(input, init);
			}) as typeof fetch;
			return connection;
		};
		await expect(bumpPass(ctx, release(NEW))).rejects.toThrow();
		const pushed = git(bare(target), "rev-parse", BUMP_BRANCH);
		// The PR shows the pushed head, which the watcher never recorded as landed.
		target.pulls[0].head = pushed;
		expect(await bumpPass(ctx, release(NEW))).toEqual([
			`bump moq-dev/widget 7 v1.0.0 ${NEW}`,
			"bump landing moq-dev/widget 7",
		]);
		expect(git(bare(target), "show", "-s", "--format=%P", BUMP_BRANCH)).toStartWith(pushed);
	});

	test("leaves an open bump with a commit the bot did not make as it is, even with no record of its head", async () => {
		const target = world();
		await bumpPass(context(target), release(OLD.replace(/1/g, "3")));
		const work = tempDir();
		git(work, "clone", "--quiet", "--branch", BUMP_BRANCH, bare(target), ".");
		configure(work, GIT_SETTINGS);
		writeFileSync(join(work, "fix.md"), "maintainer\n");
		git(work, "add", ".");
		git(work, "commit", "--quiet", "-m", "fix");
		git(work, "push", "--quiet", "origin", `HEAD:${BUMP_BRANCH}`);
		const amended = git(work, "rev-parse", "HEAD");
		target.pulls[0].head = amended;

		// A fresh state directory, as after the watcher moved hosts.
		expect(await bumpPass(context(target), release(NEW))).toEqual(["bump held moq-dev/widget 7"]);
		expect(git(bare(target), "rev-parse", BUMP_BRANCH)).toBe(amended);
		expect(target.comments.at(-1)).toContain(`commits the watcher did not make (${amended})`);
	});

	test("closes an open bump PR once the base already pins the commit", async () => {
		const target = world({ lock: lockFile(NEW, false) });
		target.pulls.push({ number: 3, head: target.base, state: "open", draft: false, auto_merge: null });
		expect(await bumpPass(context(target), release(NEW))).toEqual(["bump closed moq-dev/widget 3"]);
		expect(target.pulls[0].state).toBe("closed");
	});

	test("on an ungated base, waits for every check to pass, then merges directly without auto-merge", async () => {
		const target = world({ rules: "free", allowAutoMerge: false });
		const ctx = context(target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([`bump moq-dev/widget 7 v1.0.0 ${NEW}`]);
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		target.checks[head] = [{ __typename: "CheckRun", databaseId: 1, name: "check", status: "IN_PROGRESS" }];
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(landed).not.toHaveBeenCalled();

		// A workflow whose later job has not started yet shows only its passing first job.
		target.checks[head] = [
			{ __typename: "CheckRun", databaseId: 1, name: "check", status: "COMPLETED", conclusion: "SUCCESS" },
		];
		target.suites[head] = [
			{ status: "in_progress", latest_check_runs_count: 1, app: { slug: "ci-app" } },
			{ status: "queued", latest_check_runs_count: 0, app: { slug: "never-reports" } },
		];
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		target.suites[head][0].status = "completed";
		// A queued workflow with no check run yet still holds it.
		target.suites[head].push({ status: "queued", latest_check_runs_count: 0, app: { slug: "github-actions" } });
		target.runs[head] = [{ ...STARTED, status: "queued", conclusion: null }];
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(landed).not.toHaveBeenCalled();

		target.runs[head] = [{ ...STARTED, status: "completed", conclusion: "success" }];
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump landing moq-dev/widget 7"]);
		expect(landed).toHaveBeenCalledTimes(1);
		expect(landed).toHaveBeenCalledWith(
			{ ...target.target, number: 7 },
			{ sha: head, direct: true, check: expect.any(Function) },
			expect.anything(),
		);
	});

	test("on an ungated base, a run a newer run cancelled counts as replaced, not failed", async () => {
		const target = world({ rules: "free", allowAutoMerge: false });
		const ctx = context(target);
		await bumpPass(ctx, release(NEW));
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		// Push and pull_request share a cancel-in-progress group: the pull_request run cancelled the push run,
		// whose later job reported cancelled before the newer run started it.
		const cancelled = {
			id: 1,
			workflow_id: 10,
			event: "push",
			check_suite_id: 100,
			run_started_at: "2026-11-12T12:00:00Z",
		};
		const newer = {
			id: 2,
			workflow_id: 10,
			event: "pull_request",
			check_suite_id: 200,
			run_started_at: "2026-11-12T12:00:01Z",
		};
		const run = (suite: number, id: number, name: string, status: string, conclusion?: string) => ({
			__typename: "CheckRun",
			databaseId: id,
			name,
			status,
			conclusion,
			checkSuite: { databaseId: suite },
		});
		target.runs[head] = [
			{ ...cancelled, status: "completed", conclusion: "cancelled" },
			{ ...newer, status: "in_progress", conclusion: null },
		];
		target.checks[head] = [
			run(100, 1, "check", "COMPLETED", "CANCELLED"),
			run(100, 2, "later", "COMPLETED", "CANCELLED"),
			run(200, 3, "check", "IN_PROGRESS"),
		];
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(landed).not.toHaveBeenCalled();

		target.runs[head][1] = { ...newer, status: "completed", conclusion: "success" };
		target.checks[head] = [
			run(100, 1, "check", "COMPLETED", "CANCELLED"),
			run(100, 2, "later", "COMPLETED", "CANCELLED"),
			run(200, 3, "check", "COMPLETED", "SUCCESS"),
			run(200, 4, "later", "COMPLETED", "SUCCESS"),
		];
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump landing moq-dev/widget 7"]);
	});

	test("latestRuns keeps each workflow's latest run per event, and drops a cancelled run a newer one replaced", () => {
		const runs = [
			{ id: 1, workflow_id: 10, event: "push", conclusion: "failure" },
			{ id: 2, workflow_id: 10, event: "push", conclusion: "success" },
			{ id: 3, workflow_id: 20, event: "push", conclusion: "cancelled" },
			{ id: 4, workflow_id: 20, event: "pull_request", conclusion: "success" },
			{ id: 5, workflow_id: 30, event: "push", conclusion: "failure" },
			{ id: 6, workflow_id: 30, event: "pull_request", conclusion: "success" },
			{ id: 7, workflow_id: 40, event: "push", conclusion: "cancelled" },
		].map((run) => ({ ...run, check_suite_id: run.id * 10, run_started_at: "2026-11-12T12:00:00Z" }));
		// Another event's failure still counts, as does a cancellation nothing replaced.
		expect(latestRuns(runs).map((run) => run.id)).toEqual([2, 4, 5, 6, 7]);
	});

	test("a failed check on an ungated base is left for a maintainer", async () => {
		const target = world({ rules: [] });
		const ctx = context(target);
		await bumpPass(ctx, release(NEW));
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		target.checks[head] = [
			{ __typename: "CheckRun", databaseId: 1, name: "check", status: "COMPLETED", conclusion: "FAILURE" },
		];
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump failed moq-dev/widget 7"]);
		expect(target.requests).toContain("POST /repos/moq-dev/widget/issues/7/comments");
		target.requests.length = 0;
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(target.requests).toEqual([]);
		expect(landed).not.toHaveBeenCalled();
	});

	// Git for Windows checks a symlink out as a plain file unless the user may create links.
	test.skipIf(process.platform === "win32")(
		"refuses a target whose tree has a symlink out of the checkout",
		async () => {
			const target = world();
			const work = tempDir();
			git(work, "clone", "--quiet", bare(target), ".");
			configure(work, GIT_SETTINGS);
			// The checkout's parent, the daemon's own directory, exists; the dangling link would be created on write.
			symlinkSync("..", join(work, "AGENTS.md"));
			symlinkSync("../../nothing", join(work, "CLAUDE.md"));
			symlinkSync("flake.nix", join(work, "inside"));
			git(work, "add", ".");
			git(work, "commit", "--quiet", "-m", "link");
			git(work, "push", "--quiet", "origin", "HEAD:main");
			target.base = git(work, "rev-parse", "HEAD");
			await expect(bumpPass(context(target), release(NEW))).rejects.toThrow(
				"AGENTS.md is a symlink out of the repository",
			);
			expect(target.pulls).toEqual([]);
		},
	);

	// Git for Windows refuses a path with a control character.
	test.skipIf(process.platform === "win32")("refuses an escaping symlink whose name holds a tab", async () => {
		const target = world();
		const work = tempDir();
		git(work, "clone", "--quiet", bare(target), ".");
		configure(work, GIT_SETTINGS);
		mkdirSync(join(work, "quest"));
		symlinkSync("../..", join(work, "quest", "\tescape.md"));
		git(work, "add", ".");
		git(work, "commit", "--quiet", "-m", "link");
		git(work, "push", "--quiet", "origin", "HEAD:main");
		target.base = git(work, "rev-parse", "HEAD");
		await expect(bumpPass(context(target), release(NEW))).rejects.toThrow(
			"escape.md is a symlink out of the repository",
		);
	});

	test("runs quest check --fix on the base's whole history, which names deleted quests", async () => {
		const target = world();
		const work = tempDir();
		git(work, "clone", "--quiet", bare(target), ".");
		configure(work, GIT_SETTINGS);
		writeFileSync(join(work, "second.md"), "second\n");
		git(work, "add", ".");
		git(work, "commit", "--quiet", "-m", "second");
		git(work, "push", "--quiet", "origin", "HEAD:main");
		target.base = git(work, "rev-parse", "HEAD");
		const faked = tools();
		const counts: string[] = [];
		const run = faked.run;
		faked.run = (quest, checkout, args) => {
			if (args[0] === "check") counts.push(git(checkout, "rev-list", "--count", "HEAD"));
			return run(quest, checkout, args);
		};
		const ctx = context(target, faked);
		await bumpPass(ctx, release(NEW));
		expect(counts).toEqual(["2"]);
	});

	test("starts over when the open bump PR closes while the bump is prepared", async () => {
		const target = world();
		const ctx = context(target);
		await bumpPass(ctx, release(OLD.replace(/1/g, "3")));
		const first = git(bare(target), "rev-parse", BUMP_BRANCH);
		const lock = ctx.tools.lock;
		ctx.tools.lock = (...args) => {
			target.pulls[0].state = "closed";
			lock(...args);
		};
		await expect(bumpPass(ctx, release(NEW))).rejects.toThrow("bump PR 7 closed while the bump was prepared");
		expect(git(bare(target), "rev-parse", BUMP_BRANCH)).toBe(first);
	});

	test("retargets an open bump PR at the target's current default branch", async () => {
		const target = world();
		const ctx = context(target);
		await bumpPass(ctx, release(OLD.replace(/1/g, "3")));
		target.pulls[0].base = "old";
		await bumpPass(ctx, release(NEW));
		expect(target.pulls[0].base).toBe("main");
	});

	test.skipIf(process.platform === "win32")("rebuilds a cached quest that Nix's garbage collection removed", () => {
		const dir = tempDir();
		const out = join(dir, "out");
		const calls = join(dir, "calls");
		writeFileSync(
			join(dir, "nix"),
			`#!/bin/sh\necho build >> "${calls}"\nmkdir -p "${out}/bin"\ntouch "${out}/bin/quest"\necho "${out}"\n`,
			{ mode: 0o755 },
		);
		const path = process.env.PATH;
		process.env.PATH = `${dir}${delimiter}${path}`;
		try {
			const host = hostTools(SOURCE, dir);
			const quest = host.quest(NEW, "token");
			expect(host.quest(NEW, "token")).toBe(quest);
			rmSync(out, { recursive: true });
			expect(host.quest(NEW, "token")).toBe(quest);
			expect(existsSync(quest)).toBe(true);
			expect(readFileSync(calls, "utf8")).toBe("build\nbuild\n");
		} finally {
			process.env.PATH = path;
		}
	});

	test("a target that fails does not hold up the others, and the pass reports it", async () => {
		const broken = world({
			target: { owner: "moq-dev", repo: "broken" },
			lock: lockFile(OLD, false).replace(/moq-dev/g, "other"),
		});
		const good = world();
		const ctx = context(good);
		ctx.discovered = { sha: NEW, targets: [broken.target, good.target] };
		ctx.connect = (target) =>
			target.repo === "broken"
				? { remote: broken.remote, deps: deps(broken), token: async () => "push", read: readRemote }
				: { remote: good.remote, deps: deps(good), token: async () => "push", read: readRemote };
		await expect(bumpPass(ctx, release(NEW))).rejects.toThrow("moq-dev/broken: flake.lock has 0 root inputs");
		expect(good.pulls).toHaveLength(1);
		expect(JSON.parse(readFileSync(join(ctx.state, "bump.json"), "utf8"))).toEqual({
			"moq-dev/widget": {
				sha: NEW,
				tag: "v1.0.0",
				pr: 7,
				head: git(bare(good), "rev-parse", BUMP_BRANCH),
				pushed: 120_000,
				event: "opened",
				status: "done",
			},
		});
	});
});

// The gate runs through `launch`, which, like the land fixer, needs Unix process groups, and the watcher needs Nix.
describe.skipIf(process.platform === "win32")("bumpPass with a gate", () => {
	/** Land `files` on the target's `main`, each written executable. */
	function landFiles(target: World, files: Record<string, string>): void {
		const work = tempDir();
		git(work, "clone", "--quiet", bare(target), ".");
		configure(work, GIT_SETTINGS);
		for (const [file, text] of Object.entries(files)) {
			mkdirSync(dirname(join(work, file)), { recursive: true });
			writeFileSync(join(work, file), text, { mode: 0o755 });
		}
		git(work, "add", ".");
		git(work, "commit", "--quiet", "-m", "files");
		git(work, "push", "--quiet", "origin", "HEAD:main");
		target.base = git(work, "rev-parse", "HEAD");
	}

	/**
	 * A landed pre-push hook that passes at once on empty stdin and otherwise
	 * checks the head against `origin/main`, then exits `status`.
	 */
	const hook = (status: number) =>
		`#!/bin/sh\npushing=\nwhile read -r ref sha remote_ref remote_sha; do pushing=1; done\n[ -n "$pushing" ] || exit 0\ngit merge-base origin/main HEAD >/dev/null || exit 2\necho "just ci exited ${status}"\nexit ${status}\n`;

	/** A fake launcher that records what it was handed, then runs the base's hook on it, as the host's does. */
	function launcher(): { path: string; seen: () => Record<string, string> } {
		const dir = tempDir();
		const path = join(dir, "gate");
		writeFileSync(
			path,
			`#!/bin/sh\ncd "$PWD" || exit 1\n{ echo "args=$*"; echo "head=$(git rev-parse HEAD)"; echo "base=$(git rev-parse refs/heads/base)"; echo "origin=$(git rev-parse refs/remotes/origin/main)"; } > "${dir}/seen"\ngit show refs/heads/base:.githooks/pre-push > "${dir}/hook"\ntee "${dir}/stdin" | sh "${dir}/hook" "$@"\n`,
			{ mode: 0o755 },
		);
		const seen = () => {
			const lines = readFileSync(join(dir, "seen"), "utf8").trim().split("\n");
			return {
				...Object.fromEntries(
					lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
				),
				stdin: readFileSync(join(dir, "stdin"), "utf8"),
			};
		};
		return { path, seen };
	}

	/** The target's gate directory, made ready to watch, and a promise of its run's exit. */
	function finished(ctx: BumpContext, target: World): Promise<void> {
		const dir = join(ctx.state, "bump", "gate", `${target.target.owner}-${target.target.repo}`);
		mkdirSync(dir, { recursive: true });
		const exit = eventFile(dir, (file) => file.endsWith(".exit"));
		// A run that already finished wrote its status before the watch began.
		if (!existsSync(join(dir, "job.json.exit"))) return exit;
		exit.cancel();
		return Promise.resolve();
	}

	test("on an ungated base whose head reports nothing, a passing landed hook lands the bump", async () => {
		const target = world({ rules: "free", allowAutoMerge: false });
		landFiles(target, { ".githooks/pre-push": hook(0) });
		const gate = launcher();
		const ctx = context(target, tools(), gate.path);
		expect(await bumpPass(ctx, release(NEW))).toEqual([`bump moq-dev/widget 7 v1.0.0 ${NEW}`]);
		// Neither the pass that pushed the head nor a retry within the minute reads its checks or starts the gate.
		const clock = ctx.now;
		ctx.now = () => 120_000 + 59_999;
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		ctx.now = clock;
		expect(target.requests.some((request) => request.includes("/actions/runs"))).toBe(false);
		expect(existsSync(join(ctx.state, "bump", "gate"))).toBe(false);
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);

		const done = finished(ctx, target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		await done;
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump landing moq-dev/widget 7"]);
		expect(landed).toHaveBeenCalledWith(
			{ ...target.target, number: 7 },
			{ sha: head, direct: true, check: expect.any(Function) },
			expect.anything(),
		);
		expect(gate.seen()).toEqual({
			args: `origin ${target.remote}`,
			head,
			base: target.base,
			origin: target.base,
			stdin: `refs/heads/${BUMP_BRANCH} ${head} refs/heads/${BUMP_BRANCH} ${"0".repeat(40)}\n`,
		});
		expect(existsSync(join(ctx.state, "bump", "gate", "moq-dev-widget"))).toBe(false);
	});

	test("a failing landed hook comments with its log and leaves the bump for a maintainer", async () => {
		const target = world({ rules: "free" });
		landFiles(target, { ".githooks/pre-push": hook(3) });
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		const done = finished(ctx, target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		await done;
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump failed moq-dev/widget 7"]);
		expect(target.comments).toHaveLength(1);
		expect(target.comments[0]).toContain("the landed pre-push gate, .githooks/pre-push on main, failed (exit 3)");
		expect(target.comments[0]).toContain("just ci exited 3");
		target.requests.length = 0;
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(target.requests).toEqual([]);
		expect(landed).not.toHaveBeenCalled();
	});

	test("without a gate, a landed hook changes nothing: the bump waits for checks", async () => {
		const target = world({ rules: "free" });
		landFiles(target, { ".githooks/pre-push": hook(0) });
		const ctx = context(target);
		for (let pass = 0; pass < 3; pass++) await bumpPass(ctx, release(NEW));
		expect(landed).not.toHaveBeenCalled();
		expect(target.comments).toEqual([]);
		expect(existsSync(join(ctx.state, "bump", "gate"))).toBe(false);
	});

	test("a pull_request workflow into the base holds the bump until its run reports", async () => {
		const target = world({ rules: "free" });
		landFiles(target, {
			".githooks/pre-push": hook(0),
			".github/workflows/check.yml": "on:\n  pull_request:\n    branches: [main]\njobs: {}\n",
			".github/workflows/release.yml": "on:\n  pull_request:\n    branches: [release]\njobs: {}\n",
			// The bump changes only the flake and quest's stub, so a source-only workflow never runs on it.
			".github/workflows/src.yml": "on:\n  pull_request:\n    paths: ['src/**']\njobs: {}\n",
		});
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		const done = finished(ctx, target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		await done;
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(landed).not.toHaveBeenCalled();

		target.runs[head] = [
			{
				...STARTED,
				event: "pull_request",
				path: ".github/workflows/check.yml",
				status: "completed",
				conclusion: "success",
			},
		];
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump landing moq-dev/widget 7"]);
	});

	test("with no landed hook and nothing reported on the head, says once that nothing gates the bump", async () => {
		const target = world({ rules: "free" });
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump failed moq-dev/widget 7"]);
		expect(target.comments).toEqual([
			expect.stringContaining("nothing gates this bump: main requires no check, main has no .githooks/pre-push"),
		]);
		target.requests.length = 0;
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(target.requests).toEqual([]);
		expect(landed).not.toHaveBeenCalled();
	});

	test("bumps again onto a base that moved past the head, which could not land", async () => {
		const target = world({ rules: "free" });
		landFiles(target, { ".githooks/pre-push": hook(0) });
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		const first = git(bare(target), "rev-parse", BUMP_BRANCH);
		landFiles(target, { "other.txt": "landed meanwhile\n" });
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump behind moq-dev/widget 7"]);
		expect(existsSync(join(ctx.state, "bump", "gate"))).toBe(false);
		expect(await bumpPass(ctx, release(NEW))).toEqual([`bump moq-dev/widget 7 v1.0.0 ${NEW}`]);
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		expect(git(bare(target), "show", "-s", "--format=%P", head)).toBe(`${first} ${target.base}`);
		const done = finished(ctx, target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		await done;
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump landing moq-dev/widget 7"]);
	});

	test("bumps again when landing finds the base moved after the gate passed", async () => {
		const target = world({ rules: "free" });
		landFiles(target, { ".githooks/pre-push": hook(0) });
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		const done = finished(ctx, target);
		await bumpPass(ctx, release(NEW));
		await done;
		landed.mockImplementationOnce(async () => {
			landFiles(target, { "other.txt": "landed meanwhile\n" });
			throw new Refusal("head does not contain main");
		});
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump behind moq-dev/widget 7"]);
		expect(target.comments).toEqual([]);
		expect(await bumpPass(ctx, release(NEW))).toEqual([`bump moq-dev/widget 7 v1.0.0 ${NEW}`]);
	});

	test("runs the gate again when a restart of the watcher stopped it", async () => {
		const target = world({ rules: "free" });
		landFiles(target, { ".githooks/pre-push": hook(0) });
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		let done = finished(ctx, target);
		await bumpPass(ctx, release(NEW));
		await done;
		// As if the unit's stop sent the gate SIGTERM, and a new daemon reads its status.
		const path = join(ctx.state, "bump", "gate", "moq-dev-widget", "job.json");
		writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), daemon: "earlier" }));
		writeFileSync(`${path}.exit`, "143");
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		done = finished(ctx, target);
		await done;
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump landing moq-dev/widget 7"]);
		expect(target.comments).toEqual([]);
	});

	test("a launcher that reports its own failure is retried, not blamed on the bump", async () => {
		const target = world({ rules: "free" });
		landFiles(target, { ".githooks/pre-push": hook(0) });
		const broken = join(tempDir(), "gate");
		writeFileSync(broken, "#!/bin/sh\necho 'container runtime is down' >&3\nexit 1\n", { mode: 0o755 });
		const ctx = context(target, tools(), broken);
		await bumpPass(ctx, release(NEW));
		const done = finished(ctx, target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		await done;
		await expect(bumpPass(ctx, release(NEW))).rejects.toThrow(
			"the gate launcher failed: container runtime is down",
		);
		expect(target.comments).toEqual([]);
		expect(existsSync(join(ctx.state, "bump", "gate", "moq-dev-widget"))).toBe(false);
	});

	/** A landed hook that, pushing, fails as a full disk does while `flag` exists, and passes otherwise. */
	const diskHook = (flag: string) =>
		`#!/bin/sh\npushing=\nwhile read -r ref sha remote_ref remote_sha; do pushing=1; done\n[ -n "$pushing" ] || exit 0\nif [ -f "${flag}" ]; then echo "error: writing target/: No space left on device (os error 28)"; exit 101; fi\necho ok\n`;

	/** The target's recorded bump. */
	const recorded = (ctx: BumpContext) =>
		JSON.parse(readFileSync(join(ctx.state, "bump.json"), "utf8"))["moq-dev/widget"] as Record<string, unknown>;

	/** An ungated target whose landed hook fails as a full disk until its flag goes, with the bump pushed and its first gate run read. */
	async function deferred() {
		const flag = join(tempDir(), "full");
		writeFileSync(flag, "");
		const target = world({ rules: "free" });
		landFiles(target, { ".githooks/pre-push": diskHook(flag) });
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		const done = finished(ctx, target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		await done;
		expect(await bumpPass(ctx, release(NEW))).toEqual([
			"bump deferred moq-dev/widget 7: exit 101 with No space left on device",
		]);
		expect(recorded(ctx)).toMatchObject({ status: "checking", retry: { attempts: 1 } });
		expect(existsSync(join(ctx.state, "bump", "gate", "moq-dev-widget"))).toBe(false);
		return { flag, target, ctx, head };
	}

	test("a gate run that ran out of disk re-gates the same head once the host recovers, and lands", async () => {
		const { flag, target, ctx, head } = await deferred();
		rmSync(flag);
		const done = finished(ctx, target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		await done;
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump landing moq-dev/widget 7"]);
		expect(git(bare(target), "rev-parse", BUMP_BRANCH)).toBe(head);
		expect(target.comments).toEqual([]);
		expect(landed).toHaveBeenCalledWith(
			{ ...target.target, number: 7 },
			expect.objectContaining({ sha: head }),
			expect.anything(),
		);
	});

	test("a failed run on a host short of disk counts as the host's, though its log names no full disk", async () => {
		const target = world({ rules: "free" });
		landFiles(target, { ".githooks/pre-push": hook(3) });
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		const done = finished(ctx, target);
		await bumpPass(ctx, release(NEW));
		await done;
		ctx.free = () => 1024;
		expect(await bumpPass(ctx, release(NEW))).toEqual([
			expect.stringMatching(
				/^bump deferred moq-dev\/widget 7: exit 3 with 1024 bytes free, under the \d+-byte floor$/,
			),
		]);
		expect(target.comments).toEqual([]);
	});

	test("a timed-out run stays the hook's verdict, though its log names a full disk", async () => {
		const target = world({ rules: "free" });
		landFiles(target, {
			".githooks/pre-push": `#!/bin/sh\nread -r line\necho "No space left on device"\nexit 124\n`,
		});
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		const done = finished(ctx, target);
		await bumpPass(ctx, release(NEW));
		await done;
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump failed moq-dev/widget 7"]);
		expect(target.comments[0]).toContain("timed out (exit 124)");
	});

	test("a head someone else pushed during the backoff gets no stale verdict", async () => {
		const { flag, target, ctx } = await deferred();
		rmSync(flag);
		target.pulls[0].head = "3".repeat(40);
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(recorded(ctx).status).toBe("done");
		expect(target.comments).toEqual([]);
		expect(existsSync(join(ctx.state, "bump", "gate", "moq-dev-widget"))).toBe(false);
		expect(landed).not.toHaveBeenCalled();
	});

	test("the backoff survives a restart of the watcher", async () => {
		const { target, ctx } = await deferred();
		// A new daemon on the same state, whose first pass falls within the recorded backoff.
		const restarted = { ...context(target, tools(), ctx.gate), state: ctx.state };
		expect(await bumpPass(restarted, release(NEW))).toEqual([]);
		expect(existsSync(join(ctx.state, "bump", "gate", "moq-dev-widget"))).toBe(false);
		expect(recorded(ctx)).toMatchObject({ retry: { attempts: 1 } });
	});

	/** An ungated bump whose host stays short of disk until it ends `failed`, the gate never started. */
	async function exhausted() {
		const target = world({ rules: "free" });
		landFiles(target, { ".githooks/pre-push": hook(0) });
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		ctx.free = () => 0;
		let clock = 0;
		const passes: string[][] = [];
		ctx.now = () => (clock += 86_400_000);
		for (let attempt = 0; attempt < DISK_ATTEMPTS; attempt++) passes.push(await bumpPass(ctx, release(NEW)));
		ctx.now = () => (clock += 60_000);
		return { target, ctx, head, passes };
	}

	test("a host that stays short of disk ends the bump failed after the bound, naming the host fault", async () => {
		const { target, ctx, head, passes } = await exhausted();
		expect(passes.slice(0, -1)).toEqual(
			Array(DISK_ATTEMPTS - 1).fill([
				expect.stringMatching(/^bump deferred moq-dev\/widget 7: not started with 0 bytes free/),
			]),
		);
		expect(passes.at(-1)).toEqual(["bump failed moq-dev/widget 7"]);
		expect(target.comments).toEqual([
			expect.stringContaining(
				`ran out of disk ${DISK_ATTEMPTS} times in a row on its head ${head} (last: not started with 0 bytes free`,
			),
		]);
		expect(target.comments[0]).toContain(`quest land regate moq-dev/widget 7 ${head}`);
		expect(existsSync(join(ctx.state, "bump", "gate"))).toBe(false);
		target.requests.length = 0;
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(target.requests).toEqual([]);
	});

	test("a regate request runs the gate again on a failed bump's exact head, with no push", async () => {
		const { target, ctx, head } = await exhausted();
		ctx.free = () => Number.MAX_SAFE_INTEGER;
		requestRegate(ctx.state, { target: { owner: "MOQ-dev", repo: "widget" }, pr: 7, head });
		const done = finished(ctx, target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([`bump regate moq-dev/widget 7 ${head}`]);
		await done;
		expect(existsSync(join(ctx.state, "bump", "regate"))).toBe(true);
		expect(readdirSync(join(ctx.state, "bump", "regate"))).toEqual([]);
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump landing moq-dev/widget 7"]);
		expect(git(bare(target), "rev-parse", BUMP_BRANCH)).toBe(head);
	});

	test("a regate request is refused for another head, a moved PR head, or a superseded release", async () => {
		const { target, ctx, head } = await exhausted();
		const other = "3".repeat(40);
		requestRegate(ctx.state, { target: target.target, pr: 7, head: other });
		expect(await bumpPass(ctx, release(NEW))).toEqual([
			`bump regate refused moq-dev/widget 7 ${other}: its bump is PR 7 at ${head}`,
		]);
		target.pulls[0].head = other;
		requestRegate(ctx.state, { target: target.target, pr: 7, head });
		expect(await bumpPass(ctx, release(NEW))).toEqual([
			`bump regate refused moq-dev/widget 7 ${head}: PR 7's head is ${other}`,
		]);
		target.pulls[0].head = head;
		requestRegate(ctx.state, { target: target.target, pr: 7, head });
		const third = "4".repeat(40);
		const output = await bumpPass(ctx, { tag: "v1.1.0", sha: third });
		expect(output[0]).toBe(
			`bump regate refused moq-dev/widget 7 ${head}: its bump is for ${NEW}, not the release ${third}`,
		);
		expect(readdirSync(join(ctx.state, "bump", "regate"))).toEqual([]);
		expect(recorded(ctx).sha).toBe(third);
	});

	test("with no landed hook, an app's check suite the rollup does not show yet is waited for", async () => {
		const target = world({ rules: "free" });
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		target.suites[head] = [{ status: "in_progress", latest_check_runs_count: 1, app: { slug: "ci-app" } }];
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		expect(target.comments).toEqual([]);
	});

	test("with no landed hook, a reported check is waited for as without a gate", async () => {
		const target = world({ rules: "free" });
		const ctx = context(target, tools(), launcher().path);
		await bumpPass(ctx, release(NEW));
		const head = git(bare(target), "rev-parse", BUMP_BRANCH);
		target.checks[head] = [{ __typename: "CheckRun", databaseId: 1, name: "check", status: "IN_PROGRESS" }];
		expect(await bumpPass(ctx, release(NEW))).toEqual([]);
		target.checks[head] = [
			{ __typename: "CheckRun", databaseId: 1, name: "check", status: "COMPLETED", conclusion: "SUCCESS" },
		];
		expect(await bumpPass(ctx, release(NEW))).toEqual(["bump landing moq-dev/widget 7"]);
		expect(target.comments).toEqual([]);
	});

	test("a gated base queues the bump at once, as without a gate", async () => {
		const target = world();
		landFiles(target, { ".githooks/pre-push": hook(1) });
		const ctx = context(target, tools(), launcher().path);
		expect(await bumpPass(ctx, release(NEW))).toEqual([
			`bump moq-dev/widget 7 v1.0.0 ${NEW}`,
			"bump landing moq-dev/widget 7",
		]);
		expect(existsSync(join(ctx.state, "bump", "gate"))).toBe(false);
	});
});

test("pullRequestTriggered matches a pull_request trigger's filters as GitHub does", () => {
	const pull = { base: "main", event: "synchronize", files: ["flake.lock"] };
	const triggered = (trigger: string, overrides: Partial<typeof pull> = {}) =>
		pullRequestTriggered(`on: ${trigger}\njobs: {}\n`, { ...pull, ...overrides });
	expect(triggered("pull_request")).toBe(true);
	expect(triggered("push")).toBe(false);
	expect(triggered("[push, pull_request]")).toBe(true);
	expect(triggered("pull_request", { event: "edited" })).toBe(false);
	expect(triggered("{ pull_request_target: {} }")).toBe(false);
	expect(triggered("{ pull_request: null }")).toBe(true);
	expect(triggered("{ pull_request: { types: [opened] } }")).toBe(false);
	expect(triggered("{ pull_request: { types: [opened] } }", { event: "opened" })).toBe(true);
	expect(triggered("{ pull_request: { types: [closed] } }")).toBe(false);
	const filter = (key: string, patterns: string[], overrides: Partial<typeof pull> = {}) =>
		triggered(`{ pull_request: { ${key}: ${JSON.stringify(patterns)} } }`, overrides);
	expect(filter("branches", ["release"])).toBe(false);
	expect(filter("branches", ["main"])).toBe(true);
	expect(filter("branches", ["releases/*"], { base: "releases/v1" })).toBe(true);
	expect(filter("branches", ["releases/*"], { base: "releases/v1/hotfix" })).toBe(false);
	expect(filter("branches", ["releases/**"], { base: "releases/v1/hotfix" })).toBe(true);
	expect(filter("branches", ["releases/**", "!releases/**-alpha"], { base: "releases/v1-alpha" })).toBe(false);
	expect(filter("branches", ["!main", "main"])).toBe(true);
	expect(filter("branches", ["v[12].x"], { base: "v2.x" })).toBe(true);
	expect(filter("branches", ["ma+in"], { base: "maaain" })).toBe(true);
	expect(filter("branches-ignore", ["main"])).toBe(false);
	expect(filter("branches-ignore", ["dev/*"])).toBe(true);
	// A lockfile-only bump skips a workflow that runs only for source changes.
	expect(filter("paths", ["src/**"])).toBe(false);
	expect(filter("paths", ["src/**", "flake.*"])).toBe(true);
	expect(filter("paths", ["**", "!flake.lock"])).toBe(false);
	expect(filter("paths-ignore", ["*.lock"])).toBe(false);
	expect(filter("paths-ignore", ["*.lock"], { files: ["flake.lock", "flake.nix"] })).toBe(true);
	// `**/` spans any directories, none included.
	expect(filter("paths-ignore", ["**/*.lock"])).toBe(false);
	expect(filter("paths-ignore", ["**/*.lock"], { files: ["nix/deps.lock"] })).toBe(false);
	expect(filter("paths", ["docs/**/*.md"], { files: ["docs/a.md"] })).toBe(true);
	expect(() => triggered("[")).toThrow();
});

describe("discoverTargets", () => {
	/** An installation listing `repositories`, each serving its flake.lock, or none when undefined. */
	function installation(repositories: Record<string, string | undefined>, requests: string[]): GitHubDependencies {
		return {
			token: "test",
			quota: "wait",
			now: () => 0,
			sleep: async () => {},
			warn: () => {},
			fetch: (async (input: URL) => {
				const url = new URL(input);
				requests.push(`${url.pathname}${url.search}`);
				if (url.pathname === "/installation/repositories")
					return Response.json({
						repositories: Object.keys(repositories).map((key) => {
							const [owner, name] = key.split("/");
							return { owner: { login: owner }, name };
						}),
					});
				const lock = /^\/repos\/([^/]+\/[^/]+)\/contents\/flake.lock$/.exec(url.pathname);
				if (lock && repositories[lock[1]] === "forbidden")
					return Response.json({ message: "Forbidden" }, { status: 403 });
				if (lock && repositories[lock[1]] !== undefined)
					return Response.json({ content: Buffer.from(repositories[lock[1]]!).toString("base64") });
				if (lock) return Response.json({ message: "Not Found" }, { status: 404 });
				throw new Error(`unexpected request ${url.pathname}`);
			}) as typeof fetch,
		};
	}

	test("keeps the repositories locking the source once, across installations, skipping the source", async () => {
		const requests: string[] = [];
		const twice = lockFile(OLD, false).replace('"follows": [', '"again": "quest_2",\n        "follows": [');
		const output: string[] = [];
		const targets = await discoverTargets(
			SOURCE,
			[
				installation(
					{
						"moq-dev/widget": lockFile(OLD, false),
						"moq-dev/quest": lockFile(OLD, false),
						"moq-dev/plain": undefined,
						"moq-dev/broken": "{}",
						"moq-dev/other": lockFile(OLD, false).replace(/moq-dev/g, "other"),
					},
					requests,
				),
				installation({ "kixelated/twice": twice, "kixelated/gadget": lockFile(OLD, true) }, requests),
			],
			output,
			[],
		);
		expect(targets).toEqual([
			{ owner: "moq-dev", repo: "widget" },
			{ owner: "kixelated", repo: "gadget" },
		]);
		expect(output).toEqual([
			"bump skips moq-dev/broken: its flake.lock cannot be read: invalid GitHub response: expected an object",
			"bump skips kixelated/twice: flake.lock locks github:moq-dev/quest through 2 root inputs",
		]);
		expect(requests).not.toContain("/repos/moq-dev/quest/contents/flake.lock");
	});

	test("an unreadable repository or a failing installation does not stop the others", async () => {
		const failing: GitHubDependencies = {
			...installation({}, []),
			fetch: (async () => Response.json({ message: "Forbidden" }, { status: 403 })) as typeof fetch,
		};
		const output: string[] = [];
		const failures: string[] = [];
		const targets = await discoverTargets(
			SOURCE,
			[failing, installation({ "moq-dev/locked": "forbidden", "moq-dev/widget": lockFile(OLD, false) }, [])],
			output,
			failures,
		);
		expect(targets).toEqual([{ owner: "moq-dev", repo: "widget" }]);
		expect(output).toEqual([]);
		expect(failures).toHaveLength(2);
		expect(failures[0]).toMatch(/^discovery in installation 1:/);
		expect(failures[1]).toMatch(/^discovery of moq-dev\/locked:/);
	});
});

describe("bumpPass discovery", () => {
	test("never clones a repository that does not lock the source", async () => {
		const plain = world({ lock: lockFile(OLD, false).replace(/moq-dev/g, "other") });
		const ctx = context(plain);
		ctx.connect = () => {
			throw new Error("connected to a repository that is no target");
		};
		await expect(bumpPass(ctx, release(NEW))).resolves.toEqual([]);
		expect(plain.pulls).toHaveLength(0);
	});

	test("rediscovers once the base moves, so an uninstalled repository is not bumped again", async () => {
		const enrolled = world();
		const ctx = context(enrolled);
		let installed = true;
		let listings = 0;
		ctx.installations = async () => {
			listings++;
			return installed ? [deps(enrolled)] : [];
		};
		await bumpPass(ctx, release(NEW));
		await bumpPass(ctx, release(NEW));
		expect(listings).toBe(1);
		expect(enrolled.pulls).toHaveLength(1);
		installed = false;
		const before = enrolled.requests.length;
		await bumpPass(ctx, release("3".repeat(40)));
		expect(listings).toBe(2);
		expect(enrolled.requests.slice(before)).toEqual([]);
	});
});

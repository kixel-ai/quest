// The pin bump pass against a fake GitHub and a local target repository, with the host's Nix and quest faked.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { beforeEach, describe, expect, mock, test, vi } from "bun:test";

import { GitHub, type GitHubDependencies, requirements } from "../packages/core/src/github/client";
import { land } from "../packages/cli/src/hold";
import {
	BUMP_BRANCH,
	type BumpContext,
	type BumpTools,
	bumpBody,
	bumpPass,
	latestRelease,
	discoverTargets,
	hostTools,
	questInput,
	unpin,
} from "../packages/cli/src/land-bump";
import { configure, GIT_SETTINGS, readRemote, tempDir } from "./fixture";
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
	requests: string[];
	/** Each comment posted, by its body. */
	comments: string[];
	/** The flake.lock GitHub serves on `main`, when it differs from the remote's. */
	lock?: string;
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
				const mutation = /mutation[^{]*\{\s*(\w+)/.exec(String(body.query))?.[1];
				const pull = world.pulls.find((candidate) => `PR_${candidate.number}` === body.variables.id)!;
				if (mutation === "disablePullRequestAutoMerge") pull.auto_merge = null;
				if (mutation === "convertPullRequestToDraft") pull.draft = true;
				if (mutation === "markPullRequestReadyForReview") pull.draft = false;
				return json({ data: {} });
			}
			if (url.pathname === "/installation/repositories")
				return json({ repositories: [{ owner: { login: world.target.owner }, name: world.target.repo }] });
			if (url.pathname === path) return json({ default_branch: "main" });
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

/** Tools that lock as Nix would and a quest whose `init` writes a stub and whose `check --fix` passes unless told. */
function tools(findings?: string): BumpTools & { locks: string[] } {
	const locks: string[] = [];
	return {
		locks,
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

function context(world: World, faked = tools()): BumpContext {
	return {
		source: SOURCE,
		installations: async () => [deps(world)],
		state: tempDir(),
		reader: async () => "reader",
		tools: faked,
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
		requests: [],
		comments: [],
		...overrides,
	};
}

const bare = (world: World) => world.remote.slice("file://".length);

beforeEach(() => landed.mockClear());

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
		changed: ["flake.lock"],
	};
	expect(bumpBody(options)).toContain("to release v1.0.0 (`2222222`)");
	expect(bumpBody(options)).not.toContain("## Waiting");
	// It records no review, which a maintainer's fix would need.
	expect(bumpBody(options)).not.toContain("## Review");
	expect(bumpBody({ ...options, findings: "quest/a.md: <bad>" })).toContain(
		"## Waiting\n\n- Maintainer (action): `quest check`",
	);
	expect(bumpBody({ ...options, findings: "quest/a.md: <bad>" })).toContain("&lt;bad>");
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
			{ sha: head, check: expect.any(Function) },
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

	test("closes an open bump PR once the base already pins the commit", async () => {
		const target = world({ lock: lockFile(NEW, false) });
		target.pulls.push({ number: 3, head: target.base, state: "open", draft: false, auto_merge: null });
		expect(await bumpPass(context(target), release(NEW))).toEqual(["bump closed moq-dev/widget 3"]);
		expect(target.pulls[0].state).toBe("closed");
	});

	test("a bump on an ungated base is left for a maintainer", async () => {
		const target = world({ rules: [] });
		const ctx = context(target);
		expect(await bumpPass(ctx, release(NEW))).toEqual([
			`bump moq-dev/widget 7 v1.0.0 ${NEW}`,
			"bump failed moq-dev/widget 7",
		]);
		expect(target.comments).toEqual([
			"quest land watch: nothing gates this bump: main requires no check or workflow and has no merge queue, so this bump waits for a maintainer to fix and land it.",
		]);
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
				status: "done",
			},
		});
	});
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

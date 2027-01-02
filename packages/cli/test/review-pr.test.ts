import { afterEach, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Status } from "@kixel-ai/quest-core/forge";
import { GitHub } from "@kixel-ai/quest-github/client";
import { bodyDigest } from "@kixel-ai/quest-github/review-trust";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { remoteRepository, requireRemote, resolveGitContext } from "../src/pr/github";
import { covered } from "../src/review/covered";
import { flushReviews } from "../src/review/queue";
import { pullMerged, selectPull } from "../src/review/record";
import { sessionPath } from "../src/review/state";
import type { Started } from "../src/review/types";
import { accept, FINDING, fakes, git, quest, questFrom, review, setup, UNRECORDED, write } from "./review-fakes";
import { type FakePull, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllGlobals();
	unstubAllEnvs();
});

const url = "https://github.com/upstream/widget/pull/7";

function fixture() {
	const s = setup();
	const { repo } = s;
	write(repo, "flake.nix", "PR flake\r\n");
	write(repo, ".envrc", "exit 1\n");
	write(repo, ".gitattributes", "flake.nix filter=fixture text eol=crlf\n");
	write(repo, "AGENTS.md", "UNTRUSTED rule\n");
	symlinkSync("flake.nix", join(repo, "link"));
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "head");
	const head = git(repo, "rev-parse", "HEAD");
	git(repo, "push", "-q", "origin", "HEAD:refs/pull/7/head");
	git(repo, "checkout", "-q", "main");
	const pull: FakePull = {
		number: 7,
		body: "PR body for security review",
		head: "stranger/widget",
		branch: "main",
		sha: head,
		author: { login: "stranger", association: "NONE" },
	};
	const upstream = git(repo, "remote", "get-url", "origin");
	const fork = join(repo, "..", "fork.git");
	git(repo, "init", "-q", "--bare", "-b", "main", fork);
	git(repo, "remote", "set-url", "origin", fork);
	const writes = onGitHub(repo, [pull], true);
	git(repo, "remote", "add", "upstream", "https://github.com/upstream/widget.git");
	git(repo, "config", `url.${upstream}.insteadOf`, "https://github.com/upstream/widget.git");

	const args = ["--root", repo, "review"];
	return { ...s, pull, writes, head, args };
}

fakes("a named PR from a subdirectory follows the fork's parent and the longest matching remote", async () => {
	const { repo, writes, head } = fixture();
	git(repo, "remote", "rename", "upstream", "origin/team");
	const run = await quest("--root", join(repo, "src"), "review", "7");
	expect(run.code, run.stderr).toBe(0);
	expect(writes.posts[0]?.runs[0]).toMatchObject({
		repository: "upstream/widget",
		number: 7,
		head,
		base: { ref: "main" },
	});
	expect(writes.attestedIn).toEqual(["upstream/widget"]);
});

fakes("a review snapshots insteadOf URLs for all remotes before the first lookup", () => {
	const { repo } = setup();
	const remotes = ["team", "tools"];
	for (const name of remotes) git(repo, "remote", "add", name, `gh:${name}/widget.git`);
	const key = "url.https://github.com/.insteadOf";
	git(repo, "config", key, "gh:");
	const context = resolveGitContext(repo);
	git(repo, "config", "--unset", key);
	const next = resolveGitContext(repo);
	for (const name of remotes) {
		const remote = requireRemote(context, name);
		expect(remote.configured.fetch).toBe(`gh:${name}/widget.git`);
		expect(remoteRepository(remote)).toEqual({
			url: `https://github.com/${name}/widget.git`,
			repository: { owner: name, repo: "widget" },
		});
		expect(remoteRepository(requireRemote(next, name)).repository).toBeNull();
	}
});

fakes("--if-needed skips a round only for a head a counting review covers", async () => {
	const { repo, writes, head, pull } = fixture();
	writes.pushAccess["upstream/widget"] = true;
	const github = () => ({
		token: "token",
		fetch: globalThis.fetch,
		now: Date.now,
		sleep: async () => {},
		warn: () => {},
		quota: "fail" as const,
	});
	const deps = { github, reader: async () => new GitHub(github()), warn: () => {} };
	const counts = {
		head,
		author: { login: "stranger", access: "read" },
		reviewRecord: { state: "current", head, askFirst: null },
		securityPass: "clear",
		securityPassExempt: false,
		landingStopped: null,
		decisions: "clear",
		checks: { failing: [] },
	};
	const why = async (change: object = {}, body = "") => {
		const selected = await selectPull(repo, url, undefined, deps);
		return covered(
			selected.context,
			{},
			{ ...deps, selected },
			async () => ({ ...counts, ...change }) as unknown as Status,
			async () => body,
		);
	};
	const writer = {
		author: { login: "stranger", access: "write" },
		securityPass: null,
		reviewRecord: { ...counts.reviewRecord, askFirst: [] },
	};
	const common = join(repo, ".git");
	mkdirSync(join(common, "quest", "review"), { recursive: true });
	const key = "pr:upstream/widget#7";
	const clock = `${sessionPath(common, key)}.missing.v1.json`;
	writeFileSync(clock, JSON.stringify({ key, since: Date.now() }));
	expect(await why()).toBe(`the review of ${head} counts on this head`);
	expect(existsSync(clock)).toBe(false);
	expect(await why(writer)).toContain("counts on this head");
	const stopped = { reason: "unreviewed", head, rerun: false };
	expect(await why({ ...writer, landingStopped: stopped })).toBeNull();
	expect(await why({ ...writer, landingStopped: { ...stopped, head: "b".repeat(40) } })).toContain("counts");
	expect(await why({ landingStopped: { ...stopped, reason: "security_pass" } })).toBeNull();
	expect(await why({ landingStopped: { ...stopped, reason: "security_pass", rerun: true } })).toContain("counts");
	expect(await why({ landingStopped: { ...stopped, reason: "failed_checks" } })).toContain("counts");
	expect(
		await why({
			...writer,
			landingStopped: { ...stopped, head: null },
			reviewRecord: { ...writer.reviewRecord, state: "diff-identical", head: "b".repeat(40) },
		}),
	).toBeNull();
	for (const change of [
		{ head: "b".repeat(40) },
		{ reviewRecord: null },
		{ ...writer, reviewRecord: counts.reviewRecord },
		{ ...writer, reviewRecord: { ...counts.reviewRecord, state: "diff-identical", askFirst: null } },
		{ decisions: "pending" },
		{ checks: { failing: [{ name: "quest review" }] } },
		{ securityPass: "stale-body" },
	])
		expect(await why(change), JSON.stringify(change)).toBeNull();
	// A flagged decision counts once a maintainer's entry names its place, though not on a contributor's own body.
	const flagged = "## Review\n\n- `pick` `src/a.ts:3`: retries\n";
	const settled = `${flagged}\n## Decisions\n\n- Maintainer: \`src/a.ts:3\` keep it\n`;
	const pending = { ...writer, decisions: "pending" };
	expect(await why(pending, flagged)).toBeNull();
	expect(await why(pending, settled)).toContain("counts on this head");
	const orchestrated = settled.replace("Maintainer:", "Orchestrator:");
	expect(await why(pending, orchestrated)).toContain("counts on this head");
	expect(await why({ decisions: "pending" }, settled)).toBeNull();
	// Even a writer's documentation-only edit leaves the new diff unattested.
	git(repo, "checkout", "-q", "--detach", head);
	write(repo, "README.md", "# Widget\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "docs");
	pull.sha = git(repo, "rev-parse", "HEAD");
	git(repo, "push", "-q", "upstream", "HEAD:refs/pull/7/head");
	const stale = { head: pull.sha, reviewRecord: { ...writer.reviewRecord, state: "stale" } };
	expect(await why({ ...writer, ...stale })).toBeNull();
	expect(await why({ ...pending, ...stale }, orchestrated)).toBeNull();
	expect(await why(stale)).toBeNull();
});

fakes("checkout --if-needed clears a missing clock before skipping a covered PR", async () => {
	const { repo } = setup();
	const head = git(repo, "rev-parse", "HEAD");
	onGitHub(repo, [{ number: 7, body: "", branch: "feature", sha: head }]);
	const github = () => ({
		token: "token",
		fetch: globalThis.fetch,
		now: Date.now,
		sleep: async () => {},
		warn: () => {},
		quota: "fail" as const,
	});
	const common = join(repo, ".git");
	const key = "pr:acme/widget#7";
	const clock = `${sessionPath(common, key)}.missing.v1.json`;
	mkdirSync(join(common, "quest", "review"), { recursive: true });
	writeFileSync(clock, JSON.stringify({ key, since: Date.now() }));
	const why = await covered(
		resolveGitContext(repo),
		{ base: "origin/main" },
		{ github, reader: async () => new GitHub(github()), warn: () => {} },
		async () =>
			({
				head,
				author: { login: "writer", access: "write" },
				reviewRecord: { state: "current", head, askFirst: [] },
				decisions: "clear",
				checks: { failing: [] },
				landingStopped: null,
			}) as unknown as Status,
		async () => "",
	);
	expect(why).toContain("counts on this head");
	expect(existsSync(clock)).toBe(false);
});

fakes("a named PR selects the repository, permission, PR and base tip in one GraphQL request", async () => {
	const { repo, writes, head, pull } = fixture();
	writes.pushAccess["upstream/widget"] = true;
	const requests: string[] = [];
	const fetch = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		requests.push(new URL(input).pathname);
		return fetch(input, init);
	});
	const github = () => ({
		token: "token",
		fetch: globalThis.fetch,
		now: Date.now,
		sleep: async () => {},
		warn: () => {},
		quota: "fail" as const,
	});
	const deps = { github, reader: async () => new GitHub(github()), warn: () => {} };
	const select = () => selectPull(repo, url, undefined, deps);
	const selected = await select();
	expect(selected).toMatchObject({
		repositoryId: 3002,
		canPush: true,
		baseTip: git(repo, "rev-parse", "main"),
		head,
	});
	expect(await selected.body()).toBe(pull.body!);
	// One ReviewPreflight GraphQL request plus personal REST repository and collaborator permission checks for the non-OWNER author.
	expect(requests).toEqual([
		"/graphql",
		"/repos/upstream/widget",
		"/repos/upstream/widget/collaborators/stranger/permission",
	]);
	pull.body = "edited";
	await expect(selected.verify("PR body for security review")).rejects.toThrow("body changed");
	expect(requests.slice(2)).toEqual(["/repos/upstream/widget/collaborators/stranger/permission", "/graphql"]);
	pull.author = { login: "upstream", association: "OWNER" };
	requests.length = 0;
	await select();
	expect(requests).toEqual(["/graphql", "/repos/upstream/widget"]);
	pull.author = { login: "stranger", association: "NONE" };
	pull.sha = "e".repeat(40);
	await expect(selected.verify(undefined)).rejects.toThrow("changed head or base");
	pull.sha = head;
	pull.base = "release";
	await expect(selected.verify(undefined)).rejects.toThrow("changed head or base");
	pull.base = "main";

	// Only historical lookups may follow a renamed repository.
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (String(init?.body).includes("query ReviewPull("))
			return Response.json({
				data: {
					repository: {
						nameWithOwner: "new/widget",
						pullRequest: {
							number: 7,
							state: "MERGED",
							headRefOid: head,
							mergeCommit: { oid: "f".repeat(40) },
						},
					},
				},
			});
		return fetch(input, init);
	});
	expect(await pullMerged({ repository: "upstream/widget", number: 7 }, deps)).toBe(true);
	await expect((await select()).verify(undefined)).rejects.toThrow("different PR");

	// A finished review outlasts one secondary limit on its status rather than losing the verdict.
	let refused = 0;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (init?.method !== "POST" || !String(input).includes("/statuses/")) return fetch(input, init);
		if (refused++ === 0)
			return Response.json({ message: "secondary rate limit" }, { status: 403, headers: { "retry-after": "60" } });
		return Response.json({ id: 1, node_id: "S_1" }, { status: 201 });
	});
	const status = { head, from: git(repo, "rev-parse", "main"), state: "success" as const, description: "passed" };
	expect(await (await select()).attest(status)).toEqual({ id: 1, node: "S_1" });
	expect(refused).toBe(2);
	stubGlobal("fetch", fetch);

	// A private push target cannot change the repository an explicit --pr fetches from.
	git(repo, "remote", "set-url", "--push", "upstream", "https://github.com/acme/widget.git");
	writes.privateFork = true;
	expect(await select()).toMatchObject({ repository: "upstream/widget", head });
});

fakes("a named PR keeps GraphQL reads on its repository reader when the personal quota is exhausted", async () => {
	const { repo, writes, head, pull } = fixture();
	writes.pushAccess["upstream/widget"] = true;
	const baseFetch = globalThis.fetch;
	let personalGraphQL = 0;
	let appGraphQL = 0;
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const url = new URL(String(input));
		const auth = new Headers(init?.headers).get("authorization");
		if (url.pathname === "/graphql") {
			if (auth === "Bearer personal") {
				personalGraphQL++;
				return Response.json({ errors: [{ message: "personal GraphQL quota exhausted" }] }, { status: 403 });
			}
			if (auth === "Bearer app") appGraphQL++;
		}
		return baseFetch(input, init);
	};
	const common = { fetch, now: Date.now, sleep: async () => {}, warn: () => {}, quota: "fail" as const };
	const deps = {
		github: () => ({ ...common, token: "personal" }),
		reader: async () => new GitHub({ ...common, token: "app" }),
		warn: () => {},
	};
	const selected = await selectPull(repo, url, undefined, deps);
	expect(selected).toMatchObject({ repository: "upstream/widget", head });
	expect(await selected.body()).toBe(pull.body);
	expect(personalGraphQL).toBe(0);
	expect(appGraphQL).toBeGreaterThan(0);
});

fakes("a named PR reviews a fork's main in isolation, using the exact upstream head and body", async () => {
	const { repo, bin, args, writes, head, pull, calls } = fixture();
	write(repo, "src/lib.ts", "dirty\n");
	git(repo, "add", "src/lib.ts");
	write(repo, "src/lib.ts", "unstaged\n");
	const before = () => [
		git(repo, "worktree", "list", "--porcelain"),
		git(repo, "rev-parse", "HEAD"),
		readFileSync(join(repo, ".git", "index")),
		git(repo, "diff"),
	];
	const initial = before();
	const marker = join(bin, "ran");
	const hook = join(bin, "post-checkout");
	write(bin, "post-checkout", `#!/bin/sh\necho ran >> "${marker}"\n`);
	chmodSync(hook, 0o755);
	git(repo, "config", "core.hooksPath", bin);
	git(repo, "config", "filter.fixture.smudge", hook);
	git(repo, "config", "filter.fixture.required", "true");
	write(repo, ".git/info/attributes", "flake.nix filter=fixture\n");
	symlinkSync(hook, join(bin, "reference-transaction"));
	for (const name of ["BASH_ENV", "ENV", "ZDOTDIR", "DIRENV_DIR"]) stubEnv(name, hook);
	const fake = readFileSync(join(bin, "codex"), "utf8");
	write(
		bin,
		"codex",
		fake.replace(
			"const argv =",
			`
		for (const name of ["BASH_ENV","ENV","ZDOTDIR","DIRENV_DIR"]) if (process.env[name]) throw Error(name);
		// The sandbox check runs in an empty directory, not the PR's tree.
		if (process.argv[2] !== "sandbox" && (fs.readFileSync("flake.nix","utf8") !== "PR flake\\n" || fs.lstatSync("link").isSymbolicLink())) throw Error("wrong tree");
		const argv =`,
		),
	);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Good.", findings: [] }));
	const result = await quest(...args, "7");
	expect(result.code, result.stderr).toBe(0);
	expect(writes.upstreamLists).toBe(0);
	expect(git(repo, "for-each-ref", "refs/quest/fetch")).toBe("");
	expect(writes.posts[0]?.runs[0]).toMatchObject({
		authorAccess: "read",
		repository: "upstream/widget",
		number: 7,
		head,
		base: { ref: "main" },
	});
	expect(writes.statuses.at(-1)).toMatchObject({
		sha: head,
		state: "success",
		description: `Review, body ${await bodyDigest(pull.body!)}, security clear: passed`,
	});
	expect(writes.attestedIn).toEqual(["upstream/widget"]);
	const prompt = calls()
		.map((c) => [c.stdin, c.instructions, ...c.argv].join("\n"))
		.join("\n");
	for (const line of ["BASE-ROOT rule", "BASE-REVIEW rule", pull.body!]) expect(prompt).toContain(line);
	expect(git(repo, "rev-parse", "refs/quest/pr/7")).toBe(head);
	expect(before()).toEqual(initial);
	expect(existsSync(marker)).toBe(false);
	stubEnv("FAKE_REPLY", "invalid");
	const failed = await quest(...args, url, "--new");
	expect(failed.code).toBe(1);
	expect(failed.stderr).toContain("not JSON");
	expect(before()).toEqual(initial);
	expect(calls().every((c) => c.cwd !== repo && !existsSync(c.cwd))).toBe(true);
	expect(existsSync(marker)).toBe(false);
});

fakes("a named PR rejects conflicting flags, closed PRs, wrong bases and raced pull refs before review", async () => {
	const { repo, args, pull, writes, calls } = fixture();
	for (const flag of ["--branch", "--carry", "--reason", "--reviewers"])
		expect((await quest(...args, "7", flag, "main")).code).toBe(2);
	expect((await quest(...args, "8")).stderr).toContain("not open");
	for (const base of ["origin/main", "upstream/other"])
		expect((await quest(...args, url, "--base", base)).stderr).toContain("--base");
	git(repo, "update-ref", "refs/quest/pr/7", "main");
	pull.sha = "a".repeat(40);
	const result = await quest(...args, "7");
	expect(result.stderr).toContain(pull.sha);
	expect(git(repo, "rev-parse", "refs/quest/pr/7")).toBe(git(repo, "rev-parse", "main"));
	expect(calls()).toEqual([]);
	expect(writes.statuses).toEqual([]);
});

fakes("a named PR rounds and refutations follow the PR through takeover", async () => {
	const { repo, args, head, writes, calls } = fixture();
	const run = [...args, "7", "--harness", "codex"];
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({
			score: 6,
			rationale: "Needs work.",
			findings: [FINDING],
		}),
	);
	const first = await quest(...run);
	stubEnv("FAKE_REPLY", undefined);
	expect(first.code, first.stderr).toBe(0);
	write(repo, ".tmp/response", "1. Refuted with tests.\n");
	const responses = ["--responses", join(repo, ".tmp/response")];
	stubEnv("FAKE_DISPOSITION", "refuted");
	const second = await quest(...run, ...responses);
	expect(second.code, second.stderr).toBe(0);
	git(repo, "checkout", "-q", "--detach", head);
	const checkout = [...args, "--branch", "main", "--base", "upstream/main", "--harness", "codex"];
	const third = await quest(...checkout, ...responses);
	expect(third.code, third.stderr).toBe(0);
	expect(third.stdout).toContain("next escalate");
	// The third round is told what the second refuted, so it does not report it again as new.
	expect(calls().at(-1)!.stdin).toContain("Checked against the head.");
	expect(writes.posts.map((post) => post.runs[0]!.rounds[0]!.round)).toEqual([1, 2, 3]);
});

fakes("a named PR checks the selected PR on acceptance and accepts without a worktree", async () => {
	const { repo, args, pull, writes, calls } = fixture();
	const run = [...args, url];
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname === "/ingest/reviews") {
			pull.body = "edited";
			return new Response("busy", { status: 429, headers: { "retry-after": "0" } });
		}
		return github(input, init);
	});
	const first = await questFrom(undefined, ...run);
	expect(first.code, first.stderr).toBe(0);
	await expect(flushReviews({ env: process.env, fetch, now: Date.now })).rejects.toThrow("HTTP 429");
	expect(writes.upstreamLists).toBe(0);
	stubGlobal("fetch", github);
	expect((await accept(repo, "Fine.", url)).stderr).toContain("body changed");
	pull.body = "PR body for security review";
	const count = calls().length;
	stubEnv("XDG_RUNTIME_DIR", join(repo, ".tmp"));
	const accepted = await accept(repo, "Fine.", url);
	expect(accepted.code, accepted.stderr).toBe(0);
	expect(calls()).toHaveLength(count);
	expect(writes.posts.at(-1)?.runs[0]?.outcome).toBe("findings accepted");
});

fakes("a named PR never records from a build containing the head in another checkout", async () => {
	const { repo, args, writes, head } = fixture();
	const other = join(repo, "..", "other");
	git(repo, "worktree", "add", "-q", "--detach", other, head);
	const result = await questFrom([join(other, "flake.nix")], ...args, "7");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(result.stdout).toContain("record skipped: this quest runs from the source");
	expect(writes.statuses).toEqual([]);
});

fakes("a named PR keeps forge lookups and seat records in the caller's checkout", async () => {
	const { repo, head } = fixture();
	const sessions: Started[] = [];
	await review(
		{ root: repo, selected: { ref: "upstream/main", branch: "main", head, repository: "upstream/widget", number: 7 } },
		{
			env: process.env,
			author: async ({ root, remoteNames }) => {
				expect(root).toBe(repo);
				expect(remoteNames).toContain("upstream");
				return null;
			},
			models: async ({ root, remoteNames }) => {
				expect(root).toBe(repo);
				expect(remoteNames).toContain("upstream");
				return null;
			},
			identify: async () => ({ repository: "upstream/widget", repositoryId: 3002, number: 7 }),
			queue: (session) => sessions.push(session),
		},
	);
	expect(sessions).toHaveLength(2);
	for (const session of sessions) expect(session).toMatchObject({ cwd: repo, branch: "main" });
});

fakes("a checkout round between PRs survives a reopening and a replacement", async () => {
	const { repo } = setup();
	const pulls = [{ number: 7, body: "" }];
	onGitHub(repo, pulls);
	const args = ["--root", repo, "review", "--harness", "codex"];
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({
			score: 6,
			rationale: "Needs work.",
			findings: [FINDING],
		}),
	);
	const first = await quest(...args);
	stubEnv("FAKE_REPLY", undefined);
	expect(first.code, first.stderr).toBe(0);
	write(repo, ".tmp/response", "1. Checked against the head.\n");
	const responses = ["--responses", join(repo, ".tmp/response")];
	pulls.length = 0;
	const second = await quest(...args, ...responses);
	expect(second.code, second.stderr).toBe(UNRECORDED);
	pulls.push({ number: 7, body: "" });
	const third = await quest(...args, ...responses);
	expect(third.code, third.stderr).toBe(0);
	expect(third.stdout).toContain("next escalate");
	pulls[0]!.number = 8;
	const fourth = await quest(...args, ...responses);
	expect(fourth.code, fourth.stderr).toBe(0);
});

fakes("a checkout review cleans up a merged PR after its branch disappears", async () => {
	const { repo } = setup();
	const pulls = [{ number: 7, body: "", branch: "feature" }];
	const github = onGitHub(repo, pulls);
	const run = async () => {
		const result = await quest("--root", repo, "review");
		expect(result.code, result.stderr).toBe(0);
	};
	await run();
	const path = sessionPath(join(repo, ".git"), "pr:acme/widget#7");
	expect(existsSync(path)).toBe(true);
	git(repo, "branch", "-m", "next");
	pulls[0] = { number: 8, body: "", branch: "next" };
	github.merged.add(7);
	await run();
	expect(existsSync(path)).toBe(false);
});

fakes("a closed PR keeps only the head its next round diffs against, and continues from it once reopened", async () => {
	const { repo, args, pull } = fixture();
	const pulls = [pull];
	const github = onGitHub(repo, pulls, true);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
	const fork = git(repo, "remote", "get-url", "upstream");
	// Each head amends the one before, which then only its pin keeps.
	const amend = (number: number, text: string) => {
		git(repo, "checkout", "-q", "--detach", "origin/main");
		write(repo, "src/lib.ts", text);
		git(repo, "commit", "-qam", text.trim());
		const sha = git(repo, "rev-parse", "HEAD");
		git(repo, "push", "-qf", fork, `HEAD:refs/pull/${number}/head`);
		git(repo, "checkout", "-q", "main");
		return sha;
	};
	const reviewed = async (number: number) => {
		const run = await quest(...args, String(number), "--json");
		expect(run.code, run.stderr).toBe(0);
		return JSON.parse(run.stdout).rounds[0];
	};
	const pins = () =>
		git(repo, "for-each-ref", "--format=%(refname)", "refs/quest/reviewed", "refs/quest/pr")
			.split("\n")
			.map((ref) => ref.replace("refs/quest/", ""))
			.sort();
	const seven = (sha: string) => `reviewed/upstream+widget+7/${sha}`;
	const first = amend(7, "export const x = 2;\n");
	pull.sha = first;
	await reviewed(7);
	const second = amend(7, "export const x = 3;\n");
	pull.sha = second;
	await reviewed(7);
	expect(pins()).toEqual(["pr/7", ...[first, second].map(seven).sort()]);

	// Another PR's review finds it closed.
	pulls.pop();
	const other = { ...pull, number: 8, sha: amend(8, "export const x = 4;\n") };
	pulls.push(other);
	await reviewed(8);
	expect(pins()).toEqual(["pr/7", "pr/8", seven(second), `reviewed/upstream+widget+8/${other.sha}`]);

	git(repo, "reflog", "expire", "--expire=now", "--all");
	git(repo, "gc", "-q", "--prune=now");
	expect(() => git(repo, "cat-file", "-e", first)).toThrow();
	pull.sha = amend(7, "export const x = 5;\n");
	pulls.push(pull);
	expect(await reviewed(7)).toMatchObject({ round: 3, head: pull.sha });

	// After a merge, the next named review reclaims even the last log and pin.
	const log = sessionPath(join(repo, ".git"), "pr:upstream/widget#7");
	expect(existsSync(log)).toBe(true);
	pulls.pop();
	github.merged.add(7);
	await reviewed(8);
	expect(existsSync(log)).toBe(false);
	expect(pins()).toEqual(["pr/8", `reviewed/upstream+widget+8/${other.sha}`]);
});

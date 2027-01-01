// The fake GitHub and local git repositories the `quest land` test files share, standing in for github.com,
// with real squash and merge commits behind the fake merge API. test/land.test.ts, and land-queue-*
// are one suite split so `bun test --parallel` runs its files in separate workers.

import { beforeEach, expect } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	configure,
	GIT_SETTINGS,
	initRepository,
	readRemote,
	tempDir,
	template,
} from "@kixel-ai/quest-cli/test/fixture";
import type { GitHubDependencies } from "@kixel-ai/quest-github/client";
import { pin, QUEUE_CHECK } from "@kixel-ai/quest-github/land";
import { fakeGitHub, type Pull, type World } from "@kixel-ai/quest-test-support/github";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import type { Target } from "../src/land";
import { candidateBranch, type OwnQueue, ownPass } from "../src/land-queue";
import { watchPermissions } from "../src/land-watch";

export const bin = fileURLToPath(new URL("../../cli/src/bin.ts", import.meta.url));

export const bunfig = fileURLToPath(new URL("../../../bunfig.toml", import.meta.url));

const resolveEntry = fileURLToPath(new URL("../../cli/test/resolve-entry.ts", import.meta.url));

export const REPOSITORY = { owner: "upstream", repo: "project" };

export const SQUASH: Target = { method: "squash" };

export const MERGE: Target = { method: "merge" };

/**
 * Puts a fake `quest` running this checkout's CLI first on PATH for each test of the calling file, as the merge
 * driver runs `quest resolve` from PATH in CI. Each file calls it: a hook registered when this shared module first
 * loads would bind only to the first file importing it in a shared `bun test` process.
 *
 * It answers the merge driver's two commands without loading the whole CLI, which packages/cli/test/resolve.test.ts
 * runs merges through.
 */
export function questOnPath(): void {
	beforeEach(() => {
		const tools = tempDir();
		const bun = `exec '${process.execPath}' --config='${bunfig}'`;
		const driver = `case "$1 $2" in "help resolve") exit 0;; "resolve "*) shift; ${bun} '${resolveEntry}' "$@";; esac\n`;
		writeFileSync(join(tools, "quest"), `#!/bin/sh\n${driver}${bun} '${bin}' "$@"\n`);
		chmodSync(join(tools, "quest"), 0o755);
		stubEnv("PATH", `${tools}${delimiter}${process.env.PATH}`);
	});
}

/**
 * A bare repository's refs, read from its files without a git process, since the fake forge reads them before
 * every API request.
 */
function readRefs(repository: string): Map<string, string> {
	if (existsSync(join(repository, "reftable"))) throw new Error(`${repository} stores refs in a reftable`);
	const refs = new Map<string, string>();
	const packed = join(repository, "packed-refs");
	if (existsSync(packed))
		for (const line of readFileSync(packed, "utf8").split("\n"))
			if (/^[0-9a-f]{40} /.test(line)) refs.set(line.slice(41), line.slice(0, 40));
	// Loose refs are newer than packed ones; a `.lock` file is an update in flight that has not taken effect.
	for (const entry of readdirSync(join(repository, "refs"), { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || entry.name.endsWith(".lock")) continue;
		const path = join(entry.parentPath, entry.name);
		refs.set(relative(repository, path).replaceAll("\\", "/"), readFileSync(path, "utf8").trim());
	}
	return refs;
}

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export const QUEST = (title: string) => `# [S] ${title}\n\n## Goal\n\n${title}.\n`;

/** The launch quest, which every quest the PRs plan or finish blocks: the list they all edit. */
export const LAUNCH = (entries: string[]) =>
	`# [S] Launch\n\n## Goal\n\nLaunch.\n\n## Required\n\n${entries.map((entry) => `- [${entry}](/quest/m0/${entry}.md)`).join("\n")}\n`;

/** The tip of every forge's main, which the template sets. */
export let forgeBase: string | undefined;

/**
 * Upstream's bare repository with one commit on main, and a work clone whose
 * origin is its github.com URL, before routing that URL to the copy.
 */
export const forge = template((dir) => {
	const origin = initRepository(join(dir, "github", "upstream", "project.git"), { bare: true });
	const work = initRepository(join(dir, "work"));
	const files: Record<string, string> = {
		".gitattributes": "quest/** merge=quest\n",
		"quest/README.md": "# Quests\n\n## Goal\n\nRoot.\n",
		"quest/m0/README.md": "# M0\n\n## Goal\n\nA milestone.\n",
		"quest/m0/launch.md": LAUNCH(["a"]),
		"quest/m0/a.md": "# [S] A\n\n## Goal\n\nA.\n",
		"code.txt": "one\ntwo\nthree\n",
	};
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(work, path, ".."), { recursive: true });
		writeFileSync(join(work, path), content);
	}
	git(work, "add", ".");
	git(work, "commit", "--quiet", "-m", "base");
	git(work, "push", "--quiet", origin, "HEAD:refs/heads/main");
	git(work, "remote", "add", "origin", "https://github.com/upstream/project.git");
	forgeBase = git(work, "rev-parse", "HEAD");
});

/**
 * github.com as local bare repositories: `upstream/project`, a fork for each
 * contributor, and a clone per CI job that reaches them through
 * `https://github.com/` URLs.
 */
export class Forge {
	readonly dir = tempDir();
	readonly hub = join(this.dir, "github");
	readonly origin = join(this.hub, "upstream", "project.git");
	private readonly work = join(this.dir, "work");
	/** PR number to its head, as GitHub's `refs/pull/<n>/head`. */
	readonly world: World;
	private nextPull = 1;

	/** With `ordered`, upstream logs each ref update in order, as GitHub processes pushes, for `settle` to replay. */
	constructor({ ordered = false } = {}) {
		forge(this.dir);
		this.configure(this.work);
		// Git runs the hook several times for each push, so only the tests that replay its log pay for it.
		if (ordered)
			writeFileSync(
				join(this.origin, "hooks", "reference-transaction"),
				`#!/bin/sh\n[ "$1" = committed ] || exit 0\nwhile read -r update; do printf '%s\\n' "$update"; done >> '${join(this.origin, "ref-log")}'\n`,
				{ mode: 0o755 },
			);
		this.world = {
			app: { id: 1, slug: "gate" },
			installation: 5,
			owner: 4,
			users: [{ id: 1, login: "maintainer", name: "Maintainer", email: "maintainer@example.test" }],
			repos: [
				{
					id: 10,
					owner: "upstream",
					name: "project",
					maintainers: ["maintainer"],
					files: [],
					issues: [],
					pulls: [],
					branches: { main: forgeBase! },
					commits: {},
					required: ["quest land", "test"],
				},
			],
		};
	}

	get repo() {
		return this.world.repos[0];
	}

	/** Route github.com URLs to the local bare repositories. */
	configure(dir: string): void {
		configure(dir, { [`url.${this.hub}/.insteadOf`]: "https://github.com/" });
	}

	/** A fresh clone of upstream, as a CI job checks out, routed and with the fixture settings. */
	clone(): string {
		const dir = join(this.dir, `clone-${Math.random().toString(36).slice(2)}`);
		const settings = { [`url.${this.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS };
		const options = Object.entries(settings).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
		git(this.dir, "clone", "--quiet", ...options, "https://github.com/upstream/project.git", dir);
		return dir;
	}

	advance(files: Record<string, string | null>): void {
		git(this.work, "fetch", "--quiet", "origin", "main");
		git(this.work, "checkout", "--quiet", "-B", "main", this.main());
		this.write(files);
		git(this.work, "add", ".");
		git(this.work, "commit", "--quiet", "-m", "advance main");
		git(this.work, "push", "--quiet", "origin", "HEAD:refs/heads/main");
		this.repo.branches.main = this.main();
	}

	/** The author merges the current base into a PR's branch, which moves its head and pin. */
	mergeMain(number: number): string {
		const pull = this.repo.pulls.find((pull) => pull.number === number)!;
		git(this.work, "checkout", "--quiet", "-B", pull.branch, pull.head!);
		git(
			this.work,
			"-c",
			"user.name=Author",
			"-c",
			"user.email=author@example.test",
			"merge",
			"--quiet",
			"--no-edit",
			this.main(),
		);
		const head = git(this.work, "rev-parse", "HEAD");
		git(this.work, "push", "--quiet", "--force", "origin", `${head}:refs/heads/${pull.branch}`);
		git(this.work, "push", "--quiet", "--force", "origin", `${head}:refs/pull/${number}/head`);
		pull.head = head;
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(head) };
		return head;
	}

	/** A writer's push of one more commit to an upstream PR's branch, which GitHub shows on the next request. */
	push(pull: Pull, files: Record<string, string | null>): string {
		git(this.work, "checkout", "--quiet", "--detach", pull.head!);
		this.write(files);
		git(this.work, "add", "--all");
		git(this.work, "commit", "--quiet", "-m", "more");
		const head = git(this.work, "rev-parse", "HEAD");
		git(this.work, "push", "--quiet", "origin", `${head}:refs/heads/${pull.branch}`);
		return head;
	}

	main(): string {
		const main = readRefs(this.origin).get("refs/heads/main");
		if (main === undefined) throw new Error("the upstream has no main");
		return main;
	}

	ref(repository: string, ref: string): string {
		return git(join(this.hub, `${repository}.git`), "rev-parse", ref);
	}

	/** Write each file, deleting those whose content is null. */
	private write(files: Record<string, string | null>): void {
		for (const [path, content] of Object.entries(files)) {
			if (content === null) {
				rmSync(join(this.work, path));
				continue;
			}
			mkdirSync(join(this.work, path, ".."), { recursive: true });
			writeFileSync(join(this.work, path), content);
		}
	}

	/**
	 * Open a PR whose branch writes `files` on the current
	 * base, and queue it as `quest pr land` does. A `contributor` opens it
	 * from their own fork, and `body` goes in its commit's message.
	 */
	pull(
		title: string,
		files: Record<string, string | null>,
		options: { contributor?: string; edits?: boolean; branch?: string; body?: string; pull?: Partial<Pull> } = {},
	): Pull {
		const number = this.nextPull++;
		const branch = options.branch ?? `topic-${number}`;
		git(this.work, "checkout", "--quiet", "-B", branch, this.main());
		this.write(files);
		git(this.work, "add", "--all");
		git(
			this.work,
			"-c",
			"user.name=Author",
			"-c",
			"user.email=author@example.test",
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			title,
			...(options.body ? ["-m", options.body] : []),
			"-m",
			"Co-Authored-By: Helper <helper@example.test>",
		);
		const head = git(this.work, "rev-parse", "HEAD");
		// GitHub keeps every PR's head in the upstream, forks' included.
		const keep = `${head}:refs/pull/${number}/head`;
		if (options.contributor) {
			const fork = join(this.hub, options.contributor, "project.git");
			if (!existsSync(fork)) initRepository(fork, { bare: true });
			git(this.work, "push", "--quiet", fork, `${head}:refs/heads/${branch}`);
			git(this.work, "push", "--quiet", "origin", keep);
		} else {
			git(this.work, "push", "--quiet", "origin", `${head}:refs/heads/${branch}`, keep);
		}
		const pull: Pull = {
			number,
			title,
			author: "author",
			branch,
			head,
			checks: "SUCCESS",
			merge: "CLEAN",
			runs: [{ name: "test", conclusion: "SUCCESS", url: "https://ci.test/1" }],
			review: null,
			landing: true,
			autoMerge: {
				enabledBy: { login: "maintainer", __typename: "User" },
				enabledAt: `2026-10-26T00:00:0${number}Z`,
				commitBody: pin(head),
			},
			contributor: options.contributor,
			maintainerCanModify: options.edits,
			// A contributor's pick reached the queue through `quest pr land`, which a security pass cleared.
			...(options.contributor && { security: { pass: "clear" as const } }),
			...options.pull,
		};
		this.repo.pulls.push(pull);
		return pull;
	}

	/**
	 * GitHub catching up on pushes, before it answers a request: each open PR's
	 * head is its branch's tip, unless `lag` requests remain before it syncs.
	 */
	lag = 0;
	private sync(): void {
		if (this.lag > 0) {
			this.lag--;
			return;
		}
		const open = this.repo.pulls.filter((pull) => !pull.closed);
		if (open.length === 0) return;
		// One read of each repository's refs, and one write of the upstream's PR refs that moved.
		const refs = new Map<string, Map<string, string>>();
		const read = (holder: string) => {
			let found = refs.get(holder);
			if (found === undefined) {
				found = readRefs(join(this.hub, `${holder}.git`));
				refs.set(holder, found);
			}
			return found;
		};
		const pulled = read("upstream/project");
		const updates: string[] = [];
		for (const pull of open) {
			const holder = pull.contributor ? `${pull.contributor}/project` : "upstream/project";
			const tip = read(holder).get(`refs/heads/${pull.branch}`);
			if (tip === undefined) continue;
			pull.head = tip;
			const ref = `refs/pull/${pull.number}/head`;
			if (pulled.get(ref) === tip) continue;
			if (pull.contributor) git(join(this.hub, `${holder}.git`), "push", "--quiet", this.origin, `${tip}:${ref}`);
			else updates.push(`update ${ref} ${tip}\n`);
		}
		if (updates.length > 0)
			execFileSync("git", ["update-ref", "--stdin"], { cwd: this.origin, input: updates.join("") });
	}

	/** Whether GitHub marks a PR merged once a push brings its head into main, before each request. */
	indirect = false;

	/** How much of the upstream's ref log `settle` has replayed. */
	private replayed = 0;
	/** Each upstream branch's tip as of the replayed ref log. */
	private readonly tips = new Map<string, string>();

	/**
	 * GitHub's view after a landing, replaying upstream ref updates in order: a move of main marks merged each open PR
	 * whose head, as its branch stood then, it brings in, and closes the issues it links as closing. A head moved onto
	 * main after main already holds it is never marked merged, as on GitHub.
	 */
	settle(): void {
		if (!existsSync(join(this.origin, "hooks", "reference-transaction"))) throw new Error("this forge logs no refs");
		const path = join(this.origin, "ref-log");
		const log = existsSync(path) ? readFileSync(path, "utf8") : "";
		const updates = log.slice(this.replayed).split("\n").filter(Boolean);
		this.replayed = log.length;
		for (const update of updates) {
			const [, after, ref] = update.split(" ");
			if (!ref.startsWith("refs/heads/")) continue;
			const branch = ref.slice("refs/heads/".length);
			this.tips.set(branch, after);
			if (branch !== "main") continue;
			// Pushes to the default branch close the issues their new commits name in `Closes` lines.
			const before = update.split(" ")[0];
			const range = /^0+$/.test(before) ? after : `${before}..${after}`;
			for (const [, holder, number] of git(this.origin, "log", "--format=%B", range).matchAll(
				/^Closes (\S+)#(\d+)$/gm,
			)) {
				const issue = this.repo.issues.find((issue) => issue.number === Number(number));
				if (holder === "upstream/project" && issue && !issue.closed) {
					issue.closed = true;
					issue.reason = "completed";
				}
			}
			for (const pull of this.repo.pulls) {
				const head = pull.contributor ? pull.head! : (this.tips.get(pull.branch) ?? pull.head!);
				if (pull.closed || !this.reached(head, after)) continue;
				pull.closed = pull.merged = true;
				pull.head = head;
				pull.mergeCommit ??= head;
				for (const issue of this.repo.issues)
					if (pull.closes?.includes(issue.number) && !issue.closed) {
						issue.closed = true;
						issue.reason = "completed";
					}
			}
		}
		this.repo.branches.main = this.main();
	}

	private readonly ancestry = new Map<string, boolean>();
	/** Whether `head` is an ancestor of `main`. */
	private reached(head: string, main: string): boolean {
		const key = `${head} ${main}`;
		let found = this.ancestry.get(key);
		if (found === undefined) {
			found = spawnSync("git", ["-C", this.origin, "merge-base", "--is-ancestor", head, main]).status === 0;
			this.ancestry.set(key, found);
		}
		return found;
	}

	/** The files a `FileTexts` query names, from the real commits; null when `init` asks anything else. */
	private texts(init: RequestInit | undefined): Response | null {
		const { query = "", variables = {} } = init?.body ? JSON.parse(String(init.body)) : {};
		if (!query.includes("query FileTexts(")) return null;
		const files = Object.entries(variables as Record<string, string>).filter(([name]) => /^f\d+$/.test(name));
		const repository = files.map(([name, path]) => {
			const { status, stdout } = spawnSync("git", ["-C", this.origin, "show", path], { encoding: "utf8" });
			return [name, status === 0 ? { text: stdout, isTruncated: false } : null];
		});
		return Response.json({ data: { repository: Object.fromEntries(repository) } });
	}

	/** GitHub's compare of a base with a head, given the changes the real commits hold, which the fake's world does not. */
	private async compared(
		input: Parameters<typeof fetch>[0],
		init: RequestInit | undefined,
		response: Response,
	): Promise<Response> {
		const [, from, head] = /\/compare\/([^/]+)\.\.\.([^/?]+)/.exec(String(input)) ?? [];
		if (!from || !head) return response;
		const range = `${decodeURIComponent(from)}...${head}`;
		if (new Headers(init?.headers).get("Accept")?.includes("diff"))
			return new Response(git(this.origin, "diff", range));
		// The world lacks a head pushed since its last read, and compares a base named by commit another way.
		const known = response.ok && !/^[0-9a-f]{40}$/.test(from);
		const base = decodeURIComponent(from);
		const compared = {
			...(known && ((await response.json()) as object)),
			merge_base_commit: { sha: git(this.origin, "merge-base", base, head) },
			ahead_by: Number(git(this.origin, "rev-list", "--count", `${base}..${head}`)),
			behind_by: Number(git(this.origin, "rev-list", "--count", `${head}..${base}`)),
		};
		const statuses: Record<string, string> = { A: "added", D: "removed", M: "modified" };
		const files = git(this.origin, "diff", "--no-renames", "--name-status", range)
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [code = "M", filename = ""] = line.split("\t");
				return { filename, status: statuses[code[0]!] ?? "modified" };
			});
		return Response.json({ ...compared, files });
	}

	/** The `quest review` statuses the world lists, each targeting its head's diff between the real commits. */
	private async bound(init: RequestInit | undefined, response: Response): Promise<Response> {
		const { query = "", variables = {} } = init?.body ? JSON.parse(String(init.body)) : {};
		if (!query.includes("query ReviewStatuses")) return response;
		const base = this.repo.pulls.find((pull) => pull.number === variables.number)?.base ?? "main";
		const text = (await response.text()).replaceAll(
			/\/compare\/\w+\.\.\.([0-9a-f]{40})/g,
			(_, head) => `/compare/${git(this.origin, "merge-base", base, head)}...${head}`,
		);
		return new Response(text, response);
	}

	readonly merges: { number: number; body: Record<string, unknown>; authorization: string | null }[] = [];
	beforeMerge?: (number: number) => void;
	mismatch?: number;
	/** The PR whose merge commit GitHub reports with another second parent than the head it merged. */
	stranger?: number;

	/** A token for the gate, with `permissions` beyond reading and writing the queue. */
	async deps(permissions: Record<string, string> = {}, exact = false): Promise<GitHubDependencies & { token: string }> {
		const fetch = fakeGitHub(this.world);
		const minted = await fetch("https://api.github.com/app/installations/5/access_tokens", {
			method: "POST",
			headers: { Authorization: "Bearer a.b.c" },
			body: JSON.stringify({
				repositories: ["project"],
				// `exact` grants only `permissions`, as a production App token does, beyond the metadata every one has.
				permissions: exact
					? { metadata: "read", ...permissions }
					: {
							contents: "write",
							pull_requests: "write",
							issues: "write",
							metadata: "read",
							actions: "read",
							...permissions,
						},
			}),
		});
		const { token } = (await minted.json()) as { token: string };
		// The fake refuses a method call, as workerd's fetch does; the CLI calls it as one.
		let clock = 0;
		return {
			quota: "wait",
			fetch: async (input, init) => {
				const number = /\/pulls\/(\d+)\/merge$/.exec(String(input))?.[1];
				if (number && init?.method === "PUT") this.beforeMerge?.(Number(number));
				if (this.indirect) this.settle();
				this.sync();
				// GitHub knows a branch the daemon pushed before it opens a PR from it.
				if (String(input).endsWith("/pulls") && init?.method === "POST") {
					const branch = String(JSON.parse(String(init.body)).head).split(":")[1];
					const tip = spawnSync("git", ["-C", this.origin, "rev-parse", `refs/heads/${branch}`], {
						encoding: "utf8",
					});
					if (tip.status === 0) this.repo.branches[branch] = tip.stdout.trim();
				}
				/** main before a squash or merge commit this request made. */
				let base: string | undefined;
				if (number && init?.method === "PUT") {
					const body = JSON.parse(String(init.body));
					this.merges.push({
						number: Number(number),
						body,
						authorization: new Headers(init.headers).get("Authorization"),
					});
					const pull = this.repo.pulls.find((pull) => pull.number === Number(number))!;
					if (pull.head === body.sha && pull.merge === "CLEAN") {
						// Land in the upstream itself: the merged tree, committed onto main, with the head as a
						// second parent for a merge commit. `pull.squash` holds either.
						const main = this.main();
						const merged = spawnSync("git", ["merge-tree", "--write-tree", main, pull.head!], {
							cwd: this.origin,
							encoding: "utf8",
						});
						if (merged.status !== 0) pull.merge = "DIRTY";
						else {
							const tree = merged.stdout.split("\n")[0];
							const message = `${pull.title} (#${pull.number})`;
							const parents = body.merge_method === "merge" ? [main, pull.head!] : [main];
							pull.squash = git(
								this.origin,
								"commit-tree",
								tree,
								...parents.flatMap((parent) => ["-p", parent]),
								"-m",
								message,
								"-m",
								`Native GitHub ${body.merge_method}`,
							);
							base = main;
							if (this.stranger === pull.number) parents[1] = "e".repeat(40);
							this.repo.commits[pull.squash] = {
								parents,
								tree: this.mismatch === pull.number ? "f".repeat(40) : tree,
								message,
							};
						}
					}
				}
				const texts = this.texts(init);
				if (texts) return texts;
				const response = await this.bound(init, await this.compared(input, init, await fetch(input, init)));
				if (base && response.ok && ((await response.clone().json()) as { merged?: boolean }).merged) {
					const pull = this.repo.pulls.find((pull) => pull.number === Number(number))!;
					// A fast-forward, as the push of a squash on main was: it fails if main moved.
					git(this.origin, "update-ref", "refs/heads/main", pull.squash!, base);
				}
				return response;
			},
			now: () => clock,
			sleep: async (milliseconds) => {
				clock += milliseconds;
			},
			token,
			warn: () => undefined,
		};
	}

	comment(number: number): string | undefined {
		return this.repo.pulls.find((pull) => pull.number === number)?.comments?.at(-1)?.body;
	}
}

/** Arm `pull` as `quest pr land --pick` does: its auto-merge pins the head with the manual marker. */
export function pickFiles(pull: Pull): Pull {
	pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pull.head!, true) };
	return pull;
}

/** The candidate the own queue pushed, if its branch exists. */
export function queued(forge: Forge): string | null {
	return readRefs(forge.origin).get(`refs/heads/${candidateBranch("main")}`) ?? null;
}

/** The PRs the pushed candidate holds, in order, from its commits' `(#<number>)` titles. */
export function members(forge: Forge): number[] {
	const tip = queued(forge);
	if (tip === null) return [];
	return git(forge.origin, "log", "--reverse", "--format=%s", `${forge.main()}..${tip}`)
		.split("\n")
		.filter(Boolean)
		.map((subject) => Number(/ \(#(\d+)\)$/.exec(subject)![1]));
}

/** The queue workflow's run on the candidate branch, reporting the required `test` check on its tip. */
export function report(
	forge: Forge,
	conclusion: "SUCCESS" | "FAILURE" | "SKIPPED" | "NEUTRAL" | null,
	log = "",
	step = conclusion?.toLowerCase() ?? null,
) {
	const sha = queued(forge)!;
	if (conclusion)
		forge.repo.commitRuns = {
			...forge.repo.commitRuns,
			[sha]: [{ name: "test", conclusion, url: "https://ci.test/queue" }],
		};
	const id = (forge.repo.actionRuns ?? []).length + 1;
	forge.repo.actionRuns ??= [];
	forge.repo.actionRuns.push({
		id,
		workflow_id: 1,
		name: "Queue",
		head_branch: candidateBranch("main"),
		head_sha: sha,
		status: conclusion ? "completed" : "in_progress",
		conclusion: conclusion?.toLowerCase() ?? null,
		html_url: `https://github.com/upstream/project/actions/runs/${id}`,
		jobs: [
			{
				id: id * 10,
				name: "Build",
				status: conclusion ? "completed" : "in_progress",
				conclusion: conclusion?.toLowerCase() ?? null,
				html_url: `https://github.com/upstream/project/actions/runs/${id}/job/${id * 10}`,
				steps: [{ name: "Test", conclusion: step }],
				log,
			},
		],
	});
}

/** The latest queue check each PR's current head shows, as `status title`. */
export function shown(forge: Forge): Record<number, string> {
	const found: Record<number, string> = {};
	for (const pull of forge.repo.pulls) {
		const run = (forge.repo.checkRuns ?? [])
			.filter((item) => item.name === QUEUE_CHECK && item.head_sha === pull.head)
			.at(-1);
		if (run) found[pull.number] = `${run.status ?? run.conclusion} ${String(run.output.title)}`;
	}
	return found;
}

/** The watcher's own queue on a fresh forge, and one pass of it, as the daemon runs it, with GitHub's view after it. */
export function queueSetup(
	options: Partial<OwnQueue> = {},
	/** Whether each landing token is minted scoped to `workflows: write` only when asked, as the daemon mints them. */
	scoped = false,
) {
	const forge = new Forge({ ordered: true });
	// GitHub marks a PR merged once a push brings its head into the base, as the queue's landing does.
	forge.indirect = true;
	const queue: OwnQueue = {
		root: forge.clone(),
		state: tempDir(),
		method: "squash",
		batch: 1,
		timeout: 60,
		token: async () => "",
		read: readRemote,
		...options,
	};
	const now = Date.parse("2026-11-07T12:00:00Z");
	/** Requests GitHub refuses, each once. */
	const refuse: ((url: string, init?: RequestInit) => boolean)[] = [];
	/** GitHub's answer to a request in place of the fake's, given the fake's, or nothing to keep it. */
	const intercept: ((
		url: string,
		real: () => Promise<Response>,
		init?: RequestInit,
	) => Promise<Response> | undefined)[] = [];
	/** Warnings the queue logged, the pauses its retries took, and each scoped token's `workflows` grant. */
	const warnings: string[] = [];
	const pauses: number[] = [];
	/** The `workflows` grant of the token each merge request carried: the latest the queue asked for. */
	const scopes: boolean[] = [];
	let latest: boolean | undefined;
	/** Called as the queue asks for a push or merge token, before it gets one. */
	const hooks: { token?: (workflows: boolean) => void; pause?: () => void } = {};
	/** One pass at `minutes` after the first, as the daemon runs it, and GitHub's view after it. */
	const pass = async (minutes = 0) => {
		const forged = await forge.deps(watchPermissions(true).api, true);
		const deps: GitHubDependencies = {
			...forged,
			signal: queue.stop,
			now: () => now + minutes * 60_000,
			warn: (message) => void warnings.push(message),
			sleep: async (delay) => {
				pauses.push(delay);
				hooks.pause?.();
			},
			fetch: (async (input, init) => {
				if (/\/pulls\/\d+\/merge$/.test(String(input)) && init?.method === "PUT" && latest !== undefined)
					scopes.push(latest);
				for (const answer of intercept) {
					const response = answer(String(input), () => forged.fetch(input, init), init);
					if (response) return response;
				}
				const index = refuse.findIndex((matches) => matches(String(input), init));
				if (index < 0) return forged.fetch(input, init);
				refuse.splice(index, 1);
				return Response.json({ message: "Validation Failed" }, { status: 422 });
			}) as typeof fetch,
		};
		queue.token = async (workflows) => {
			hooks.token?.(workflows);
			if (!scoped) return forged.token;
			latest = workflows;
			return (await forge.deps(workflows ? { workflows: "write" } : {})).token;
		};

		const result = await ownPass(REPOSITORY, "main", queue, deps);
		forge.settle();
		// GitHub knows the pushed candidate, with no checks until the workflow reports them.
		const sha = queued(forge);
		if (sha) {
			forge.repo.commitRuns ??= {};
			forge.repo.commitRuns[sha] ??= [];
		}
		return result.lines.map((line) => line.split(" ").slice(0, 2).join(" "));
	};
	return { forge, queue, pass, refuse, intercept, warnings, pauses, scopes, hooks };
}

/** One pick behind the base, so landing it pushes the queue's own merge of the base to its branch, built and passing. */
export async function behind(context: ReturnType<typeof queueSetup>) {
	const pull = context.forge.pull("Old", { "old.txt": "yes" });
	context.forge.advance({ "new.txt": "yes" });
	expect(await context.pass()).toEqual(["building 1"]);
	report(context.forge, "SUCCESS");
	return pull;
}

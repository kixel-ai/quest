// `quest pr park` and the claim that resumes what it kept, on local bare remotes with GitHub replayed in memory.
import { expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type LandingReceipt, type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import { target } from "@kixel-ai/quest-local/pr/claims";
import { parkPull } from "../src/pr/park";
import { routine } from "../src/pr/routine";
import { releaseQuest } from "../src/pr/start";
import { BRANCH, clone, deps, FakeGitHub, git, land, ONE, start, tip, UPSTREAM, upstream } from "./claim-fakes";
import { ONE as ONE_TEXT } from "./fixture";

const PARKED = "parked/m0/epic/one";
const PARKING = "quest-park/m0-epic-one-1";
const ACTION = "- Maintainer (action): plug in the board";
const QUEUE = [{ type: "merge_queue" }];

/** A repository whose quest has a handed-back draft, PR 1, with a commit of work. */
async function blocked(waiting = ACTION) {
	const bare = upstream();
	const github = new FakeGitHub();
	github.bare = bare;
	Object.assign(github.repos.get("example/project")!, { permissions: { push: true } });
	const work = clone(UPSTREAM, { [UPSTREAM]: bare });
	const { worktree } = await start(work, github);
	const sha = write(worktree!, "WIP");
	github.pulls[0]!.body += `\n\n## Waiting\n\n${waiting}\n`;
	return { bare, github, work, worktree: worktree!, sha };
}

/** Commit and push `text` to the claim checked out in `worktree`, returning the commit. */
function write(worktree: string, text: string): string {
	appendFileSync(join(worktree, "WORK"), `${text}\n`);
	git(worktree, "add", "WORK");
	git(worktree, "commit", "-q", "-m", text);
	git(worktree, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
	return git(worktree, "rev-parse", "HEAD");
}

type Repo = Awaited<ReturnType<typeof blocked>>;

/** Squash `number`'s head onto main and mark it merged, as GitHub does. */
function merge({ bare, github }: Repo, number: number): LandingReceipt {
	const pull = github.pulls[number - 1]!;
	const head = pull.head.sha!;
	const commit = git(bare, "commit-tree", `${head}^{tree}`, "-p", "main", "-m", "park");
	git(bare, "update-ref", "refs/heads/main", commit);
	Object.assign(pull, { state: "closed", merged_at: new Date().toISOString() });
	return { outcome: "merged", head };
}

/** What `quest ready` would make of parking PR `number`, read from the repository. */
function kind({ bare, github }: Repo, number: number) {
	const { head, body } = github.pulls[number - 1]!;
	const changed = git(bare, "diff", "--name-status", "main", head.sha!).split("\n");
	expect(changed).toEqual([`M\t${ONE}`]);
	return routine(
		{ branch: head.ref, body, prefix: "", changes: { [ONE]: "modified" } },
		{
			texts: async (at, paths) =>
				new Map(paths.map((path) => [path, git(bare, "show", `${at === "head" ? head.sha : "main"}:${path}`)])),
			draft: async (draft) => {
				const found = github.pulls[draft - 1]!;
				return found.draft && found.state === "open" ? { branch: found.head.ref, sha: found.head.sha! } : null;
			},
		},
	);
}

async function park(
	repo: Repo,
	how: "merge" | "queue" | "skip" = "merge",
	{ quest = null as string | null, number = 1, warnings = [] as string[] } = {},
) {
	const dependencies = deps(repo.github, warnings);
	return parkPull(
		repo.work,
		await target(repo.work, "origin", dependencies),
		{ owner: "example", repo: "project", number },
		quest,
		{
			...dependencies,
			sleep: async () => undefined,
			land: async (parking: PullRequest) => {
				if (quest === null) expect(await kind(repo, parking.number)).toBe("park");
				if (how === "skip") return { skipped: "auto-merge is off" };
				return how === "merge"
					? merge(repo, parking.number)
					: { outcome: "queued", head: repo.github.pulls[parking.number - 1]!.head.sha! };
			},
		},
	);
}

const url = (number: number) => `https://github.com/example/project/pull/${number}`;

test("parks a draft on an ungated base: keeps its commits, moves its waits, then frees the claim", async () => {
	const repo = await blocked();
	const { bare, github, sha } = repo;
	const before = git(repo.work, "status", "--porcelain");
	const lines = await park(repo);
	expect(lines).toEqual([
		`kept ${PARKED} ${sha}`,
		url(2),
		`merged ${github.pulls[1]!.head.sha}`,
		`deleted ${BRANCH}`,
		`closed ${url(1)}`,
	]);
	expect(tip(bare, PARKED)).toBe(sha);
	expect(tip(bare)).toBe("");
	expect(github.pulls[0]).toMatchObject({ state: "closed", comments: [{ body: expect.stringContaining(url(2)) }] });
	expect(github.pulls[1]).toMatchObject({
		head: { ref: PARKING },
		body: expect.stringContaining(`\n\nSupersedes: #1 (head ${sha})`),
	});
	expect(git(bare, "show", `main:${ONE}`)).toBe(
		`${ONE_TEXT}\n## Plan\n\nParked: ${PARKED} @ ${sha} (${url(1)})\n\n## Waiting\n\n${ACTION}`,
	);
	expect(git(repo.work, "status", "--porcelain")).toBe(before);
});

test("a watched base keeps the draft and its claim until the PR lands, and a rerun changes nothing", async () => {
	const repo = await blocked();
	const { bare, github, sha } = repo;
	github.rules = QUEUE;
	expect((await park(repo, "queue")).at(-1)).toBe(`queued ${github.pulls[1]!.head.sha}`);
	expect([tip(bare), tip(bare, PARKED), github.pulls[0]!.state]).toEqual([sha, sha, "open"]);
	await park(repo, "queue");
	expect(github.pulls).toHaveLength(2);
	// Whatever landed it without closing the draft, such as a queue nobody watched, a rerun does the rest.
	merge(repo, 2);
	expect(await park(repo)).toEqual([`deleted ${BRANCH}`, `closed ${url(1)}`]);
	expect(await park(repo)).toEqual([]);
});

test("a PR left for a pick says why, and parking again after a push moves everything to the new head", async () => {
	const repo = await blocked();
	const { bare, github, worktree } = repo;
	const warnings: string[] = [];
	expect((await park(repo, "skip", { warnings })).at(-1)).toBe("not landed: auto-merge is off");
	expect(warnings.at(-1)).toContain(`run quest pr park ${url(1)} again`);
	const sha = write(worktree, "more");
	await park(repo, "skip");
	expect(github.pulls).toHaveLength(2);
	expect(tip(bare, PARKED)).toBe(sha);
	expect(github.pulls[1]!.body).toContain(`(head ${sha})`);

	// A push after it lands keeps the draft, which can then be parked at that head.
	merge(repo, 2);
	const last = write(worktree, "late");
	await park(repo);
	expect(tip(bare, PARKED)).toBe(last);
	expect(git(bare, "show", `main:${ONE}`)).toContain(`Parked: ${PARKED} @ ${last}`);
	expect(git(bare, "show", `main:${ONE}`)).not.toContain(sha);
	expect(tip(bare)).toBe("");
});

test("a push between landing and cleanup keeps the draft and its branch", async () => {
	const repo = await blocked();
	const { bare, github, work, worktree } = repo;
	const dependencies = deps(github);
	let late = "";
	const lines = await parkPull(
		work,
		await target(work, "origin", dependencies),
		{ owner: "example", repo: "project", number: 1 },
		null,
		{
			...dependencies,
			sleep: async () => undefined,
			land: async (parking) => {
				const receipt = merge(repo, parking.number);
				late = write(worktree, "late");
				return receipt;
			},
		},
	);
	expect(lines.at(-1)).toContain(`its head moved to ${late}`);
	expect(tip(bare)).toBe(late);
	expect(github.pulls[0]!.state).toBe("open");
});

test("the quest keeps what the maintainer added, drops waits the claim cleared, and takes the draft's own", async () => {
	const bare = upstream();
	const github = new FakeGitHub();
	github.bare = bare;
	Object.assign(github.repos.get("example/project")!, { permissions: { push: true } });
	const work = clone(UPSTREAM, { [UPSTREAM]: bare });
	land(work, { [ONE]: `${ONE_TEXT}\n## Waiting\n\n- moq-dev/moq: a release\n- o/z: a tag\n` });
	const { worktree } = await start(work, github);
	// Finished work deletes the waits it verified; this one also schedules what remains, and keeps one the base settles.
	writeFileSync(
		join(worktree!, ONE),
		`${ONE_TEXT}\n## Waiting\n\n- o/z: a tag\n\n## Scheduled\n\n- 2099-01-15 - soak ends\n`,
	);
	git(worktree!, "add", ONE);
	const sha = write(worktree!, "WIP");
	land(work, {
		[ONE]: `${ONE_TEXT}\n## Waiting\n\n- moq-dev/moq: a release\n- Maintainer (action): log in\n`,
	});
	github.pulls[0]!.body += "\n\n## Waiting\n\n- o/r: another release\n";
	await park({ bare, github, work, worktree: worktree!, sha });
	expect(git(bare, "show", `main:${ONE}`)).toEndWith(
		"## Waiting\n\n- Maintainer (action): log in\n- o/r: another release\n\n## Scheduled\n\n- 2099-01-15 - soak ends",
	);
});

test("--quest parks a draft whose branch claims none, and never one another branch claims", async () => {
	const repo = await blocked();
	const { bare, github, worktree } = repo;
	git(worktree, "push", "-q", "origin", "HEAD:refs/heads/feat/x");
	github.open("example/project", "feat/x", "example/project", { body: `## Waiting\n\n${ACTION}\n` });
	await expect(park(repo, "merge", { number: 2 })).rejects.toThrow("name one with --quest");
	await expect(park(repo, "merge", { number: 2, quest: ONE })).rejects.toThrow("is claimed by branch");
	git(bare, "branch", "-D", BRANCH);
	expect(await park(repo, "merge", { number: 2, quest: ONE })).toContain(`closed ${url(2)}`);
	expect(tip(bare, PARKED)).toBe(repo.sha);
});

test.each<[string, (repo: Repo) => void, string]>([
	["a base GitHub's auto-merge lands later", ({ github }) => (github.rules = [CHECKS("CI")]), "no quest-land"],
	[
		"a base that needs an approval",
		({ github }) => (github.rules = [{ type: "pull_request", parameters: { required_approving_review_count: 1 } }]),
		"no quest-land",
	],
	["a ready PR", ({ github }) => (github.pulls[0]!.draft = false), "ready for review"],
	["a held draft", ({ github }) => github.labels.set(1, ["quest:active"]), "held by quest:active"],
	["a draft its starter holds", ({ github }) => (github.pulls[0]!.body = ""), "its starter still holds"],
	["a closed draft", ({ github }) => (github.pulls[0]!.state = "closed"), "is closed"],
	["a draft into another base", ({ github }) => (github.pulls[0]!.into = "stable"), "into stable"],
	["a fork's draft", ({ github }) => (github.pulls[0]!.head.repo = { full_name: "me/project" }), "from a fork"],
	[
		"a reader",
		({ github }) => Object.assign(github.repos.get("example/project")!, { permissions: { push: false } }),
		"cannot push",
	],
	[
		"a wait quest check rejects",
		({ github }) => (github.pulls[0]!.body = "## Waiting\n\n- x: [y](/quest/m0/none.md)\n"),
		"fail quest check",
	],
	[
		"a malformed wait",
		({ github }) => (github.pulls[0]!.body = "## Waiting\n\n- Maintainer (me): y\n"),
		"fix ## Waiting",
	],
	["work kept there already", ({ bare }) => void git(bare, "branch", PARKED, orphan(bare)), "already keeps other work"],
])("refuses %s before opening anything", async (_, given, why) => {
	const repo = await blocked();
	given(repo);
	const error = await park(repo).catch((error: unknown) => error);
	expect(error).toBeInstanceOf(Refusal);
	expect((error as Error).message).toContain(why);
	expect(repo.github.pulls).toHaveLength(1);
	expect(tip(repo.bare, PARKING)).toBe("");
	expect(tip(repo.bare)).toBe(repo.sha);
});

const CHECKS = (context: string) => ({
	type: "required_status_checks",
	parameters: { required_status_checks: [{ context }] },
});
const orphan = (bare: string) => git(bare, "commit-tree", "main^{tree}", "-m", "other");

test("quest land's own check is a watched base", async () => {
	const repo = await blocked();
	repo.github.rules = [CHECKS("quest land")];
	expect((await park(repo, "queue")).at(-1)).toStartWith("queued");
});

/** A parked quest whose waits the maintainer settled. */
async function settled() {
	const repo = await blocked();
	await park(repo);
	git(repo.work, "pull", "-q", "origin", "main");
	const text = git(repo.bare, "show", `main:${ONE}`);
	land(repo.work, { [ONE]: `${text.replace(/\n## Waiting[\s\S]*/, "").trimEnd()}\n` });
	return repo;
}

test("a claim resumes the parked commits, and releasing it untouched puts them back", async () => {
	const repo = await settled();
	const { bare, github, work, worktree, sha } = repo;
	const started = await start(work, github);
	expect(git(bare, "rev-parse", `${started.sha}^`)).toBe(sha);
	expect(git(bare, "log", "-1", "--format=%B", started.sha)).toContain(`Quest-Parked: ${PARKED} @ ${sha}`);
	// GitHub names the starter's hold by the PR's first commit, which is the original claim's.
	expect(git(bare, "log", "-1", "--format=%s", started.first)).toBe(`chore(quest): claim ${ONE}`);
	expect(started.first).not.toBe(started.sha);
	expect(tip(bare, PARKED)).toBe("");
	expect(github.pulls.at(-1)!.body).toContain(`Resumes ${url(1)}, parked at ${sha}.`);
	// The clone that parked it moves its old checkout onto the claim.
	expect(git(worktree, "rev-parse", "HEAD")).toBe(started.sha);

	expect(await releaseQuest(work, ONE, "origin", deps(github))).toMatchObject({ branch: BRANCH });
	expect([tip(bare), tip(bare, PARKED)]).toEqual(["", sha]);

	// It can be claimed again, and work on it is no longer released.
	const again = await start(clone(UPSTREAM, { [UPSTREAM]: bare }), github);
	expect(git(bare, "rev-parse", `${again.sha}^`)).toBe(sha);
	git(work, "fetch", "-q", "origin");
	git(worktree, "switch", "-q", "--detach", again.sha);
	write(worktree, "resumed");
	await expect(releaseQuest(work, ONE, "origin", deps(github))).rejects.toThrow("has work beyond");
	expect(tip(bare, PARKED)).toBe("");
});

test("a failed claim leaves the parked branch, a moved one refuses, and a missing one starts clean", async () => {
	const { bare, github, work, sha } = await settled();
	const warnings: string[] = [];
	github.refusing = true;
	await expect(start(work, github)).rejects.toThrow("Validation Failed");
	github.refusing = false;
	expect([tip(bare), tip(bare, PARKED)]).toEqual(["", sha]);

	git(bare, "branch", "-f", PARKED, "main");
	await expect(start(work, github)).rejects.toThrow(/was parked at .* but parked/);
	git(bare, "branch", "-D", PARKED);
	const started = await start(clone(UPSTREAM, { [UPSTREAM]: bare }), github, warnings);
	expect(git(bare, "rev-parse", `${started.sha}^`)).toBe(git(bare, "rev-parse", "main"));
	expect(warnings[0]).toContain("starts without that work");
});

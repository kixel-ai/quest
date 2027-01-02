// `quest merge --land` of a `--base` claim, which retires its quest.

import { describe, expect, test } from "bun:test";
import { retirementBody } from "@kixel-ai/quest-core/pr-body";
import { type ObjectValue, object } from "@kixel-ai/quest-github/client";
import { land } from "../src/pr/land-flow";
import { clean, FakePull, HEAD, PR, refused, URL_ } from "./hold-fixture";

/** The quest a `--base` claim's PR from `quest/m0/example` retires on `main`, and what GitHub holds around it. */
class Retirements {
	static readonly QUEST = "quest/m0/example.md";
	static readonly BRANCH = "retire/quest/m0/example";
	static readonly TRUNK = "1".repeat(40);
	/** Open PRs, as REST lists them. */
	open: ObjectValue[] = [];
	/** Branch tips by name. */
	refs = new Map<string, string>();
	/** Whether the default branch still has the quest. */
	present = true;
	/** The quest's path in the repository, which a quest tree below the root prefixes with its directory. */
	quest = Retirements.QUEST;
	/** The rest of the default branch's tree, as `git/trees?recursive=1` lists it. */
	others = ["quest/README.md", "src/a.ts"];
	/** The files `main...retire/quest/m0/example`, and so its open PR, changes. */
	files: ObjectValue[] = [{ filename: Retirements.QUEST, status: "removed" }];
	/** Another run's commit, which takes the branch between this one's read and its write. */
	racer?: string;
	/** Whether GitHub lists open PRs yet; it may not right after one opens. */
	listed = true;
	concurrent = false;

	constructor(private readonly pull: FakePull) {
		pull.git = (url, init) => this.route(url, init ?? {});
	}

	async route(url: URL, init: RequestInit): Promise<Response | undefined> {
		const method = init.method ?? (init.body ? "POST" : "GET");
		const body = init.body ? (JSON.parse(String(init.body)) as ObjectValue) : {};
		const path = url.pathname.replace("/repos/example/project", "");
		const writes = this.pull.writes;
		if (path === "/pulls" && method === "GET") {
			const [owner, branch] = url.searchParams.get("head")!.split(":");
			const base = url.searchParams.get("base");
			const listed = this.listed ? this.open : [];
			return Response.json(
				listed.filter(
					(pull) => owner === "example" && object(pull.head).ref === branch && object(pull.base).ref === base,
				),
			);
		}
		const numbered = /^\/pulls\/(\d+)$/.exec(path);
		if (numbered && Number(numbered[1]) !== 7) {
			const number = Number(numbered[1]);
			const found = this.open.find((pull) => pull.number === number);
			if (method === "PATCH") {
				found!.body = body.body;
				writes.push(`edit #${number}`);
			}
			return Response.json(found);
		}
		if (path === `/git/ref/heads/${Retirements.BRANCH}`) {
			const sha = this.refs.get(Retirements.BRANCH);
			return sha === undefined ? Response.json({}, { status: 404 }) : Response.json({ object: { sha } });
		}
		const tip = this.refs.get(Retirements.BRANCH);
		if (path === `/compare/main...${Retirements.BRANCH}` || (tip !== undefined && path === `/compare/main...${tip}`))
			return Response.json({ files: this.files });
		if (path === "/commits/main")
			return Response.json({ sha: Retirements.TRUNK, commit: { tree: { sha: "2".repeat(40) } } });
		if (path === `/git/trees/${Retirements.TRUNK}` && url.searchParams.get("recursive") === "1") {
			const files = [...this.others, ...(this.present ? [this.quest] : [])];
			return Response.json({
				sha: "2".repeat(40),
				tree: files.map((file) => ({ path: file, type: "blob" })),
				truncated: false,
			});
		}
		if (path === "/git/trees") {
			writes.push(`tree ${JSON.stringify(body)}`);
			return Response.json({ sha: "3".repeat(40) }, { status: 201 });
		}
		if (path === "/git/commits") {
			writes.push(`commit ${JSON.stringify(body)}`);
			return Response.json({ sha: "4".repeat(40) }, { status: 201 });
		}
		if (path === "/git/refs") {
			if (this.racer !== undefined) this.refs.set(Retirements.BRANCH, this.racer);
			if (this.refs.has(Retirements.BRANCH))
				return Response.json({ message: "Reference already exists" }, { status: 422 });
			writes.push(`ref ${String(body.ref)} ${String(body.sha)}`);
			this.refs.set(String(body.ref).replace("refs/heads/", ""), String(body.sha));
			return Response.json({}, { status: 201 });
		}
		if (path === "/pulls" && method === "POST") {
			writes.push(`open ${String(body.head)} into ${String(body.base)}`);
			const opened = {
				number: 8,
				html_url: "https://github.com/example/project/pull/8",
				head: { ref: body.head, sha: this.refs.get(String(body.head)) },
				base: { ref: body.base },
				body: body.body,
				created_at: "2026-10-21T12:00:00Z",
			};
			this.open.push(opened);
			if (this.concurrent) return Response.json({ message: "Validation Failed" }, { status: 422 });
			return Response.json(opened, { status: 201 });
		}
		return undefined;
	}
}

describe("merge --land of a --base claim", () => {
	const merge = (pull: FakePull) => land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
	const ARM = `enablePullRequestAutoMerge ${HEAD} MERGE`;
	const link = `https://github.com/example/project/blob/main/${Retirements.QUEST}`;

	test.each(["valid", "extra change", "not listed"])(
		"a concurrent retirement PR must be visible and deletion-only (%s)",
		async (race) => {
			const pull = new FakePull();
			pull.baseRef = "release";
			const github = new Retirements(pull);
			github.concurrent = true;
			if (race === "extra change") github.files.push({ filename: "extra.ts", status: "modified" });
			if (race === "not listed") github.listed = false;
			if (race === "valid") {
				await merge(pull);
				expect(pull.writes.at(-1)).toBe(ARM);
			} else {
				await expect(merge(pull)).rejects.toThrow(race === "extra change" ? "changes more" : "Validation Failed");
				expect(pull.writes).not.toContain(ARM);
			}
			expect(github.open).toHaveLength(1);
		},
	);

	test("a blocked retirement refuses the backport before writing to GitHub", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		new Retirements(pull);
		await expect(
			land(
				PR,
				{
					sha: HEAD,
					check: async (head) =>
						head.retire === Retirements.QUEST && head.sha === Retirements.TRUNK
							? [{ path: "quest/m0/other.md", line: 3, message: "link does not resolve" }]
							: [],
				},
				pull.deps(),
			),
		).rejects.toThrow("link does not resolve");
		expect(pull.writes).toEqual([]);
	});

	test("a release PR writes nothing when preflight refuses to land", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		new Retirements(pull);
		pull.allowAutoMerge = false;
		await expect(merge(pull)).rejects.toThrow("auto-merge disabled");
		expect(pull.writes).toEqual([]);
		pull.allowAutoMerge = true;
		pull.comparison = "diverged";
		await expect(merge(pull)).rejects.toThrow("does not contain release");
		expect(pull.writes).toEqual([]);
	});

	test("a release PR opens its quest's deletion-only retirement PR on main first, and reuses it on a retry", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		await merge(pull);
		const tree = { path: Retirements.QUEST, mode: "100644", type: "blob", sha: null };
		const commit = {
			message: `chore(quest): retire ${Retirements.QUEST}`,
			tree: "3".repeat(40),
			parents: [Retirements.TRUNK],
		};
		expect(pull.writes).toEqual([
			`tree ${JSON.stringify({ base_tree: "2".repeat(40), tree: [tree] })}`,
			`commit ${JSON.stringify(commit)}`,
			`ref refs/heads/${Retirements.BRANCH} ${"4".repeat(40)}`,
			`open ${Retirements.BRANCH} into main`,
			// The claim is visible as an open PR before the release PR is armed to land.
			ARM,
		]);
		expect(github.open[0]!.body).toBe(retirementBody(link, Retirements.QUEST, URL_, "release"));
		// A retry, as after auto-merge was disarmed, finds the open retirement PR naming this PR, and writes no more to it.
		pull.autoMerge = null;
		pull.writes.length = 0;
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
		// One naming an earlier, abandoned PR from the branch is pointed at this one.
		github.open[0]!.body = retirementBody(
			link,
			Retirements.QUEST,
			"https://github.com/example/project/pull/3",
			"release",
		);
		pull.autoMerge = null;
		pull.writes.length = 0;
		await merge(pull);
		expect(pull.writes).toEqual(["edit #8", ARM]);
		expect(github.open[0]!.body).toBe(retirementBody(link, Retirements.QUEST, URL_, "release"));
		// Retargeted to another release branch, this PR's retry names that base instead.
		pull.baseRef = "stable";
		pull.autoMerge = null;
		pull.writes.length = 0;
		await merge(pull);
		expect(pull.writes).toEqual(["edit #8", ARM]);
		expect(github.open[0]!.body).toBe(retirementBody(link, Retirements.QUEST, URL_, "stable"));
	});

	test("a retirement PR closes the issues its quest owned, since the release PR cannot", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		pull.questText += "\n## Closes\n\n- [#3](https://github.com/example/project/issues/3)\n";
		const github = new Retirements(pull);
		await merge(pull);
		expect(github.open[0]!.body).toBe(retirementBody(link, Retirements.QUEST, URL_, "release", ["example/project#3"]));
	});

	test("a release PR reuses an open retirement PR only while it just deletes the quest", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		await merge(pull);
		// Someone pushed more to the retirement branch since it opened.
		github.files = [...github.files, { filename: "src/release.ts", status: "modified" }];
		pull.autoMerge = null;
		pull.writes.length = 0;
		expect(await refused(merge(pull))).toContain("its open PR #8 changes more than deleting it");
		expect(pull.writes).toEqual([]);
		// Or replaced the deletion with an edit.
		github.files = [{ filename: Retirements.QUEST, status: "modified" }];
		expect(await refused(merge(pull))).toContain("its open PR #8 changes more than deleting it");
		github.files = [{ filename: Retirements.QUEST, status: "removed" }];
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a release PR reuses a leftover retirement branch only while it just deletes the quest", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		github.refs.set(Retirements.BRANCH, "5".repeat(40));
		github.files = [...github.files, { filename: "src/release.ts", status: "modified" }];
		expect(await refused(merge(pull))).toContain("changes more than deleting it");
		expect(pull.writes).toEqual([]);
		github.files = github.files.slice(0, 1);
		await merge(pull);
		expect(pull.writes).toEqual([`open ${Retirements.BRANCH} into main`, ARM]);
	});

	test("a release PR reuses a retirement branch another run pushed first, only while it just deletes the quest", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		github.racer = "5".repeat(40);
		await merge(pull);
		expect(pull.writes.slice(-2)).toEqual([`open ${Retirements.BRANCH} into main`, ARM]);
		expect(github.refs.get(Retirements.BRANCH)).toBe(github.racer);

		const other = new FakePull();
		other.baseRef = "release";
		const diverged = new Retirements(other);
		diverged.racer = github.racer;
		diverged.files = [...diverged.files, { filename: "src/release.ts", status: "modified" }];
		expect(await refused(merge(other))).toContain("changes more than deleting it");
		expect(other.writes).not.toContain(ARM);
	});

	test("a release PR waits until its retirement PR is listed open", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		github.listed = false;
		expect(await refused(merge(pull))).toContain("is not listed open yet");
		expect(pull.writes).not.toContain(ARM);
		// The retry reuses the PR GitHub now lists.
		github.listed = true;
		pull.writes.length = 0;
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a release PR whose quest main already dropped lands without a retirement PR", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		new Retirements(pull).present = false;
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a PR into main opens no retirement PR", async () => {
		const pull = new FakePull();
		const github = new Retirements(pull);
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
		expect(github.open).toEqual([]);
	});

	test("a retirement PR lands only once the release PR it names merged there", async () => {
		const pull = new FakePull();
		pull.branch = Retirements.BRANCH;
		pull.files = [Retirements.QUEST];
		pull.removed.add(Retirements.QUEST);
		new Retirements(pull);
		const merged = pull.backport;
		const backport = merged.url;
		const named = retirementBody(link, Retirements.QUEST, backport, "release");
		pull.body = named;
		pull.backport = { ...merged, state: "OPEN" };
		expect(await refused(merge(pull))).toContain(`only once ${backport} merges into release; it has not`);
		// Closed without merging, as a failed backport is, it still cannot retire the quest.
		pull.backport = { ...merged, state: "CLOSED" };
		expect(await refused(merge(pull))).toContain("it has not");
		// Only a merged PR from the quest's own branch into another base counts.
		pull.backport = { ...merged, headRefName: "quest/m0/other" };
		expect(await refused(merge(pull))).toContain("not quest/m0/example into release");
		pull.backport = { ...merged, baseRefName: "main" };
		expect(await refused(merge(pull))).toContain("not quest/m0/example into release");
		// Retargeted and merged into another release branch, it never reached the one the body names.
		pull.backport = { ...merged, baseRefName: "stable" };
		expect(await refused(merge(pull))).toContain("into stable, not quest/m0/example into release");
		pull.body = "Summary.";
		expect(await refused(merge(pull))).toContain("names no PR");
		pull.body = retirementBody(link, Retirements.QUEST, backport, "main");
		expect(await refused(merge(pull))).toContain("names no PR");
		expect(pull.writes).toEqual([]);
		pull.body = named;
		pull.backport = merged;
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a retirement PR lands only while its head just deletes the quest", async () => {
		const pull = new FakePull();
		pull.branch = Retirements.BRANCH;
		pull.body = retirementBody(link, Retirements.QUEST, pull.backport.url, "release");
		new Retirements(pull);
		const refusal = `retires ${Retirements.QUEST} only by deleting it, but head ${HEAD} changes more than that`;
		pull.files = [Retirements.QUEST, "src/a.ts"];
		pull.removed.add(Retirements.QUEST);
		expect(await refused(merge(pull))).toContain(refusal);
		// Editing the quest instead of deleting it keeps it claimable on main.
		pull.files = [Retirements.QUEST];
		pull.removed.clear();
		expect(await refused(merge(pull))).toContain(refusal);
		expect(pull.writes).toEqual([]);
		pull.removed.add(Retirements.QUEST);
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a release PR from a quest tree below the root retires the quest in that tree", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		const nested = "packages/app/quest/m0/example.md";
		github.quest = nested;
		// A file at the same relative path outside any quest tree is no quest.
		github.others = ["packages/app/quest/README.md", "docs/quest/m0/example.md"];
		github.files = [{ filename: nested, status: "removed" }];
		await merge(pull);
		expect(pull.writes[0]).toBe(
			`tree ${JSON.stringify({ base_tree: "2".repeat(40), tree: [{ path: nested, mode: "100644", type: "blob", sha: null }] })}`,
		);
		expect(pull.writes.slice(2)).toEqual([
			`ref refs/heads/${Retirements.BRANCH} ${"4".repeat(40)}`,
			`open ${Retirements.BRANCH} into main`,
			ARM,
		]);
		expect(github.open[0]!.body).toBe(
			retirementBody(`https://github.com/example/project/blob/main/${nested}`, nested, URL_, "release"),
		);
		// A retry reuses that PR only while it deletes the nested quest, not one at the root's path.
		github.files = [{ filename: Retirements.QUEST, status: "removed" }];
		pull.autoMerge = null;
		pull.writes.length = 0;
		expect(await refused(merge(pull))).toContain(`its open PR #8 changes more than deleting it`);
		// Two trees with the quest leave which one it claims unknown.
		github.others = ["quest/README.md", Retirements.QUEST, "packages/app/quest/README.md"];
		expect(await refused(merge(pull))).toContain(`claims a quest in more than one quest tree`);
		expect(pull.writes).toEqual([]);
	});

	test("a retirement PR from a quest tree below the root lands only by deleting the quest in that tree", async () => {
		const pull = new FakePull();
		pull.branch = Retirements.BRANCH;
		const nested = "packages/app/quest/m0/example.md";
		const backport = pull.backport.url;
		pull.body = retirementBody(`https://github.com/example/project/blob/main/${nested}`, nested, backport, "release");
		const github = new Retirements(pull);
		github.quest = nested;
		github.others = ["packages/app/quest/README.md"];

		// Deleting a file at the root's relative path leaves the claimed quest on main.
		pull.files = [Retirements.QUEST];
		pull.removed.add(Retirements.QUEST);
		expect(await refused(merge(pull))).toContain(`only by deleting it, but head ${HEAD} changes more than that`);
		expect(pull.writes).toEqual([]);
		pull.files = [nested];
		pull.removed.add(nested);
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
		// Once main no longer has it, there is nothing left to retire.
		github.present = false;
		pull.autoMerge = null;
		pull.writes.length = 0;
		expect(await refused(merge(pull))).toContain("main has no such quest left to delete");
	});

	test("a retirement PR lands only on main", async () => {
		const pull = new FakePull();
		pull.branch = Retirements.BRANCH;
		pull.baseRef = "release";
		new Retirements(pull);
		expect(await refused(merge(pull))).toContain("only on main, not release");
	});
});

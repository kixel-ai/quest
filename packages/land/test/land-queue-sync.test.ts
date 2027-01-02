// The own queue landing `quest-sync/*` pull requests as two-parent merge commits beside squashed ordinary picks,
// against the shared fake GitHub and local git repositories (land-shared.ts).

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PREEXISTING } from "@kixel-ai/quest-cli/pr/landed";
import type { Pull } from "@kixel-ai/quest-test-support/github";
import { resolveQueue } from "../src/land";
import { LOST_PUSH_GRACE } from "../src/land-queue";
import { readRemoval } from "../src/land-recovery";
import { branchesAt } from "../src/land-watch-red";
import {
	git,
	members,
	pickFiles,
	QUEST,
	questOnPath,
	queued,
	queueSetup,
	REPOSITORY,
	report,
	shown,
} from "./land-shared";

questOnPath();

const PROMOTION = "quest-sync/main-to-stable";
const BACK_SYNC = "quest-sync/stable-to-main";
/** The watched `main` as the stable branch, so a promotion targets it. */
const STABLE = { "quest.toml": '[repo]\nmerge = "develop"\nstable = "main"\n' };

/** A quest linking to the quest a, and a base that finishes a meanwhile, which leaves the link dangling. */
const LINKS_A = { "quest/m0/b.md": QUEST("B, after [A](/quest/m0/a.md)") };
const FINISHES_A = { "quest/m0/a.md": null, "quest/m0/launch.md": "# [S] Launch\n\n## Goal\n\nLaunch.\n" };

type Context = ReturnType<typeof queueSetup>;
const parents = ({ forge }: Context, commit: string) =>
	git(forge.origin, "show", "-s", "--format=%P", commit).split(" ");
const message = ({ forge }: Context, commit: string) => git(forge.origin, "show", "-s", "--format=%B", commit);
const branchTip = ({ forge }: Context, branch: string) => git(forge.origin, "rev-parse", `refs/heads/${branch}`);
/** What the PR's latest queue check says. */
const summary = ({ forge }: Context, pull: Pull) =>
	String(forge.repo.checkRuns!.filter((run) => run.head_sha === pull.head).at(-1)!.output.summary);

/** Pass every candidate until the queue is empty: each one's members, with its commits' parent counts. */
async function drain(context: Context) {
	const { forge, pass } = context;
	const built: { picks: number[]; parents: number[] }[] = [];
	for (let turn = 0; turn < 12; turn++) {
		const tip = queued(forge);
		if (tip) {
			const chain = git(forge.origin, "log", "--first-parent", "--reverse", "--format=%P|%s", `main..${tip}`);
			const commits = chain.split("\n").map((line) => line.split("|"));
			built.push({
				picks: commits.map(([, subject]) => Number(/\(#(\d+)\)$/.exec(subject!)![1])),
				parents: commits.map(([shas]) => shas!.split(" ").length),
			});
			report(forge, "SUCCESS");
		}
		if ((await pass()).length === 0 && !queued(forge)) return built;
	}
	throw new Error("the queue did not settle");
}

describe("a sync pull request in a squash queue", () => {
	test("lands a promotion as a merge commit of its untouched head", async () => {
		const context = queueSetup({ batch: 8 });
		const { forge, pass } = context;
		forge.advance({ ...STABLE, "other.txt": "before\n" });
		const sync = forge.pull("Sync [skip ci]", { "sync.txt": "1\n" }, { branch: PROMOTION });
		const head = sync.head!;
		// The base moved on, so the merge is no fast-forward of the head.
		forge.advance({ "other.txt": "after\n" });
		const base = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		const tested = queued(forge)!;
		expect(parents(context, tested)).toEqual([base, head]);
		// The head's own Co-Authored-By stays on the head, which the merge keeps.
		expect(message(context, tested)).toBe("Sync (skip ci) (#1)");
		expect(git(forge.origin, "show", `${tested}:sync.txt`, `${tested}:other.txt`)).toBe("1\nafter");
		expect(summary(context, sync)).toContain("this pull request as a merge commit on main");
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(forge.main()).toBe(tested);
		expect([sync.merged, sync.head]).toEqual([true, head]);
		expect(branchTip(context, PROMOTION)).toBe(head);
		expect(shown(forge)[1]).toBe("success Landed");
	});

	test("ends the batch ahead of it, lands alone, and leaves every ordinary and release pick a squash", async () => {
		const context = queueSetup({ batch: 8 });
		const { forge, pass } = context;
		for (const name of ["one", "two"]) forge.pull(name, { [`${name}.txt`]: "1\n" });
		const sync = forge.pull("Sync", { "sync.txt": "1\n" }, { branch: BACK_SYNC });
		for (const name of ["four", "five"]) forge.pull(name, { [`${name}.txt`]: "1\n" });
		forge.pull("Release", { "CHANGELOG.md": "1\n" }, { branch: "release-plz-2026" });
		await pass();
		expect(summary(context, sync)).toContain("builds this pull request alone as a merge commit on main");
		expect(summary(context, forge.repo.pulls[3]!)).toContain("up to 8 pull requests at a time squashed onto main");
		expect(await drain(context)).toEqual([
			{ picks: [1, 2], parents: [1, 1] },
			{ picks: [3], parents: [2] },
			{ picks: [4, 5], parents: [1, 1] },
			{ picks: [6], parents: [1] },
		]);
		for (const pull of forge.repo.pulls) {
			expect(pull.merged).toBe(true);
			// An ordinary pick's branch moved to its squash, which keeps its co-author.
			if (pull !== sync) expect(message(context, pull.head!)).toContain("Co-authored-by: Helper");
		}
	});

	test("squashes a back-sync into the stable branch, and a release pick alone after it", async () => {
		const context = queueSetup({ batch: 8 });
		context.forge.advance(STABLE);
		context.forge.pull("Back-sync", { "one.txt": "1\n" }, { branch: BACK_SYNC });
		context.forge.pull("Release", { "CHANGELOG.md": "1\n" }, { branch: "release-plz/x" });
		expect(await drain(context)).toEqual([
			{ picks: [1], parents: [1] },
			{ picks: [2], parents: [1] },
		]);
	});

	test("squashes a sync branch from a fork, deleted or not, into the wrong base, or only resembling one", async () => {
		const context = queueSetup({ batch: 8 });
		const { forge } = context;
		for (const [name, options] of Object.entries<Parameters<typeof forge.pull>[2]>({
			fork: { branch: BACK_SYNC, contributor: "outside" },
			deleted: { branch: BACK_SYNC, contributor: "departed", pull: { headDeleted: true } },
			promotion: { branch: PROMOTION },
			lookalike: { branch: `${BACK_SYNC}-2` },
		}))
			forge.pull(name, { [`${name}.txt`]: "1\n" }, options);
		expect(await drain(context)).toEqual([{ picks: [1, 2, 3, 4], parents: [1, 1, 1, 1] }]);
	});

	test("reads the branch names from the base's quest.toml, never the pull request's", async () => {
		const context = queueSetup();
		const { forge, pass } = context;
		// Its head claims main is the stable branch, which would make a promotion into main a sync.
		// Changing [repo] merge/stable requires a manual pick, and even once picked the base decides.
		const pull = forge.pull("Topic", STABLE, { branch: PROMOTION });
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: repo_decisions -->");
		pull.landing = true;
		pull.autoMerge = {
			enabledBy: { login: "maintainer", __typename: "User" },
			enabledAt: "2026-11-07T12:30:00Z",
			commitBody: "",
		};
		pickFiles(pull);
		expect(await drain(context)).toEqual([{ picks: [1], parents: [1] }]);
	});

	test("plans why the base takes no merge commit, while still planning its squashes", async () => {
		const { forge } = queueSetup();
		const refusal = async () =>
			(await resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps())).mergeRefusal;
		expect(await refusal()).toBeNull();
		forge.repo.rules = [{ type: "required_linear_history", ruleset_id: 2 }];
		expect(await refusal()).toContain("required_linear_history");
		forge.repo.rules = [{ type: "pull_request", ruleset_id: 2, parameters: { allowed_merge_methods: ["squash"] } }];
		expect(await refusal()).toContain("allowed_merge_methods without merge");
		forge.repo.mergeMethods = ["squash"];
		expect(await refusal()).toContain("does not allow");
	});

	test.each<[string, (context: Context) => void, string]>([
		[
			"the repository stops allowing merge commits",
			({ forge }) => (forge.repo.mergeMethods = ["squash"]),
			"does not allow",
		],
		[
			"the base's quest.toml turns malformed",
			({ forge }) => forge.advance({ "quest.toml": "[repo\n" }),
			"does not name",
		],
	])("ejects it when %s while it builds, and lands ordinary picks on", async (_, refuse, why) => {
		const context = queueSetup({ batch: 8 });
		const { forge, pass } = context;
		const sync = forge.pull("Sync", { "sync.txt": "1\n" }, { branch: BACK_SYNC });
		const head = sync.head;
		const next = forge.pull("Next", { "next.txt": "1\n" });
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SUCCESS");
		refuse(context);
		expect(await pass()).toEqual(["ejected 1", "building 2"]);
		expect(forge.comment(1)).toContain(why);
		expect(forge.comment(1)).toContain("<!-- quest land: merge_refused -->");
		expect(shown(forge)[1]).toBe("failure Removed from the queue");
		expect([sync.closed, sync.landing, sync.head]).toEqual([undefined, false, head]);
		expect(await drain(context)).toEqual([{ picks: [2], parents: [1] }]);
		expect(next.merged).toBe(true);
	});

	test("keeps both parents when a lost push is pushed again and a restart resumes the landing", async () => {
		const context = queueSetup();
		const { forge, queue, pass, hooks } = context;
		const sync = forge.pull("Sync", { "sync.txt": "1\n" }, { branch: BACK_SYNC });
		const head = sync.head!;
		const base = forge.main();
		await pass();
		const first = queued(forge)!;
		expect(await pass(LOST_PUSH_GRACE)).toEqual(["repushing 1", "building 1"]);
		const second = queued(forge)!;
		expect(second).not.toBe(first);
		expect(parents(context, second)).toEqual([base, head]);
		report(forge, "SUCCESS");
		hooks.token = () => {
			throw new Error("stopped before the fast-forward");
		};
		await expect(pass(LOST_PUSH_GRACE + 1)).rejects.toThrow("stopped before the fast-forward");
		hooks.token = undefined;
		const saved = JSON.parse(readFileSync(join(queue.state, "queue.json"), "utf8"));
		expect(saved.active.members[0].method).toBe("merge");
		expect(await pass(LOST_PUSH_GRACE + 1)).toEqual(["landed 1"]);
		expect(forge.main()).toBe(second);
		expect([sync.merged, sync.head]).toEqual([true, head]);
	});

	test("asks for a workflows token when only the second parent's history changes one", async () => {
		const { forge, pass, hooks } = queueSetup({}, true);
		const workflow = { ".github/workflows/one.yml": "one" };
		pickFiles(forge.pull("Sync", { ...workflow, "sync.txt": "1\n" }, { branch: BACK_SYNC }));
		// The base has the same workflow already, as after a backport, so the merge changes none.
		forge.advance(workflow);
		const grants: boolean[] = [];
		hooks.token = (workflows) => void grants.push(workflows);
		expect(await pass()).toEqual(["building 1"]);
		expect(grants).toContain(true);
	});

	test("refuses a queue state whose members name no method", async () => {
		const { forge, queue, pass } = queueSetup();
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		const path = join(queue.state, "queue.json");
		const saved = JSON.parse(readFileSync(path, "utf8"));
		delete saved.active.members[0].method;
		writeFileSync(path, JSON.stringify(saved));
		await expect(pass()).rejects.toThrow(/queue\.json .*older quest/);
	});

	test("never lands the merge commit once its branch was renamed, and squashes it instead", async () => {
		const context = queueSetup();
		const { forge, pass } = context;
		const sync = forge.pull("Sync", { "sync.txt": "1\n" }, { branch: BACK_SYNC });
		await pass();
		report(forge, "SUCCESS");
		const base = forge.main();
		git(forge.origin, "update-ref", "refs/heads/topic", sync.head!);
		sync.branch = "topic";
		expect(await pass()).toEqual(["refused 1"]);
		expect(forge.main()).toBe(base);
		expect(await drain(context)).toEqual([{ picks: [1], parents: [1] }]);
	});

	test("drops links to quests the base finished, as for any pick", async () => {
		const context = queueSetup();
		const { forge, pass } = context;
		const sync = forge.pull("Sync", LINKS_A, { branch: BACK_SYNC });
		forge.advance(FINISHES_A);
		const base = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		const tested = queued(forge)!;
		expect(parents(context, tested)).toEqual([base, sync.head!]);
		expect(git(forge.origin, "show", `${tested}:quest/m0/b.md`)).toContain("B, after A.");
	});
});

describe("recovery of a dropped sync pull request", () => {
	const GENERATED = '[land.generated]\npaths = ["nix"]\ncommand = ["true"]\n';

	test("a promotion is retried unchanged after its build never started", async () => {
		const { forge, pass } = queueSetup({ timeout: 30 });
		forge.advance(STABLE);
		const sync = forge.pull("Sync", { "sync.txt": "1\n" }, { branch: PROMOTION });
		const head = sync.head;
		await pass();
		report(forge, null);
		const run = forge.repo.actionRuns!.at(-1)!;
		run.status = run.jobs[0]!.status = "queued";
		expect(await pass(30)).toEqual(["removed 1", "requeued 1"]);
		expect([sync.landing, sync.head]).toEqual([true, head]);
	});

	test.each([
		["promotion", PROMOTION, STABLE["quest.toml"], "only the promotion refresh job may write to"],
		["back-sync", BACK_SYNC, "", "the base merge still conflicts"],
		["back-sync's generated file", BACK_SYNC, GENERATED, "needs a configured generator sandbox"],
	])("a conflict in a %s is handed back, its head untouched", async (_, branch, manifest, why) => {
		const context = queueSetup();
		const { forge, pass } = context;
		forge.advance({ "quest.toml": manifest, "nix/hash": "1\n" });
		const sync = forge.pull("Sync", { "nix/hash": "2\n" }, { branch });
		const head = sync.head!;
		forge.advance({ "nix/hash": "3\n" });
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		expect(forge.comment(1)).toContain(why);
		expect(branchTip(context, branch)).toBe(head);
	});

	test("a back-sync takes the base's merge on a dangling quest link", async () => {
		const context = queueSetup();
		const { forge, pass } = context;
		const sync = forge.pull("Sync", LINKS_A, { branch: BACK_SYNC });
		const head = sync.head!;
		forge.advance(FINISHES_A);
		const base = forge.main();
		await pass();
		report(forge, "FAILURE", "quest/m0/b.md:5: link does not resolve: /quest/m0/a.md\n");
		expect(await pass()).toEqual(["removed 1", "requeued 1"]);
		expect(parents(context, branchTip(context, BACK_SYNC))).toEqual([head, base]);
	});

	test("a finding the base already had is not what failed the build", async () => {
		const context = queueSetup();
		const { forge, pass } = context;
		const head = forge.pull("Sync", LINKS_A, { branch: BACK_SYNC }).head!;
		forge.advance(FINISHES_A);
		await pass();
		report(forge, "FAILURE", `quest: ${PREEXISTING} main: quest/m0/b.md:5: link does not resolve: /quest/m0/a.md\n`);
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		expect(branchTip(context, BACK_SYNC)).toBe(head);
	});

	test("failed checks blame no missing generator", async () => {
		const { forge, pass } = queueSetup();
		forge.advance({ "quest.toml": GENERATED, "nix/hash": "1\n" });
		forge.pull("Broken", { "one.txt": "1\n" });
		await pass();
		report(forge, "FAILURE", "error: stale lockfile\n");
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		expect(forge.comment(1)).toContain("the build failed without a deterministic repair");
	});

	test("a fork deleted since hands back instead of pushing to the base repository", async () => {
		const context = queueSetup();
		const { forge, queue, pass } = context;
		const fork = forge.pull("Fork", LINKS_A, { contributor: "outside", edits: true, pull: { headDeleted: true } });
		forge.advance(FINISHES_A);
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "FAILURE", "quest/m0/b.md:5: link does not resolve: /quest/m0/a.md\n");
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.failure!.plan.queue[0]!.repository).toBeNull();
		expect(forge.comment(1)).toContain("its fork was deleted");
		expect(members(forge)).toEqual([]);
		expect(() => branchTip(context, fork.branch)).toThrow();
	});
});

test("reads a commit's merge and stable branches, or null when its quest.toml names none", () => {
	const { forge, queue } = queueSetup();
	const at = (manifest: string | null) => {
		if (manifest !== null) forge.advance({ "quest.toml": manifest });
		git(queue.root, "fetch", "--quiet", "origin");
		return branchesAt(queue.root, forge.main());
	};
	const defaults = { merge: "main", stable: "stable" };
	expect(at(null)).toEqual(defaults);
	expect(at("[land]\n")).toEqual(defaults);
	expect(at('[repo]\nstable = "release"\n')).toEqual({ merge: "main", stable: "release" });
	expect(at('[repo]\nmerge = "dev"\n')).toEqual({ merge: "dev", stable: "stable" });
	for (const bad of ["[repo\n", "[repo]\nstable = 1\n", '[repo]\nmerge = " "\n']) expect(at(bad)).toBeNull();
});

test.each([BACK_SYNC, "ordinary"])("never lands a pull request closed between push attempts (%s)", async (branch) => {
	const { forge, pass, hooks } = queueSetup();
	const pull = forge.pull("Change", { "change.txt": "1\n" }, { branch });
	const main = forge.main();
	expect(await pass()).toEqual(["building 1"]);
	report(forge, "SUCCESS");
	writeFileSync(
		join(forge.origin, "hooks/update"),
		`#!/bin/sh
[ "$1" = refs/heads/main ] || exit 0
rm "$0"
echo 'Repository not found.' >&2
exit 1
`,
		{ mode: 0o755 },
	);
	let retried = false;
	hooks.pause = () => {
		retried = true;
		pull.closed = true;
	};
	expect(await pass()).toEqual(["refused 1"]);
	expect(retried).toBe(true);
	expect(forge.main()).toBe(main);
});

describe("versioned promotion", () => {
	function library(method: "squash" | "merge" = "squash", previewOnly = false) {
		const context = queueSetup({ method });
		const { forge, intercept } = context;
		forge.advance(previewOnly ? STABLE : { ...STABLE, "release-plz.toml": "[workspace]\n" });
		const pull = forge.pull(
			"Promote main to stable",
			{
				"new": "shipping\n",
				...(previewOnly && {
					".github/workflows/nightly.yml":
						"jobs:\n  promote:\n    uses: kixel-ai/quest/.github/workflows/promote.yml@v1\n    with:\n      preview: ./preview\n",
				}),
			},
			{ branch: PROMOTION },
		);
		if (previewOnly) pickFiles(pull);
		const release = { id: 42, tag_name: "v1.0.0" };
		pull.body = [
			"<!-- quest-preview -->",
			`Verified main \`${pull.head}\` against stable \`${forge.main()}\` with latest release \`v1.0.0 (#42)\``,
			"",
			"- crate → 2.0.0 **breaking**",
			"<!-- /quest-preview -->",
			"Migration notes",
		].join("\r\n");
		intercept.push((url) => {
			if (url.includes("/releases?")) return Promise.resolve(Response.json([{ draft: false, prerelease: false }]));
			if (url.endsWith("/releases/latest")) return Promise.resolve(Response.json(release));
		});
		return { ...context, pull, release };
	}

	test("a clean promotion with a current preview keeps both parents", async () => {
		const { forge, pass, pull } = library();
		const stable = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(git(forge.origin, "show", "-s", "--format=%P", forge.main())).toBe(`${stable} ${pull.head}`);
	});

	test("malformed promotion YAML ejects only the promotion and lets a backport land", async () => {
		const { forge, pass } = queueSetup();
		forge.advance({ ...STABLE, ".github/workflows/nightly.yml": "jobs: [ # promote.yml\n" });
		forge.pull("Promote", { change: "release" }, { branch: PROMOTION });
		const backport = forge.pull("Backport", { fix: "backport" });
		expect(await pass()).toEqual(["ejected 1", "building 2"]);
		expect(forge.comment(1)).toContain("nightly.yml");
		expect(forge.comment(1)).toContain("YAML Parse error");
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
		expect(backport.merged).toBeTrue();
	});

	test.each(["stable", "release", "deleted preview", "wrong main"])(
		"a green build does not survive %s drift",
		async (change) => {
			const context = library(change === "release" ? "merge" : "squash");
			const { forge, pass, pull, release } = context;
			expect(await pass()).toEqual(["building 1"]);
			report(forge, "SUCCESS");
			if (change === "stable") forge.advance({ backport: "yes" });
			if (change === "release") release.id++;
			if (change === "deleted preview") pull.body = "";
			if (change === "wrong main") pull.body = pull.body!.replace(pull.head!, forge.main());
			const stable = forge.main();
			expect(await pass()).toContain("ejected 1");
			expect(shown(forge)[1]).toBe("failure Removed from the queue");
			expect(forge.comment(1)).toContain("missing or stale version preview");
			expect(forge.main()).toBe(stable);
		},
	);

	test("a release published after admission stops the final push", async () => {
		const { forge, pass, intercept, release } = library();
		const stable = forge.main();
		await pass();
		report(forge, "SUCCESS");
		let checked = false;
		intercept.unshift((url) => {
			if (!url.endsWith("/releases/latest")) return;
			if (checked) release.id++;
			checked = true;
		});
		expect(await pass()).toEqual(["refused 1"]);
		expect(forge.main()).toBe(stable);
		expect(await pass()).toEqual(["ejected 1"]);
	});

	test.each(["release", "body", "retry"])("rechecks the preview at the actual push (%s)", async (change) => {
		const { forge, pass, hooks, release, pull } = library();
		const stable = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SUCCESS");
		if (change === "retry") {
			writeFileSync(
				join(forge.origin, "hooks/pre-receive"),
				`#!/bin/sh
rm "$0"
echo 'Repository not found.' >&2
exit 1
`,
				{ mode: 0o755 },
			);
			hooks.pause = () => {
				release.id++;
			};
		} else {
			hooks.token = () => {
				if (change === "body") pull.body = "";
				else release.id++;
			};
		}
		expect(await pass()).toEqual(["refused 1"]);
		expect(forge.main()).toBe(stable);
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("missing or stale version preview");
	});

	test("a caller's preview input survives deletion of the PR body, even just before landing", async () => {
		const { forge, pass, intercept, pull } = library("squash", true);
		const stable = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SUCCESS");
		intercept.unshift((url) => {
			if (url.endsWith("/releases/latest")) pull.body = "";
		});
		expect(await pass()).toEqual(["refused 1"]);
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("missing or stale version preview");
		expect(forge.main()).toBe(stable);
	});
});

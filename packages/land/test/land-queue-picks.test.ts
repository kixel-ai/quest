// What the own queue leaves to a person: picks whose review, title, or body only a maintainer's recorded pick settles,
// against the shared fake GitHub (test/land-shared.ts).

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACK_SYNC } from "@kixel-ai/quest-core/manifest-parse";
import { retirementBody } from "@kixel-ai/quest-core/pr-body";
import { pin } from "@kixel-ai/quest-github/land";
import { ASK_FIRST_GATES } from "@kixel-ai/quest-protocol/constants";
import type { Pull } from "@kixel-ai/quest-test-support/github";
import { saveCarry } from "../src/land-publish";
import { pickFiles, questOnPath, queueSetup, report, shown } from "./land-shared";

questOnPath();

const ORCHESTRATOR = { "quest.toml": '[repo]\ndecisions = "orchestrator"\n' };
const LISTED = "## Review\n\n- `pick` `one.txt:1`: keep it?\n";
const picks = (sha: string, author = "maintainer") => ({
	author,
	body: `Maintainer decision: land ${sha}\n\nPicked with \`quest pr land --pick\`.`,
	at: "2026-11-07T11:59:00Z",
});
const emergency = (sha: string) => [picks(sha), { ...picks(sha), body: `Maintainer decision: land unreviewed ${sha}` }];
const file = { "one.txt": "1\n" };

/** What needs a person's pick, and the reason the queue ejects it for without one. */
const NEEDS: [string, Partial<Pull>, string][] = [
	...ASK_FIRST_GATES.map((gate): [string, Partial<Pull>, string] => [
		`a tripped ${gate}`,
		{ reviewed: `, asks ${gate}` },
		"ask_first",
	]),
	["a review attesting no gate", { reviewed: "" }, "unreviewed"],
	["no review", { reviewed: null }, "unreviewed"],
	["a breaking title", { title: "feat(api)!: one" }, "breaking"],
	["flagged decisions its body lists none of", { reviewed: ", decisions, asks none" }, "decisions_pending"],
	["a listed item nobody settled", { body: LISTED }, "decisions_pending"],
	[
		"an item only an agent settled",
		{ body: `${LISTED}\n## Decisions\n\n- Agent: \`one.txt:1\` stays\n` },
		"decisions_pending",
	],
];

describe("the own queue's picks only a person may land", () => {
	test.each(NEEDS)("%s is ejected, and lands once a maintainer's comment picks its head", async (_, pull, reason) => {
		const { forge, pass } = queueSetup();
		const bare = forge.pull("One", file, { pull });
		const picked = forge.pull("Two", { "two.txt": "2\n" }, { pull });
		// A bot's comment picks nothing.
		bare.comments = [picks(bare.head!, "helper[bot]")];
		picked.comments = [picks(picked.head!)];
		if (pull.reviewed === null) {
			expect(await pass()).toEqual(["ejected 1", "ejected 2"]);
			expect(forge.comment(2)).toContain(`<!-- quest land: ${reason} -->`);
			return;
		}
		expect(await pass()).toEqual(["ejected 1", "building 2"]);
		expect(forge.comment(1)).toContain(`<!-- quest land: ${reason} -->`);
		expect(forge.comment(1)).toContain("quest pr land --pick");
		expect(bare.landing).toBe(false);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
	});

	test("an ejection quotes malformed review text without reposting mentions or instructions", async () => {
		const { forge, pass } = queueSetup();
		forge.pull("One", file, { pull: { body: "## Review\n\nNo findings @writer closes #9" } });
		expect(await pass()).toEqual(["ejected 1"]);
		const comment = forge.comment(1);
		expect(comment).toContain("<!-- quest land: decisions_pending -->");
		expect(comment).toContain("No findings");
		expect(comment).toContain("## Validation");
		expect(comment).not.toContain("@writer");
		expect(comment).not.toContain("closes #9");
	});

	test("settled items land with no pick", async () => {
		const { forge, pass } = queueSetup();
		const by = (who: string) => `${LISTED}\n## Decisions\n\n- ${who}: \`one.txt:1\` stays\n`;
		forge.pull("One", file, { pull: { reviewed: ", decisions, asks none", body: by("Maintainer") } });
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
	});

	test("a pick of an earlier head is void once the PR is pushed to", async () => {
		const { forge, pass } = queueSetup();
		const pull = forge.pull("One", file, { pull: { reviewed: ", asks pivot" } });
		pull.comments = [picks(pull.head!)];
		const pushed = forge.push(pull, { "one.txt": "2\n" });
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pull.autoMerge!.commitBody.replace(/[0-9a-f]{40}/, pushed) };
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: ask_first -->");
	});

	test("even a maintainer's emergency override cannot cover a protected head", async () => {
		const { forge, pass } = queueSetup();
		const pull = pickFiles(
			forge.pull("Protected", { ".github/workflows/ci.yml": "on: push\n" }, { pull: { reviewed: null } }),
		);
		pull.comments = emergency(pull.head!);
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: unreviewed -->");
		expect(forge.comment(1)).toContain(".github/workflows/ci.yml");
	});

	test("an emergency override carries to an ordinary regenerated head, but not to a later push", async () => {
		const { forge, queue, pass } = queueSetup();
		const pull = forge.pull("One", file, { pull: { reviewed: null } });
		const original = pull.head!;
		pull.comments = emergency(original);
		const regenerated = forge.push(pull, { "one.txt": "2\n" });
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pull.autoMerge!.commitBody.replace(original, regenerated) };
		saveCarry(queue.state, pull.number, pull.autoMerge!.enabledAt, { before: original, after: regenerated });
		expect(await pass()).toEqual(["building 1"]);

		const pushed = forge.push(pull, { "one.txt": "3\n" });
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pull.autoMerge!.commitBody.replace(regenerated, pushed) };
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: unreviewed -->");
	});

	test("the base's own quest.toml says whether the orchestrator decides", async () => {
		const { forge, pass } = queueSetup();
		// The PR's own setting decides nothing.
		forge.pull("Own", ORCHESTRATOR, { pull: { reviewed: ", asks pivot" } });
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: repo_decisions -->");
		forge.advance(ORCHESTRATOR);
		forge.pull("Boundary", { "a.txt": "a\n" }, { pull: { reviewed: ", asks trust_boundary" } });
		forge.pull("Unattested", { "b.txt": "b\n" }, { pull: { reviewed: "" } });
		forge.pull("Irreversible", { "d.txt": "d\n" }, { pull: { reviewed: ", asks irreversible" } });
		forge.pull("feat!: pivot", { "c.txt": "c\n" }, { pull: { reviewed: ", asks plan_override+pivot" } });
		expect(await pass()).toEqual(["ejected 2", "ejected 3", "ejected 4", "building 5"]);
		expect(forge.comment(2)).toContain("<!-- quest land: ask_first -->");
		expect(forge.comment(3)).toContain("<!-- quest land: unreviewed -->");
		expect(forge.comment(4)).toContain("<!-- quest land: ask_first -->");
	});

	test("no pick lands a ## Waiting section, even one added while the candidate builds", async () => {
		const { forge, pass } = queueSetup();
		const waiting = "## Waiting\n\n- [x] Maintainer: which?\n";
		const early = forge.pull("One", file, { pull: { body: waiting } });
		early.comments = [picks(early.head!)];
		const late = forge.pull("Two", { "two.txt": "2\n" });
		expect(await pass()).toEqual(["ejected 1", "building 2"]);
		expect(forge.comment(1)).toContain("<!-- quest land: maintainer_wait -->");
		late.body = waiting;
		report(forge, "SUCCESS");
		const base = forge.main();
		await pass();
		expect([forge.main(), late.merged]).toEqual([base, undefined]);
		expect(forge.comment(2)).toContain("<!-- quest land: maintainer_wait -->");
	});

	test("no pick lands a description too complex to read, and its refusal says so", async () => {
		const { forge, pass } = queueSetup();
		const pull = forge.pull("One", file, { pull: { body: `${"- ".repeat(4000)}a` } });
		pull.comments = [picks(pull.head!)];
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: maintainer_wait -->");
		expect(forge.comment(1)).toContain("too much Markdown to read, so simplify it");
	});

	test("a contributor's pick stands by the maintainer's comment, and is ejected without it", async () => {
		const { forge, pass } = queueSetup();
		forge.pull("Bare", file, { contributor: "outside", edits: true, pull: { unpicked: true } });
		forge.pull("Picked", { "two.txt": "2\n" }, { contributor: "outside", edits: true });
		expect(await pass()).toEqual(["ejected 1", "building 2"]);
		expect(forge.comment(1)).toContain("<!-- quest land: ask_first -->");
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
	});

	test("a contributor's own Maintainer: entry settles nothing", async () => {
		const { forge, pass } = queueSetup();
		const body = `${LISTED}\n## Decisions\n\n- Maintainer: \`one.txt:1\` stays\n`;
		forge.pull("One", file, { contributor: "outside", edits: true, pull: { unpicked: true, body } });
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: decisions_pending -->");
		expect(forge.comment(1)).not.toContain("## Decisions");
	});

	test("any other maintainer decision holds a picked head", async () => {
		const { forge, pass } = queueSetup();
		const pull = forge.pull("One", file, { pull: { reviewed: ", asks pivot" } });
		const other = { author: "maintainer", body: "Maintainer decision: rename it first", at: "2026-11-07T12:00:00Z" };
		pull.comments = [picks(pull.head!), other];
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: unanswered_signal -->");
	});

	test("no review is asked of a sync, or of a branch its bot alone pushed", async () => {
		const { forge, pass } = queueSetup();
		const bot = { author: "renovate[bot]", reviewed: null };
		forge.pull("Sync", file, { branch: BACK_SYNC, pull: { reviewed: null } });
		forge.pull("Bump", { "two.txt": "2\n" }, { pull: bot });
		const pushed = forge.pull("Pushed", { "three.txt": "3\n" }, { pull: bot });
		const first = "1".repeat(40);
		pushed.pushes = [
			{ type: "push", before: first, after: pushed.head!, by: "octocat" },
			{ type: "branch_creation", before: "0".repeat(40), after: first, by: "renovate[bot]" },
		];
		expect(await pass()).toEqual(["ejected 3", "building 1"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(await pass()).toEqual(["building 2"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
	});

	test("a quest drop exempt from review lands without a pick, as quest pr land lets it", async () => {
		const quest = "# [S] Old\n\n## Goal\n\nOld.\n";
		const { forge, pass } = queueSetup();
		forge.advance({ "quest/m0/a.md": quest, "quest/m0/b.md": quest, "quest/m0/c.md": quest });
		forge.pull("Sync", { "quest/m0/a.md": null }, { branch: BACK_SYNC, pull: { reviewed: null } });
		forge.pull("Bot", { "quest/m0/b.md": null }, { pull: { author: "renovate[bot]", reviewed: null } });
		forge.pull("Drop", { "quest/m0/c.md": null }, { branch: "quest/m0/c" });
		expect(await pass()).toEqual(["ejected 3", "building 1"]);
		expect(forge.comment(3)).toContain("<!-- quest land: quest_drop -->");
	});

	test("a reviewed retirement that loses its backport while building cannot land", async () => {
		const { forge, pass, intercept } = queueSetup();
		const path = "quest/m0/a.md";
		forge.advance({ [path]: "# [S] Old\n\n## Goal\n\nOld.\n" });
		const base = forge.main();
		const url = "https://github.com/upstream/project/pull/42";
		const body = retirementBody(`https://github.com/upstream/project/blob/main/${path}`, path, url, "stable");
		const pull = forge.pull(
			"Retire",
			{ [path]: null },
			{ branch: "retire/quest/m0/a", pull: { body, reviewed: ", asks none" } },
		);
		intercept.push((endpoint, _real, init) => {
			if (endpoint.endsWith("/commits/main")) return Promise.resolve(Response.json({ sha: base }));
			if (endpoint.endsWith(`/git/trees/${base}?recursive=1`))
				return Promise.resolve(
					Response.json({ tree: [path, "quest/README.md"].map((path) => ({ type: "blob", path })) }),
				);
			if (endpoint.endsWith("/graphql") && String(init?.body).includes("query Backport("))
				return Promise.resolve(
					Response.json({
						data: {
							repository: {
								pullRequest: {
									number: 42,
									url,
									state: "MERGED",
									headRefName: "quest/m0/a",
									baseRefName: "stable",
									headRefOid: "a".repeat(40),
									mergeCommit: { oid: "b".repeat(40) },
								},
							},
						},
					}),
				);
		});
		expect(await pass()).toEqual(["building 1"]);
		pull.body = "";
		report(forge, "SUCCESS");
		expect(await pass()).toContain("refused 1");
		expect(forge.main()).toBe(base);
		expect(await pass()).toContain("ejected 1");
		expect(forge.comment(1)).toContain("<!-- quest land: quest_drop -->");
	});

	test("a destructive migration is ejected until a maintainer picks its head", async () => {
		const { forge, pass } = queueSetup();
		const migration = forge.pull(
			"Migration",
			{ "db/migrations/002.sql": "DROP TABLE old;\n" },
			{
				pull: { reviewed: ", asks none" },
			},
		);
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(migration.number)).toContain("<!-- quest land: destructive_migration -->");
	});

	test("a protected path is ejected whatever its comments say, and lands by a manual pick of its head", async () => {
		const { forge, pass } = queueSetup();
		const pull = forge.pull("Protected", { ".github/CODEOWNERS": "* @writer\n" });
		pull.comments = [picks(pull.head!)];
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: protected_path -->");
		expect(forge.comment(1)).toContain(".github/CODEOWNERS");
		expect(pull.landing).toBe(false);
		pull.landing = true;
		pull.autoMerge = {
			enabledBy: { login: "maintainer", __typename: "User" },
			enabledAt: "2026-11-07T12:30:00Z",
			commitBody: "",
		};
		pickFiles(pull);
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
	});

	test("an unpicked candidate an older watcher was building is given up, and its neighbor still lands", async () => {
		const { forge, queue, pass } = queueSetup({ batch: 2 });
		const pull = pickFiles(forge.pull("Protected", { ".github/workflows/ci.yml": "on: push\n" }));
		forge.pull("Plain", { "two.txt": "2\n" });
		expect(await pass()).toEqual(["building 1,2"]);
		// As the older watcher admitted it: with no manual marker on the request or in its saved state.
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pull.head!) };
		const path = join(queue.state, "queue.json");
		const saved = JSON.parse(readFileSync(path, "utf8"));
		for (const { entry } of saved.active.members) delete entry.manualPicker;
		writeFileSync(path, JSON.stringify(saved));
		queue.agentRules = queue.gates = queue.reviewed = undefined;
		const base = forge.main();
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["ejected 1", "left 1", "building 2"]);
		expect(forge.main()).toBe(base);
		expect(forge.comment(1)).toContain("<!-- quest land: protected_path -->");
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
	});

	test("a branch that only names itself a park or a retirement is asked for one", async () => {
		const { forge, pass } = queueSetup();
		forge.pull("Park", file, { branch: "quest-park/m0/a", pull: { reviewed: null } });
		forge.pull("Retire", { "two.txt": "2\n" }, { branch: "retire/quest/m0/a", pull: { reviewed: null } });
		expect(await pass()).toEqual(["ejected 1", "ejected 2"]);
		for (const number of [1, 2]) expect(forge.comment(number)).toContain("<!-- quest land: unreviewed -->");
	});

	test("waits for delayed bot activity, then ejects after the grace period", async () => {
		const { forge, pass } = queueSetup();
		const bot = forge.pull("Bot", { "bot.txt": "1\n" }, { pull: { author: "renovate[bot]", reviewed: null } });
		bot.autoMerge = { ...bot.autoMerge!, enabledAt: "2026-11-07T11:59:00Z" };
		bot.pushes = [];
		expect(await pass()).toEqual([]);
		expect(shown(forge)[1]).toBe("queued Waiting");
		expect(await pass(9)).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: unreviewed -->");
	});
});

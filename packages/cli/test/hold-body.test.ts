// What `quest ready` and `quest merge --land` require of a PR's body.

import { describe, expect, test } from "bun:test";
import { land } from "../src/pr/land-flow";
import { finish } from "../src/pr/ready";
import { clean, FakePull, HEAD, PR, refused, URL_ } from "./hold-fixture";

describe("Caused by finder validation in ready and merge --land", () => {
	const trailingProse =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#900](https://github.com/kixel-ai/dotfiles/pull/900) - broke hook (found by check; severity medium). Extra sentence on the same line.\n";
	const unknownFinder =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#880](https://github.com/kixel-ai/dotfiles/pull/880) - slow path (found by measurement; severity low)\n";
	const unnamedReviewer =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#881](https://github.com/kixel-ai/dotfiles/pull/881) - missed guard (found by reviewer; severity high)\n";
	const unrated =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#882](https://github.com/kixel-ai/dotfiles/pull/882) - broke hook (found by check)\n";
	const badSeverity =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#883](https://github.com/kixel-ai/dotfiles/pull/883) - broke hook (found by check; severity critical)\n";
	const validBody =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#900](https://github.com/kixel-ai/dotfiles/pull/900) - broke hook (found by check; severity medium)\n";
	const noCulprit =
		"Summary.\n\n## Caused by\n\n- No single PR caused this: upstream tool changed its output format.\n";

	test.each([
		["trailing prose after finder group", trailingProse, "line 5", "no finder from"],
		["unknown finder", unknownFinder, "line 5", "no finder from"],
		["unnamed reviewer", unnamedReviewer, "line 5", "without giving a name"],
		["missing severity", unrated, "line 5", "no severity"],
		["unknown severity", badSeverity, "line 5", "no severity"],
	])("ready refuses %s with and without a hold token", async (_label, body, line, detail) => {
		const held = new FakePull();
		held.draft = true;
		held.body = `## Waiting\n\n- Maintainer: pick\n\n${body}`;
		const token = held.label("quest:active")!;
		const heldReason = await refused(finish(PR, token, held.deps(), clean));
		expect(heldReason).toContain(detail);
		expect(heldReason).toContain(`holds quest:active as token ${token}`);
		expect(held.draft).toBe(true);
		expect(held.writes).toEqual([]);

		const unheld = new FakePull();
		unheld.draft = true;
		unheld.body = body;
		const unheldReason = await refused(finish(PR, null, unheld.deps(), clean));
		expect(unheldReason).toContain(line);
		expect(unheldReason).toContain(detail);
		expect(unheld.draft).toBe(true);
		expect(unheld.writes).toEqual([]);
	});

	test.each([
		["trailing prose after finder group", trailingProse, "line 5", "no finder from"],
		["unknown finder", unknownFinder, "line 5", "no finder from"],
		["unnamed reviewer", unnamedReviewer, "line 5", "without giving a name"],
		["missing severity", unrated, "line 5", "no severity"],
		["unknown severity", badSeverity, "line 5", "no severity"],
	])(
		"merge --land refuses %s before running quest check, and lands after body fix on the same head",
		async (_label, body, line, detail) => {
			const pull = new FakePull();
			pull.body = body;
			let checked = 0;
			const check = async () => {
				checked++;
				return [];
			};
			const reason = await refused(land(PR, { sha: HEAD, method: "squash", check }, pull.deps()));
			expect(reason).toContain(URL_);
			expect(reason).toContain(line);
			expect(reason).toContain(detail);
			expect(checked).toBe(0);
			expect(pull.writes).toEqual([]);

			// Fixing the PR description alone on the same head lets landing proceed.
			pull.body = validBody;
			await land(PR, { sha: HEAD, method: "squash", check }, pull.deps());
			expect(checked).toBe(1);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
		},
	);

	test("merge --land rechecks Caused by on reread if the body becomes invalid during quest check", async () => {
		const pull = new FakePull();
		pull.body = validBody;
		const check = async () => {
			pull.body = unknownFinder;
			return [];
		};
		const reason = await refused(land(PR, { sha: HEAD, method: "squash", check }, pull.deps()));
		expect(reason).toContain("line 5");
		expect(reason).toContain("no finder from");
		expect(pull.writes).toEqual([]);
	});

	test("ready and merge --land accept a no-culprit explanation without a finder", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = noCulprit;
		await finish(PR, null, pull.deps(), clean);
		expect(pull.draft).toBe(false);
		pull.writes.length = 0;
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
	});
});

describe("AFK (unsure) decisions in merge --land", () => {
	const unsure =
		"Summary.\n\n## Decisions\n\n- AFK (unsure): kept the cache — cheaper (alternatives: drop it)\n- AFK (unsure): split the module\n";
	const settled = unsure.replaceAll("AFK (unsure):", "Maintainer:");
	const refusal = `${URL_} has 2 unsettled AFK (unsure) decisions; settle each \`AFK (unsure):\` decision in \`## Decisions\` with /quest-back first, then land it again`;

	test("refuses before running quest check, and lands once /quest-back settles each on the same head", async () => {
		const pull = new FakePull();
		pull.body = unsure;
		let checked = 0;
		const check = async () => {
			checked++;
			return [];
		};
		expect(await refused(land(PR, { sha: HEAD, method: "squash", check }, pull.deps()))).toBe(refusal);
		expect(checked).toBe(0);
		expect(pull.writes).toEqual([]);

		pull.body = settled;
		await land(PR, { sha: HEAD, method: "squash", check }, pull.deps());
		expect(checked).toBe(1);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
	});

	test("ready still hands an unsettled PR to reviewers, as /quest-afk holds it ready", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = unsure;
		await finish(PR, null, pull.deps(), clean);
		expect(pull.draft).toBe(false);
	});

	test("rechecks the body reread after quest check", async () => {
		const pull = new FakePull();
		pull.body = settled;
		const check = async () => {
			pull.body = unsure;
			return [];
		};
		expect(await refused(land(PR, { sha: HEAD, method: "squash", check }, pull.deps()))).toBe(refusal);
		expect(pull.writes).toEqual([]);
	});

	test("rechecks the body reread after GitHub refuses auto-merge on a clean head", async () => {
		const pull = new FakePull();
		pull.body = settled;
		pull.mergeState = "UNKNOWN";
		pull.beforeAutoMerge = () => {
			pull.mergeState = "CLEAN";
			pull.body = unsure;
			return "Pull request is in clean status";
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toBe(refusal);
		expect(pull.state).toBe("OPEN");
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});
});

describe("conventional titles in ready and land", () => {
	const titled = (title: string, set: Partial<FakePull> = {}) =>
		Object.assign(new FakePull(), { title, releasePlz: "release-plz.toml" }, set);
	const ready = (pull: FakePull) => finish(PR, null, pull.deps(), clean);
	const pick = (pull: FakePull, auto: boolean) => land(PR, { sha: pull.head, auto, check: clean }, pull.deps());

	test.each([
		["release-plz.toml", { releasePlz: "release-plz.toml" }],
		[".release-plz.toml", { releasePlz: ".release-plz.toml" }],
		["quest.toml", { releasePlz: null, manifestText: "[repo]\nconventional_titles = true\n" }],
		["invalid", { releasePlz: null, manifestText: '[repo]\nconventional_titles = "no"\n' }],
	])("refuse another title by %s, naming the repair, and write nothing", async (source, set) => {
		for (const act of [ready, (pull: FakePull) => pick(pull, true), (pull: FakePull) => pick(pull, false)]) {
			const pull = titled("Add x", set);
			const message = await refused(act(pull));
			expect(message).toContain(source);
			expect(message).toContain("quest pr edit https://github.com/example/project/pull/");
			expect(message).toContain('--title "<type>(<scope>): <summary>"');
			expect(pull.writes).toEqual([]);
		}
	});

	test("ready takes a conventional title, an opted-out base, and exempt PRs", async () => {
		const bot = { login: "dependabot", association: "NONE", type: "Bot" as const };
		for (const pull of [
			titled("feat(api)!: x"),
			titled("Add x", { releasePlz: null }),
			titled("Add x", { manifestText: "[repo]\nconventional_titles = false\n" }),
			titled("Promote main to stable", { branch: "quest-sync/main-to-stable" }),
			titled("Release", { branch: "release-plz-2026" }),
			titled("Bump x", { author: bot }),
		])
			expect(await ready(pull)).toEqual({ hold: null, cleared: false });
		for (const set of [{ branch: "release-plz-2026" }, { author: bot }])
			expect(await refused(ready(titled("Release", { ...set, fork: true })))).toContain("no Conventional Commit");
	});

	test("the base's live config decides, and a title edited during quest check is judged again", async () => {
		const pull = titled("Add x", { releasePlz: null });
		await ready(pull);
		pull.releasePlz = "release-plz.toml";
		expect(await refused(pick(pull, true))).toContain("release-plz.toml");
		const edited = titled("fix: x", { draft: true });
		const check = async () => {
			edited.title = "Add x";
			return [];
		};
		expect(await refused(finish(PR, null, edited.deps(), check))).toContain("no Conventional Commit");
		expect(edited.draft).toBe(true);
		const landing = titled("fix: x");
		const during = async () => {
			landing.title = "Add x";
			return [];
		};
		expect(await refused(land(PR, { sha: landing.head, check: during }, landing.deps()))).toContain(
			"no Conventional Commit",
		);
		expect(landing.writes).toEqual([]);
		// The base may adopt the policy meanwhile, too.
		const adopting = titled("Add x", { releasePlz: null });
		const adopt = async () => {
			adopting.releasePlz = "release-plz.toml";
			return [];
		};
		expect(await refused(land(PR, { sha: adopting.head, check: adopt }, adopting.deps()))).toContain(
			"no Conventional Commit",
		);
		expect(adopting.writes).toEqual([]);
	});
});

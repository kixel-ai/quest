// What `quest ready` and `quest merge --land` require of a PR's body.

import { describe, expect, test } from "bun:test";
import { finish, land } from "../src/pr/hold";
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

import { expect, test } from "bun:test";
import { TODAY } from "@kixel-ai/quest-test-support/today";
import { type Doc, parse } from "../src/doc";
import {
	handBackItems,
	handBackWaits,
	handedBack,
	openMaintainerWaits,
	questItems,
	withoutHandBack,
} from "../src/pr-body";
import { check } from "../src/rules";
import { gating, unblocked, waiting } from "../src/unblocked";
import { onMaintainer, readWait, standingWaits, waitLine } from "../src/waiting";

const handBackProblems = (body: string) => handBackItems(body).flatMap((item) => item.problems);

/** A tree of two milestones and their quests. */
function tree(m0: Record<string, string>, m1: Record<string, string> = {}): Doc[] {
	const milestone = (name: string, quests: Record<string, string>) => [
		parse(`quest/${name}/README.md`, `# ${name}\n\n## Goal\n\nWork.\n`),
		...Object.entries(quests).map(([q, body]) =>
			parse(`quest/${name}/${q}`, `# [S] ${q}\n\n## Goal\n\nWork.\n${body}`),
		),
	];
	return [parse("quest/README.md", "# Quests\n\n## Goal\n\nAll.\n"), ...milestone("m0", m0), ...milestone("m1", m1)];
}

test("a wait opens with its party", () => {
	const doc = parse(
		"quest/m0/a.md",
		"# [S] A\n\n## Goal\n\nA.\n\n## Waiting\n\n- Maintainer: open the account,\n  then check `GET /server`.\n- moq-dev/moq: a release carries the fix.\n- No party is named here\n- This sentence runs on far too long before it reaches a colon: so it is prose\n",
	);
	const [account, release, none, prose] = doc.entries.map((entry) => readWait(entry).wait);
	expect(account).toEqual({
		line: 9,
		party: "Maintainer",
		kind: "prose",
		text: "open the account, then check GET /server.",
	});
	expect(release).toMatchObject({ party: "moq-dev/moq", kind: "prose", text: "a release carries the fix." });
	expect(none).toBeNull();
	expect(prose).toBeNull();
});

test("Maintainer (action) and (PC) are the maintainer's actions, and no other qualifier parses", () => {
	const doc = parse(
		"quest/m0/a.md",
		"# [S] A\n\n## Waiting\n\n- Maintainer (PC): unlock the vault.\n- maintainer(pc): plug in the camera.\n" +
			"- Maintainer (local): log in.\n- Maintainers: agree.\n- Maintainer (Action): approve the install.\n",
	);
	const [vault, camera, local, plural, install] = doc.entries.map((entry) => readWait(entry).wait);
	expect(vault).toEqual({ line: 5, party: "Maintainer", kind: "action", pc: true, text: "unlock the vault." });
	expect(camera).toMatchObject({ party: "Maintainer", kind: "action", pc: true });
	expect(local).toBeNull();
	expect(plural).toBeNull();
	expect(install).toEqual({ line: 9, party: "Maintainer", kind: "action", pc: false, text: "approve the install." });
	expect(onMaintainer(vault!)).toBe(true);
	const outside = readWait({ line: 1, parts: ["User research: report results."] }).wait;
	expect(outside).toMatchObject({ party: "User research", kind: "prose" });
	expect(onMaintainer(outside!)).toBe(false);
	expect(handBackWaits("## Waiting\n\n- Maintainer (PC): unlock.\n- Maintainer (home): log in.\n")).toEqual([
		{ line: 3, party: "Maintainer", kind: "action", pc: true, text: "unlock." },
		{ line: 4, party: "Maintainer", kind: "prose", text: "Maintainer (home): log in." },
	]);
});

test.each([
	"[ ] Maintainer",
	"[x] Maintainer",
	"[X] upstream",
	"Human",
	"USER",
	"owner",
	"Maintainers",
	"Maintainer approval",
])("rejects %s in a quest with just the specific diagnostic", (party) => {
	const docs = tree({ "a.md": `\n## Waiting\n\n- ${party}: confirm.\n` });
	const entry = docs.find((doc) => doc.path.endsWith("a.md"))!.entries[0]!;
	expect(readWait(entry).wait).toBeNull();
	expect(standingWaits(docs, docs.find((doc) => doc.path.endsWith("a.md"))!)).toMatchObject([
		{ party: "Maintainer", kind: "prose", text: `${party}: confirm.` },
	]);
	const message = party.startsWith("[") ? "checkboxes belong only in PR bodies" : "'Maintainer (PC):'";
	expect(check(docs, () => true)).toEqual([
		{ path: "quest/m0/a.md", line: 9, message: expect.stringContaining(message) },
	]);
});

test("parking reports a rejected party without inserting a second party", () => {
	expect(questItems("## Waiting\n\n- [ ] Human: choose.\n", "Waiting")).toEqual({
		items: ["- Human: choose."],
		problems: [expect.stringContaining("party 'Human'")],
	});
});

test("waiting drops PC steps on request, keeping other actions, and ranks by the items it keeps", () => {
	const docs = tree({
		"a.md": "\n## Waiting\n\n- Maintainer (PC): unlock the vault.\n- moq-dev/moq: a release.\n",
		"b.md": "\n## Waiting\n\n- Maintainer: pick a name.\n- Maintainer (PC): log in.\n- Maintainer (action): approve.\n",
		"c.md": "\n## Waiting\n\n- moq-dev/moq: another release.\n",
	});
	const shown = (options: Parameters<typeof waiting>[2]) =>
		waiting(docs, TODAY, options).map((quest) => [quest.path, quest.waits.map((wait) => wait.text)]);
	expect(shown({})).toEqual([
		["quest/m0/a.md", ["unlock the vault.", "a release."]],
		["quest/m0/b.md", ["pick a name.", "log in.", "approve."]],
		["quest/m0/c.md", ["another release."]],
	]);
	// Without its PC step, a.md waits only on an outside party, so it ranks after b.md.
	expect(shown({ pc: false })).toEqual([
		["quest/m0/b.md", ["pick a name.", "approve."]],
		["quest/m0/a.md", ["a release."]],
		["quest/m0/c.md", ["another release."]],
	]);
	expect(shown({ maintainer: true, pc: false })).toEqual([["quest/m0/b.md", ["pick a name.", "approve."]]]);
	expect(shown({ maintainer: true })).toEqual([
		["quest/m0/a.md", ["unlock the vault."]],
		["quest/m0/b.md", ["pick a name.", "log in.", "approve."]],
	]);
});

test("a decision is a Maintainer item with a marked choice list, from a quest and a draft alike", () => {
	const item =
		"- Maintainer: which runner builds the Windows suite?\n" +
		"  - GitHub-hosted (Recommended) - no machine to keep up\n" +
		"  - Self-hosted - free minutes, but a Windows host\n";
	const decision = {
		line: 5,
		party: "Maintainer",
		kind: "decision",
		text: "which runner builds the Windows suite?",
		choices: [
			{ label: "GitHub-hosted", description: "no machine to keep up", recommended: true },
			{ label: "Self-hosted", description: "free minutes, but a Windows host", recommended: false },
		],
	};
	expect(readWait(parse("quest/m0/a.md", `# [S] A\n\n## Waiting\n\n${item}`).entries[0])).toEqual({
		wait: decision,
		problems: [],
	});
	expect(handBackWaits(`Work.\n\n## Waiting\n\n${item}`)).toEqual([decision]);
	expect(handBackProblems(`Work.\n\n## Waiting\n\n${item}`)).toEqual([]);
});

test("a choice's label comes from its own paragraph, and nested detail joins its description", () => {
	const doc = parse(
		"quest/m0/a.md",
		"# [S] A\n\n## Waiting\n\n- Maintainer: which host?\n  - Hetzner (Recommended)\n    - cheap - but EU only\n" +
			"  - OVH - hourly\n    - more detail\n",
	);
	expect(readWait(doc.entries[0]).wait).toMatchObject({
		kind: "decision",
		choices: [
			{ label: "Hetzner", description: "cheap - but EU only", recommended: true },
			{ label: "OVH", description: "hourly more detail", recommended: false },
		],
	});
});

test("a decision keeps the detail lists beside its choice list in its text", () => {
	const doc = parse(
		"quest/m0/a.md",
		"# [S] A\n\n## Waiting\n\n- Maintainer: which provider?\n  - Hetzner bills monthly\n  - OVH bills hourly\n\n" +
			"  Pick one:\n\n  - Hetzner (recommended)\n  - OVH\n",
	);
	expect(readWait(doc.entries[0]).wait).toEqual({
		line: 5,
		party: "Maintainer",
		kind: "decision",
		text: "which provider? Hetzner bills monthly OVH bills hourly Pick one:",
		choices: [
			{ label: "Hetzner", description: null, recommended: true },
			{ label: "OVH", description: null, recommended: false },
		],
	});
});

test("an unmarked list, or a marker mid-sentence outside a decision, stays prose", () => {
	const doc = parse(
		"quest/m0/a.md",
		"# [S] A\n\n## Waiting\n\n- Maintainer: can you check these?\n  - the DNS record\n  - the certificate\n" +
			"- moq-dev/moq: a release ships.\n  - Review logs (recommended) before release\n  - Tag it\n" +
			"- Maintainer (action): deploy.\n  - Back up first (recommended) to be safe\n",
	);
	expect(doc.entries.map((entry) => readWait(entry))).toEqual([
		{
			wait: {
				line: 5,
				party: "Maintainer",
				kind: "prose",
				text: "can you check these? the DNS record the certificate",
			},
			problems: [],
		},
		{
			wait: {
				line: 8,
				party: "moq-dev/moq",
				kind: "prose",
				text: "a release ships. Review logs (recommended) before release Tag it",
			},
			problems: [],
		},
		{
			wait: {
				line: 11,
				party: "Maintainer",
				kind: "action",
				pc: false,
				text: "deploy. Back up first (recommended) to be safe",
			},
			problems: [],
		},
	]);
});

test("a draft's item that names no party stays prose, warning that a choice list needs 'Maintainer:'", () => {
	const body =
		"## Waiting\n\n- Verify the rollout.\n  - Review logs (Recommended)\n  - Confirm the release tag\n- Check these.\n  - DNS\n  - TLS\n";
	expect(handBackWaits(body)).toEqual([
		{
			line: 3,
			party: "Maintainer",
			kind: "prose",
			text: "Verify the rollout. Review logs (Recommended) Confirm the release tag",
		},
		{ line: 6, party: "Maintainer", kind: "prose", text: "Check these. DNS TLS" },
	]);
	expect(handBackProblems(body)).toEqual([
		{ line: 4, message: "a choice list needs 'Maintainer:' before its question to become a decision" },
	]);
});

test("only an item's opening names its party, never a nested choice", () => {
	const body = "## Waiting\n\n- Which API?\n  - v1: stable (Recommended)\n  - v2: faster\n";
	expect(handBackWaits(body)).toEqual([
		{ line: 3, party: "Maintainer", kind: "prose", text: "Which API? v1: stable (Recommended) v2: faster" },
	]);
	expect(handBackProblems(body)).toEqual([
		{ line: 4, message: "a choice list needs 'Maintainer:' before its question to become a decision" },
	]);
	expect(check(tree({ "a.md": `\n${body}` }), () => true).map((f) => f.line)).toEqual([9]);
});

test("check rejects a malformed choice list by line", () => {
	const docs = tree({
		"a.md":
			"\n## Waiting\n\n" +
			"- moq-dev/moq: which tag?\n  - v1 (Recommended)\n  - v2\n" +
			"- Maintainer (PC): which camera?\n  - Front (Recommended)\n  - Back\n" +
			"- Maintainer: only one?\n  - Yes (Recommended)\n" +
			"- Maintainer: two picks?\n  - Yes (Recommended)\n  - No (Recommended)\n" +
			"- Maintainer: misplaced?\n  - Yes - the (Recommended) one\n  - No (recommended)\n" +
			"- Maintainer: labels?\n  - (Recommended) - empty\n  - Same\n  - same\n" +
			"- Maintainer: two lists?\n  - A (Recommended)\n  - B\n\n  Or:\n\n  - C (Recommended)\n  - D\n" +
			"- Maintainer:\n  - E (Recommended)\n  - F\n",
	});
	expect(check(docs, () => true).map((f) => `${f.line}: ${f.message}`)).toEqual([
		"10: '## Waiting' a choice list belongs only under a plain 'Maintainer:' decision",
		"13: '## Waiting' a choice list belongs only under a plain 'Maintainer:' decision",
		"16: '## Waiting' a choice list needs at least two choices",
		"18: '## Waiting' a choice list marks exactly one choice '(Recommended)'",
		"21: '## Waiting' '(Recommended)' must end its choice's label, as 'label (Recommended) - description'",
		"24: '## Waiting' a choice needs a label",
		"26: '## Waiting' choice 'same' is listed twice",
		"33: '## Waiting' a decision holds one choice list; split the others into items of their own",
		"35: '## Waiting' a decision needs its question before its choices",
	]);
});

test("a draft's malformed choice list reads as prose, keeping a (PC) qualifier, with its problem by line", () => {
	const action = "## Waiting\n\n- Maintainer (PC): which camera?\n  - Front (Recommended)\n  - Back\n";
	expect(handBackWaits(action)).toEqual([
		{ line: 3, party: "Maintainer", kind: "prose", pc: true, text: "which camera? Front (Recommended) Back" },
	]);
	expect(waitLine(handBackWaits(action)[0])).toBe("Maintainer (PC): which camera? Front (Recommended) Back");
	// So a session away from the maintainer's computers still skips it.
	const draft = { url: "https://github.com/o/r/pull/1", branch: "fix", body: action };
	expect(waiting([], TODAY, { drafts: [draft], pc: false })).toEqual([]);
	expect(handBackProblems(action)).toEqual([
		{ line: 4, message: "a choice list belongs only under a plain 'Maintainer:' decision" },
	]);
	const unknown = "## Waiting\n\n- Maintainer (local): which runner?\n  - A (Recommended)\n  - B\n";
	expect(handBackWaits(unknown)).toEqual([
		{ line: 3, party: "Maintainer", kind: "prose", text: "Maintainer (local): which runner? A (Recommended) B" },
	]);
	// An unknown qualifier warns once, as quest check fails it once, with or without a choice list.
	const message = "'Maintainer (local)' qualifies the maintainer with neither '(action)' nor '(PC)'";
	expect(handBackProblems(unknown)).toEqual([{ line: 3, message }]);
	const login = "## Waiting\n\n- Maintainer (local): log in to codex.\n";
	expect(handBackWaits(login)).toEqual([
		{ line: 3, party: "Maintainer", kind: "prose", text: "Maintainer (local): log in to codex." },
	]);
	expect(handBackProblems(login)).toEqual([{ line: 3, message }]);
	const body = "Work.\n\n## Waiting\n\n- Maintainer: pick one.\n  - Foo (Recommended)\n  - Bar (Recommended)\n";
	expect(handBackWaits(body)).toEqual([
		{ line: 5, party: "Maintainer", kind: "prose", text: "pick one. Foo (Recommended) Bar (Recommended)" },
	]);
	expect(handBackProblems(body)).toEqual([
		{ line: 6, message: "a choice list marks exactly one choice '(Recommended)'" },
	]);
});

test("check rejects an unknown host and an empty hosts section", () => {
	const docs = tree({ "a.md": "\n## Hosts\n\n- linux\n- macos - the camera.\n- freebsd\n", "b.md": "\n## Hosts\n" });
	expect(check(docs, () => true).map((f) => `${f.path}:${f.line}: ${f.message}`)).toEqual([
		"quest/m0/a.md:11: '## Hosts' item must open with one of linux, macos, windows, x86_64, aarch64, nix, optionally followed by ' - why'",
		"quest/m0/b.md:7: '## Hosts' is empty; remove the heading with its last entry",
	]);
});

test("check rejects a quest no host can take under the epics above it", () => {
	const quest = (hosts: string) => `# [S] X\n\n## Goal\n\nX.\n\n## Hosts\n\n${hosts}`;
	const docs = [
		parse("quest/README.md", "# Q\n\n## Goal\n\nX.\n"),
		parse("quest/m0/README.md", "# M\n\n## Goal\n\nX.\n"),
		parse("quest/m0/epic/README.md", quest("- linux\n- windows\n").replace("[S] ", "")),
		parse("quest/m0/epic/disjoint.md", quest("- macos\n")),
		parse("quest/m0/epic/fits.md", quest("- windows\n- macos\n")),
	];
	expect(check(docs, () => true).map((f) => `${f.path}:${f.line}: ${f.message}`)).toEqual([
		"quest/m0/epic/disjoint.md:9: '## Hosts' and those of the epics above allow no host",
	]);
});

test("check rejects a wait without a party and an empty section", () => {
	const docs = tree({
		"a.md": "\n## Waiting\n\n- pick a name\n- Maintainer (local): log in.\n  - A (Recommended)\n  - B\n",
		"b.md": "\n## Waiting\n",
	});
	expect(check(docs, () => true).map((f) => `${f.path}:${f.line}: ${f.message}`)).toEqual([
		"quest/m0/a.md:9: '## Waiting' item must open with who acts, as 'Maintainer: ...', 'Maintainer (action): ...' for a step only they can take, 'Maintainer (PC): ...' for one only at their computer, or '<party>: ...'",
		"quest/m0/a.md:10: '## Waiting' party 'Maintainer (local)' must be 'Maintainer:', 'Maintainer (action):', or 'Maintainer (PC):'",
		"quest/m0/b.md:7: '## Waiting' is empty; remove the heading with its last entry",
	]);
});

test("lists the maintainer's waits first, then by milestone and impact", () => {
	const docs = tree(
		{
			"upstream.md": "\n## Waiting\n\n- moq-dev/moq: a release.\n",
			"plain.md": "",
			"later.md": "\n## Required\n\n- [Upstream](/quest/m0/upstream.md)\n",
		},
		{ "decide.md": "\n## Waiting\n\n- Maintainer: pick a provider.\n- Hetzner: verify the account.\n" },
	);
	expect(waiting(docs, TODAY)).toEqual([
		{
			path: "quest/m1/decide.md",
			pr: null,
			dependents: 0,
			ready: true,
			gates: { alone: 0, jointly: 0 },
			waits: [
				{ line: 9, party: "Maintainer", kind: "prose", text: "pick a provider." },
				{ line: 10, party: "Hetzner", kind: "prose", text: "verify the account." },
			],
			problems: [],
		},
		{
			path: "quest/m0/upstream.md",
			pr: null,
			dependents: 1,
			ready: true,
			gates: { alone: 1, jointly: 0 },
			waits: [{ line: 9, party: "moq-dev/moq", kind: "prose", text: "a release." }],
			problems: [],
		},
	]);
});

test("ties keep path order, as unblocked does", () => {
	const docs = tree({
		"z.md": "\n## Waiting\n\n- Maintainer: pick one.\n",
		"a.md": "\n## Waiting\n\n- Maintainer: pick another.\n",
	});
	expect(waiting(docs, TODAY).map((quest) => quest.path)).toEqual(["quest/m0/a.md", "quest/m0/z.md"]);
});

test("unblocked leaves out a quest whose own or an epic's ## Waiting holds an item, which waiting lists as ready", () => {
	const docs = tree({ "a.md": "\n## Waiting\n\n- moq-dev/moq: a release.\n", "b.md": "", "c.md": "" });
	expect(unblocked(docs, TODAY).map((quest) => quest.path)).toEqual(["quest/m0/b.md", "quest/m0/c.md"]);
	expect(waiting(docs, TODAY)).toMatchObject([{ path: "quest/m0/a.md", ready: true }]);

	const epic = parse("quest/m0/epic/README.md", "# Epic\n\n## Goal\n\nWork.\n\n## Waiting\n\n- Maintainer: pick.\n");
	const child = parse("quest/m0/epic/d.md", "# [S] D\n\n## Goal\n\nWork.\n");
	const nested = [...docs, epic, child];
	expect(standingWaits(nested, child)).toMatchObject([{ party: "Maintainer", text: "pick." }]);
	expect(unblocked(nested, TODAY).map((quest) => quest.path)).toEqual(["quest/m0/b.md", "quest/m0/c.md"]);
});

test("a hand-back heading inside a fence, list, or quote is an example, not a hand-back", () => {
	expect(handedBack("Work.\n\n## Waiting\n\n- Maintainer: pick one.\n")).toBe(true);
	expect(handedBack("Work.\n\n### Waiting\n\nNot a hand-back.\n")).toBe(false);
	expect(handedBack("Docs.\n\n````markdown\n## Waiting\n\n- Maintainer: pick.\n````\n")).toBe(false);
	expect(handedBack("Docs.\n\n~~~\n## Waiting\n~~~\n")).toBe(false);
	expect(handedBack("- ## Waiting\n\n> ## Waiting\n")).toBe(false);
});

test("withoutHandBack keeps fenced examples and drops fenced text inside a hand-back", () => {
	const example = "Docs.\n\n```markdown\n## Waiting\n\n- Maintainer: pick.\n```\n\n## Validation\n\nPasses.";
	expect(withoutHandBack(example)).toBe(example);
	expect(withoutHandBack("Work.\n\n## Waiting\n\n```\n## Not a heading\n```\n\n## Validation\n\nPasses.")).toBe(
		"Work.\n\n## Validation\n\nPasses.",
	);
});

test("a draft's hand-back items are the maintainer's unless a Waiting item names its party, and one checked off is settled", () => {
	expect(
		handBackWaits(
			"Work.\n\n## Waiting\n\n- Codex: out of quota until 15:00 UTC.\n- pick a name,\n  either one.\n" +
				"- [ ] Maintainer: approve the account.\n* [x] moq-dev/moq: a release.\n\n" +
				"## Validation\n\n- Passes.\n\n## Waiting\n\n1. Pick foo or bar.\n",
		),
	).toEqual([
		{ line: 5, party: "Codex", kind: "prose", text: "out of quota until 15:00 UTC." },
		{ line: 6, party: "Maintainer", kind: "prose", text: "pick a name, either one." },
		{ line: 8, party: "Maintainer", kind: "prose", text: "approve the account." },
		{ line: 17, party: "Maintainer", kind: "prose", text: "Pick foo or bar." },
	]);
	const settled = "## Waiting\n\n- [x] Maintainer: keep x?\n- [ ] acme/vendor: releases 2.0.\n";
	expect(openMaintainerWaits(settled)).toEqual([]);
	expect(questItems(settled, "Waiting")).toEqual({ items: ["- acme/vendor: releases 2.0."], problems: [] });
	expect(handBackWaits("## Waiting\n\n- [x] Maintainer: keep x?\n")).toEqual([]);
});

test("a draft's hand-back item keeps nested headings and the body's reference definitions, and drops raw HTML", () => {
	expect(
		handBackWaits(
			"[m]: https://example.com\n\n## Waiting\n\n- Maintainer: choose a provider.\n\n  ## Options\n\n  Hetzner or OVH.\n" +
				"- [Maintainer][m]: approve the **account**.\n- <strong>Codex</strong>: out of <!-- c -->quota.\n" +
				'- <span title="a > b">Maintainer</span>: approve.\n',
		),
	).toEqual([
		{ line: 5, party: "Maintainer", kind: "prose", text: "choose a provider. Options Hetzner or OVH." },
		{ line: 10, party: "Maintainer", kind: "prose", text: "approve the account." },
		{ line: 11, party: "Codex", kind: "prose", text: "out of quota." },
		{ line: 12, party: "Maintainer", kind: "prose", text: "approve." },
	]);
});

test("a draft's hand-back renders strikethrough and tables as GitHub does", () => {
	expect(handBackWaits("## Waiting\n\n- ~~Maintainer~~: pick.\n- Codex: ~~soon~~ later.\n")).toEqual([
		{ line: 3, party: "Maintainer", kind: "prose", text: "pick." },
		{ line: 4, party: "Codex", kind: "prose", text: "soon later." },
	]);
	expect(handBackWaits("## Waiting\n\n| when | check |\n| --- | --- |\n| 15:00 | quota |\n")).toEqual([
		{ line: 1, party: "Maintainer", kind: "prose", text: "when check 15:00 quota" },
	]);
});

test("a draft's hand-back without items is one maintainer item holding its prose", () => {
	expect(handBackWaits("Work.\r\n\r\nWaiting\r\n-------\r\n\r\nPick a name\r\nfor it.\r\n")).toEqual([
		{ line: 3, party: "Maintainer", kind: "prose", text: "Pick a name for it." },
	]);
	expect(handBackWaits("## Waiting\n\n<details>\n<summary>Why</summary>\nPick one.\n</details>\n")).toEqual([
		{ line: 1, party: "Maintainer", kind: "prose", text: "the draft hands back without saying what it waits on" },
	]);
	expect(handBackWaits("## Waiting\n\n<details>\n<summary>Why</summary>\n</details>\n\nThen merge.\n")).toEqual([
		{ line: 1, party: "Maintainer", kind: "prose", text: "Then merge." },
	]);
	expect(handBackWaits("## Waiting\n")).toEqual([
		{ line: 1, party: "Maintainer", kind: "prose", text: "the draft hands back without saying what it waits on" },
	]);
	expect(handBackWaits("Work.\n\n```\n## Waiting\n\n- Maintainer: pick.\n```\n")).toEqual([]);
});

test("drafts rank as the quest they carry, after quests on a tie, and last when they carry none", () => {
	const docs = tree(
		{ "a.md": "\n## Waiting\n\n- Maintainer: pick one.\n", "b.md": "" },
		{ "c.md": "\n## Required\n\n- [B](/quest/m0/b.md)\n" },
	);
	const draft = (url: string, branch: string, body: string) => ({ url, branch, body });
	const found = waiting(docs, TODAY, {
		drafts: [
			draft("https://example.com/pull/1", "quest-plan/x", "## Waiting\n\n- Maintainer: plan it.\n"),
			draft("https://example.com/pull/2", "quest/m0/b", "## Waiting\n\n- Maintainer: pick b.\n"),
			draft("https://example.com/pull/3", "quest/m0/a", "## Waiting\n\n- moq-dev/moq: a release.\n"),
			draft("https://example.com/pull/4", "quest/m0/a", "Ready soon.\n"),
			draft("https://example.com/pull/5", "quest/m9/gone", "## Waiting\n\n- Keep it?\n"),
		],
	});
	expect(found.map((quest) => [quest.pr ?? quest.path, quest.path, quest.dependents, quest.ready])).toEqual([
		["https://example.com/pull/2", "quest/m0/b.md", 1, true],
		["quest/m0/a.md", "quest/m0/a.md", 0, true],
		["https://example.com/pull/1", null, 0, true],
		["https://example.com/pull/5", null, 0, true],
		["https://example.com/pull/3", "quest/m0/a.md", 0, true],
	]);
});

const req = (...paths: string[]) => `\n## Required\n\n${paths.map((p) => `- [${p}](/quest/${p})`).join("\n")}\n`;
const wait = "\n## Waiting\n\n- moq-dev/moq: a release ships.\n";

test("a wait-only quest alone gates each dependent nothing else blocks", () => {
	const docs = tree({
		"release.md": wait,
		"a.md": req("m0/release.md"),
		"b.md": req("m0/release.md"),
		"c.md": req("m0/a.md"),
	});
	// c.md waits on a.md, unfinished code work, so the release does not gate it.
	expect(gating(docs, TODAY)).toEqual([{ path: "quest/m0/release.md", alone: 2, jointly: 0 }]);
	const listed = waiting(docs, TODAY);
	expect(listed.map((quest) => [quest.path, quest.gates])).toEqual([["quest/m0/release.md", { alone: 2, jointly: 0 }]]);
});

test("an epic shrunk to wait-only children gates its dependents jointly", () => {
	const docs = [
		...tree({ "d.md": req("m0/epic/README.md") }),
		parse("quest/m0/epic/README.md", "# Epic\n\n## Goal\n\nBoth.\n"),
		parse("quest/m0/epic/one.md", `# [S] One\n\n## Goal\n\nOne.\n${wait}`),
		parse("quest/m0/epic/two.md", `# [S] Two\n\n## Goal\n\nTwo.\n${wait}`),
	];
	expect(gating(docs, TODAY)).toEqual([
		{ path: "quest/m0/epic/one.md", alone: 0, jointly: 1 },
		{ path: "quest/m0/epic/two.md", alone: 0, jointly: 1 },
	]);
	// A wait on the epic itself holds both children, so it gates alone.
	const held = docs.map((doc) =>
		doc.path === "quest/m0/epic/README.md"
			? parse(doc.path, `# Epic\n\n## Goal\n\nBoth.\n${wait}`)
			: doc.path.startsWith("quest/m0/epic/")
				? parse(doc.path, `# [S] X\n\n## Goal\n\nX.\n`)
				: doc,
	);
	expect(gating(held, TODAY)).toEqual([{ path: "quest/m0/epic/README.md", alone: 1, jointly: 0 }]);
});

test("a dependent other work, its own wait, or a schedule holds back is not gated", () => {
	const docs = tree({
		"release.md": wait,
		"code.md": "",
		"both.md": req("m0/release.md", "m0/code.md"),
		"own.md": req("m0/release.md") + wait,
		"later.md": `${req("m0/release.md")}\n## Scheduled\n\n- 2999-01-01 - not yet\n`,
		"blocked.md": req("m0/code.md") + wait,
	});
	expect(gating(docs, TODAY)).toEqual([]);
	expect(waiting(docs, TODAY).every((quest) => quest.gates.alone + quest.gates.jointly === 0)).toBe(true);
});

test("two separate waits jointly gate a dependent requiring both", () => {
	const docs = tree({ "x.md": wait, "y.md": wait, "d.md": req("m0/x.md", "m0/y.md") });
	expect(gating(docs, TODAY)).toEqual([
		{ path: "quest/m0/x.md", alone: 0, jointly: 1 },
		{ path: "quest/m0/y.md", alone: 0, jointly: 1 },
	]);
});

test("a draft's hand-back stalls nothing, though its quest's waits do", () => {
	const docs = tree({ "release.md": wait, "a.md": req("m0/release.md") });
	const drafts = [
		{ url: "https://example.com/pull/1", branch: "quest/m0/release", body: "## Waiting\n\n- Maintainer: pick.\n" },
	];
	expect(waiting(docs, TODAY, { drafts }).map((quest) => [quest.pr, quest.gates])).toEqual([
		["https://example.com/pull/1", { alone: 0, jointly: 0 }],
		[null, { alone: 1, jointly: 0 }],
	]);
});

test("check rejects repeated host constraints and Windows-only Nix", () => {
	const docs = tree({
		"a.md": "\n## Hosts\n\n- nix\n- windows\n- aarch64\n- aarch64 - again\n",
		"b.md": "\n## Hosts\n\n- nix\n",
	});
	expect(
		check(docs, () => true)
			.map((f) => f.message)
			.sort(),
	).toEqual(["'## Hosts' cannot require nix on windows alone", "'## Hosts' repeats aarch64"]);
});

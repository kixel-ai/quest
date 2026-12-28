// `quest unblocked` and `quest waiting`: what each lists, explains, and refuses.

import { expect, setSystemTime, test } from "bun:test";
import { ADVICE, armEntry, WRITERS } from "../src/review/models";
import { ONE, Tree } from "./fixture";

// Blocked or not, unblocked <path> exits 0: the blocker list on stdout is the result.
test("unblocked with a path prints blockers on stdout and explains on stderr", async () => {
	const out = await Tree.baseline().run("unblocked", "/quest/m0/epic/two.md");
	expect(out.code).toBe(0);
	expect(out.stdout).toBe("quest/m0/epic/one.md\n");
	expect(out.stderr).toContain("quest: blocked by quest/m0/epic/one.md\n");
	expect(out.stderr).toContain("quest: /quest/m0/epic/two.md is blocked;");
});

test("unblocked with a ready quest prints nothing", async () => {
	expect(await Tree.baseline().run("unblocked", "quest/m0/epic/one.md")).toEqual({ code: 0, stdout: "", stderr: "" });
});

test("unblocked accepts a filesystem path", async () => {
	const tree = Tree.baseline();
	expect((await tree.run("unblocked", `${tree.path}/quest/m0/epic/two.md`)).stdout).toBe("quest/m0/epic/one.md\n");
});

test("waiting lists the maintainer's items first, one per line, and says drafts were skipped offline", async () => {
	const tree = Tree.baseline()
		.append("quest/m0/epic/one.md", "\n## Waiting\n\n- moq-dev/moq: a release carries the fix.\n")
		.append(
			"quest/m0/epic/two.md",
			"\n## Waiting\n\n- Maintainer: pick a name.\n  - Foo (Recommended) - short\n  - Bar\n" +
				"- Maintainer (PC): log in.\n- Maintainer (action): approve the install.\n",
		);
	expect(await tree.run("waiting")).toEqual({
		code: 0,
		stdout:
			"0\t0\t0\tblocked\tquest/m0/epic/two.md\tMaintainer: pick a name. Choices: Foo (Recommended) - short; Bar\n" +
			"0\t0\t0\tblocked\tquest/m0/epic/two.md\tMaintainer (PC): log in.\n" +
			"0\t0\t0\tblocked\tquest/m0/epic/two.md\tMaintainer (action): approve the install.\n" +
			"1\t0\t0\tready\tquest/m0/epic/one.md\tmoq-dev/moq: a release carries the fix.\n",
		stderr: "quest: no origin remote, so draft PRs were skipped\n",
	});
	expect((await tree.run("waiting", "--maintainer", "--no-pc")).stdout).toBe(
		"0\t0\t0\tblocked\tquest/m0/epic/two.md\tMaintainer: pick a name. Choices: Foo (Recommended) - short; Bar\n" +
			"0\t0\t0\tblocked\tquest/m0/epic/two.md\tMaintainer (action): approve the install.\n",
	);
	expect(JSON.parse((await tree.run("waiting", "--json", "--limit", "1")).stdout)).toEqual([
		{
			path: "quest/m0/epic/two.md",
			hosts: { os: [], arch: [], nix: false },
			pr: null,
			dependents: 0,
			ready: false,
			gates: { alone: 0, jointly: 0 },
			problems: [],
			waits: [
				{
					line: expect.any(Number),
					party: "Maintainer",
					kind: "decision",
					text: "pick a name.",
					choices: [
						{ label: "Foo", description: "short", recommended: true },
						{ label: "Bar", description: null, recommended: false },
					],
				},
				{ line: expect.any(Number), party: "Maintainer", kind: "action", pc: true, text: "log in." },
				{
					line: expect.any(Number),
					party: "Maintainer",
					kind: "action",
					pc: false,
					text: "approve the install.",
				},
			],
		},
	]);
});

test("unblocked rejects a path that is not a quest", async () => {
	const out = await Tree.baseline().run("unblocked", "nope.md");
	expect(out.code).toBe(2);
	expect(out.stderr).toMatch(/^quest: nope.md is not a quest document under .*\/quest\n$/);
});

test("unblocked rejects ranking options with a path", async () => {
	for (const option of ["--json", "--unclaimed", "--limit=1"]) {
		expect((await Tree.baseline().run("unblocked", "quest/m0/epic/one.md", option)).code).toBe(2);
	}
});

test("a wait that alone stalls a quest is named on unblocked's stderr and counted by waiting", async () => {
	const tree = Tree.baseline().append("quest/m0/epic/one.md", "\n## Waiting\n\n- moq-dev/moq: a release ships.\n");
	expect(await tree.run("unblocked")).toEqual({
		code: 0,
		stdout: "",
		stderr:
			"quest: quest/m0/epic/one.md: its waits stall 1 blocked quest(s) alone and 0 jointly with other waits; " +
			"settle them, or ask whether those quests' ## Required links should become ## Related\n",
	});
	expect((await tree.run("unblocked", "--json")).stderr).toBe((await tree.run("unblocked")).stderr);
	expect((await tree.run("waiting")).stdout).toBe(
		"1\t1\t0\tready\tquest/m0/epic/one.md\tmoq-dev/moq: a release ships.\n",
	);
	expect(JSON.parse((await tree.run("waiting", "--json")).stdout)).toMatchObject([
		{ path: "quest/m0/epic/one.md", dependents: 1, ready: true, gates: { alone: 1, jointly: 0 } },
	]);
});

test("unblocked prints ranked counts and paths, with deterministic JSON and a limit", async () => {
	const tree = Tree.baseline();
	expect(await tree.run("unblocked")).toEqual({ code: 0, stdout: "1\tquest/m0/epic/one.md\n", stderr: "" });
	const astraHigh = '{"harness":"codex","model":"gpt-6.3-astra","effort":"high"}';
	const opusMedium = '{"harness":"claude","model":"claude-opus-5-6","effort":"medium"}';
	const astraMedium = '{"harness":"codex","model":"gpt-6.3-astra","effort":"medium"}';
	const neonMedium = '{"harness":"agy","model":"gemini-4-neon","effort":"medium"}';
	expect(await tree.run("unblocked", "--json", "--limit", "1")).toEqual({
		code: 0,
		stdout: `[{"path":"quest/m0/epic/one.md","dependents":1,"hosts":{"os":[],"arch":[],"nix":false},"size":"S","role":"code","arm":"A","cohort":"s-astra-high-opus-base","models":[${astraHigh},${opusMedium},${astraMedium},${neonMedium}]}]\n`,
		stderr: "",
	});
	tree.write("quest/m0/epic/two.md", "# [S] Two\n\n## Goal\n\nWork.\n");
	expect(JSON.parse((await tree.run("unblocked", "--json", "--limit", "1")).stdout)).toHaveLength(1);
	expect(JSON.parse((await tree.run("unblocked", "--json")).stdout)).toHaveLength(2);
});

test("unblocked and waiting report independent host constraints", async () => {
	const tree = Tree.baseline().append("quest/m0/epic/one.md", "\n## Hosts\n\n- windows\n- macos - the camera.\n");
	const os = ["macos", "windows"];
	expect(JSON.parse((await tree.run("unblocked", "--json")).stdout)[0].hosts).toEqual({ os, arch: [], nix: false });
	tree.append("quest/m0/epic/one.md", "- aarch64 - hardware\n- nix\n- x86_64\n");
	const hosts = { os, arch: ["x86_64", "aarch64"], nix: true };
	expect(JSON.parse((await tree.run("unblocked", "--json")).stdout)[0].hosts).toEqual(hosts);
	tree.append("quest/m0/epic/one.md", "\n## Waiting\n\n- outside: pending\n");
	expect(JSON.parse((await tree.run("waiting", "--json")).stdout)[0].hosts).toEqual(hosts);
});

test("unblocked leaves out a quest waiting on its own or an epic's ## Waiting, and its path names each item", async () => {
	const paths = async (tree: Tree) =>
		JSON.parse((await tree.run("unblocked", "--json")).stdout).map((quest: { path: string }) => quest.path);
	const tree = Tree.baseline();
	expect(JSON.parse((await tree.run("unblocked", "--json")).stdout)[0]).toMatchObject({
		path: "quest/m0/epic/one.md",
		size: "S",
		arm: "A",
		cohort: "s-astra-high-opus-base",
		models: [armEntry("A", "s-astra-high-opus-base"), ...WRITERS.S],
	});
	tree.append("quest/m0/epic/one.md", "\n## Waiting\n\n- moq-dev/moq: a release.\n");
	expect(await paths(tree)).toEqual([]);
	expect(await tree.run("unblocked", "quest/m0/epic/one.md")).toEqual({
		code: 0,
		stdout: "Waiting: moq-dev/moq: a release.\n",
		stderr: expect.stringContaining("quest start --cleared"),
	});

	tree
		.write("quest/m0/epic/one.md", ONE)
		.append("quest/m0/epic/README.md", "\n## Waiting\n\n- Maintainer: pick a name.\n");
	expect(await paths(tree)).toEqual([]);
	const explained = await tree.run("unblocked", "quest/m0/epic/one.md");
	expect(explained.stdout).toBe("quest/m0/epic/README.md\n  Waiting: Maintainer: pick a name.\n");
	expect(explained.stderr).toContain("waiting on the maintainer");
	expect(explained.stderr).not.toContain("--cleared");
});

test("unblocked starts advice quests on the advice ladder and code quests on writers", async () => {
	const tree = Tree.baseline()
		.write("quest/m0/epic/think.md", "# [S] Think\n\n## Goal\n\nWork.\n\n## Role\n\n- advice - planning\n")
		.write("quest/m0/epic/pilot.md", "# [S] Pilot\n\n## Goal\n\nWork.\n");
	const byPath = new Map(
		(
			JSON.parse((await tree.run("unblocked", "--json")).stdout) as {
				path: string;
				role: string;
				arm: string | null;
				cohort: string | null;
				models: { harness: string; model: string }[];
			}[]
		).map((each) => [each.path, each]),
	);
	expect(byPath.get("quest/m0/epic/think.md")).toMatchObject({
		role: "advice",
		arm: null,
		cohort: null,
		models: ADVICE.S,
	});
	expect(
		byPath.get("quest/m0/epic/think.md")!.models.some((each) => each.harness === "codex" || /astra/i.test(each.model)),
	).toBe(false);
	expect(byPath.get("quest/m0/epic/pilot.md")).toMatchObject({
		role: "code",
		arm: "A",
		cohort: "s-astra-high-opus-base",
		models: [armEntry("A", "s-astra-high-opus-base"), ...WRITERS.S],
	});
});

test("unblocked returns an empty JSON array for an empty milestone", async () => {
	const tree = Tree.baseline().remove("quest/m0/epic").write("quest/m0/README.md", "# M0\n\n## Goal\n\nWork.\n");
	expect(await tree.run("unblocked", "--json")).toEqual({ code: 0, stdout: "[]\n", stderr: "" });
});

test("unblocked fails without output for invalid trees and unresolved links", async () => {
	const tree = Tree.baseline().append("quest/m0/epic/one.md", "\n## Required\n\n- [Two](/quest/m0/epic/two.md)\n");
	const cycle = await tree.run("unblocked", "--json");
	expect(cycle.code).toBe(1);
	expect(cycle.stdout).toBe("");
	expect(cycle.stderr).toContain("Required cycle");
	const missing = await Tree.baseline().append("quest/m0/epic/one.md", "\n[Missing](/missing.txt)\n").run("unblocked");
	expect(missing.code).toBe(1);
	expect(missing.stdout).toBe("");
	expect(missing.stderr).toContain("link does not resolve");
});

test.each(["0", "-1", "1.5", "NaN", "Infinity", "9007199254740992"])(
	"unblocked rejects invalid limit %s",
	async (limit) => {
		const result = await Tree.baseline().run("unblocked", "--limit", limit);
		expect(result.code).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("limit must be a positive safe integer");
	},
);

test("unblocked reads Scheduled dates on the local calendar day", async () => {
	const tree = Tree.baseline().append("quest/m0/epic/one.md", "\n## Scheduled\n\n- 2026-11-11 - the window opens\n");
	try {
		setSystemTime(new Date(2026, 10, 10, 23, 59));
		expect((await tree.run("unblocked")).stdout).toBe("");
		const out = await tree.run("unblocked", "quest/m0/epic/one.md");
		expect(out.stdout).toBe("Scheduled: 2026-11-11 - the window opens\n");
		expect(out.stderr).toContain("quest: blocked by Scheduled: 2026-11-11 - the window opens\n");
		setSystemTime(new Date(2026, 10, 11, 0, 0));
		expect((await tree.run("unblocked")).stdout).toBe("1\tquest/m0/epic/one.md\n");
		expect((await tree.run("unblocked", "quest/m0/epic/one.md")).stdout).toBe("");
	} finally {
		setSystemTime();
	}
});

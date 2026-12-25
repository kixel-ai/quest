// The command line's own contract: output streams, exit codes, and arguments.

import { expect, setSystemTime, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { REVIEWS, WRITERS } from "../src/review/models";
import { ONE, run, Tree, tempDir } from "./fixture";

test("check reports the document count", async () => {
	expect(await Tree.baseline().run("check")).toEqual({ code: 0, stdout: "quest: 5 documents ok\n", stderr: "" });
});

test("check prints findings on stderr and fails", async () => {
	const out = await Tree.baseline().append("quest/m0/epic/one.md", "\n## Requires\n").run("check");
	expect(out.code).toBe(1);
	expect(out.stdout).toBe("");
	expect(out.stderr).toContain("quest: quest/m0/epic/one.md:7: unknown '## Requires'");
});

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
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: nope.md is not a quest document under .*\/quest\n$/);
});

test("unblocked rejects ranking options with a path", async () => {
	for (const option of ["--json", "--unclaimed", "--limit=1"]) {
		expect((await Tree.baseline().run("unblocked", "quest/m0/epic/one.md", option)).code).toBe(2);
	}
});

test("the root option is accepted after the command", async () => {
	const tree = Tree.baseline();
	expect((await run("unblocked", "--root", tree.path)).stdout).toBe("1\tquest/m0/epic/one.md\n");
});

test("init and uninstall print each changed path and nothing else", async () => {
	const root = tempDir();
	const init = await run("--root", root, "init");
	expect(init.code).toBe(0);
	expect(init.stdout).toMatch(/^(\S+\n)+$/);
	expect(init.stdout).toContain("quest/README.md\nAGENTS.md\n.gitattributes\n");
	expect((await run("--root", root, "init")).stdout).toBe("");
	expect((await run("--root", root, "uninstall")).stdout).toMatch(/^(\S+\n)+$/);
	expect((await run("--root", root, "uninstall")).stdout).toBe("");
});

test("version", async () => {
	expect(await run("--version")).toEqual({ code: 0, stdout: "quest dev\n", stderr: "" });
});

test("skill lists every skill", async () => {
	const out = await run("skill");
	expect(out.code).toBe(0);
	expect(out.stdout).toMatch(/^afk - /m);
	expect(out.stdout).toMatch(/^start - /m);
});

test("skill prints what the skill builds on", async () => {
	const out = await run("skill", "plan");
	expect(out.code).toBe(0);
	expect(out.stdout).toContain("\n# The grill skill\n");
	expect(out.stdout).toContain("\n# Quest guide\n\n## Model\n");
});

test("guide prints the named sections in the guide's order", async () => {
	const out = await run("guide", "prompting", "FORMAT");
	expect(out.code).toBe(0);
	expect(out.stdout).toMatch(/^## Format\n[\s\S]*\n## Prompting\n/);
	expect(out.stdout).not.toContain("## Model");
});

test("skill rejects an unknown name", async () => {
	const out = await run("skill", "nope");
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: no skill named nope \(have: afk, back, brainstorm, finish, import, /);
});

test("usage errors exit 2", async () => {
	expect((await run("bogus")).code).toBe(2);
	expect((await run("guide", "nope")).code).toBe(2);
	expect((await run("unblocked", "a", "b")).code).toBe(2);
	expect((await run()).code).toBe(2);
});

test("an empty root is a usage error", async () => {
	expect((await run("--root", "", "check")).code).toBe(2);
});

test("a missing tree names the directory as given", async () => {
	const out = await run("--root", "./nonexistent", "check");
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: scanning \.\/nonexistent\/quest: ENOENT/);
});

test("a document that is not UTF-8 is an error", async () => {
	const tree = Tree.baseline();
	writeFileSync(join(tree.path, "quest/m0/epic/one.md"), Buffer.from([0x23, 0x20, 0xff, 0x0a]));
	const out = await tree.run("check");
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: reading quest\/m0\/epic\/one\.md: /);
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
	const opusMedium = '{"harness":"claude","model":"claude-opus-5-6","effort":"medium"}';
	const astraMedium = '{"harness":"codex","model":"gpt-6.3-astra","effort":"medium"}';
	const neonMedium = '{"harness":"agy","model":"gemini-4-neon","effort":"medium"}';
	expect(await tree.run("unblocked", "--json", "--limit", "1")).toEqual({
		code: 0,
		stdout: `[{"path":"quest/m0/epic/one.md","dependents":1,"hosts":{"os":[],"arch":[],"nix":false},"size":"S","role":"code","arm":null,"cohort":null,"models":[${opusMedium},${astraMedium},${neonMedium}]}]\n`,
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
		arm: null,
		cohort: null,
		models: WRITERS.S,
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

test("unblocked starts every role on its size's writers", async () => {
	const tree = Tree.baseline()
		.write("quest/m0/epic/think.md", "# [S] Think\n\n## Goal\n\nWork.\n\n## Role\n\n- advice - planning\n")
		.write("quest/m0/epic/plain.md", "# [S] Plain\n\n## Goal\n\nWork.\n");
	const byPath = new Map(
		(
			JSON.parse((await tree.run("unblocked", "--json")).stdout) as {
				path: string;
				role: string;
				arm: string | null;
				cohort: string | null;
				models: unknown[];
			}[]
		).map((each) => [each.path, each]),
	);
	expect(byPath.get("quest/m0/epic/think.md")).toMatchObject({
		role: "advice",
		arm: null,
		cohort: null,
		models: WRITERS.S,
	});
	expect(byPath.get("quest/m0/epic/plain.md")).toMatchObject({
		role: "code",
		arm: null,
		cohort: null,
		models: WRITERS.S,
	});
});

test("models --route prints each entry's routing command, dropping and naming those passed", async () => {
	const tree = Tree.baseline();
	const [first, second, third] = WRITERS.M.map(
		({ harness, model, effort }) =>
			`quest records route --size M --harness ${harness} --model ${model} --effort ${effort}`,
	);
	expect((await tree.run("models", "M", "--route")).stdout).toBe(`${first}\n${second}\n${third}\n`);
	const passed = (at: number, reason: string) => {
		const { harness, model, effort } = WRITERS.M[at]!;
		return ["--passed", `${harness}/${model}/${effort}=${reason}`];
	};
	// Rank order, whatever order they are given in.
	const both = await tree.run("models", "M", "--route", ...passed(1, "limited"), ...passed(0, "missing"));
	expect(both.stdout).toBe(`${[third, ...passed(0, "missing"), ...passed(1, "limited")].join(" ")}\n`);
	// An entry names only those ranked above it.
	const lower = await tree.run("models", "M", "--route", "--json", ...passed(1, "limited"));
	expect(JSON.parse(lower.stdout)).toEqual([
		{ ...WRITERS.M[0], routeCommand: first },
		{ ...WRITERS.M[2], routeCommand: [third, ...passed(1, "limited")].join(" ") },
	]);
	for (const args of [
		passed(0, "limited"),
		["--route", ...passed(0, "tired")],
		["--route", "--passed", "claude/claude-opus-5-6/low=limited"],
	])
		expect((await tree.run("models", "M", ...args)).code).toBe(2);
});

test("schema lists the commands that print JSON, and describes what one prints", async () => {
	const { code, stdout } = await run("schema");
	expect(code).toBe(0);
	const commands = stdout.trimEnd().split("\n");
	expect(commands).toEqual(expect.arrayContaining(["unblocked", "waiting", "next", "status", "pr view", "review"]));
	// Every command that takes --json is described, so none is left to a hand-kept list.
	for (const command of commands) {
		const words = command.split(" ");
		expect((await run(...words, "--help")).stdout).toContain("--json");
		expect(JSON.parse((await run("schema", ...words)).stdout)).toBeObject();
	}
	expect(JSON.parse((await run("schema", "unblocked")).stdout)).toMatchObject({
		type: "array",
		items: {
			additionalProperties: false,
			properties: { path: { type: "string" }, size: { enum: ["XS", "S", "M", "L", "XL", null] } },
		},
	});
	for (const words of [["pr"], ["gate"], ["pr", "merge"], ["bogus"]]) {
		const refused = await run("schema", ...words);
		expect(refused).toMatchObject({ code: 2, stdout: "" });
		expect(refused.stderr).toContain(`quest ${words.join(" ")} has no --json output`);
	}
});

test("models ranks each role's list and rejects ended writer cohorts", async () => {
	const tree = Tree.baseline();
	expect(await tree.run("models", "XS")).toEqual({
		code: 0,
		stdout: "claude\tclaude-opus-5-6\tlow\ncodex\tgpt-6.3-astra\tmedium\nagy\tgemini-4-neon\tmedium\n",
		stderr: "",
	});
	expect((await tree.run("models", "S")).stdout).toBe(
		"claude\tclaude-opus-5-6\tmedium\ncodex\tgpt-6.3-astra\tmedium\nagy\tgemini-4-neon\tmedium\n",
	);
	expect(JSON.parse((await tree.run("models", "M", "--json")).stdout)).toEqual([
		{ harness: "claude", model: "claude-opus-5-6", effort: "medium" },
		{ harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect(JSON.parse((await tree.run("models", "L", "--json")).stdout)).toEqual([
		{ harness: "claude", model: "claude-opus-5-6", effort: "high" },
		{ harness: "codex", model: "gpt-6.3-astra", effort: "high" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect(JSON.parse((await tree.run("models", "XL", "--json")).stdout)).toEqual([
		{ harness: "claude", model: "claude-opus-5-6", effort: "xhigh" },
		{ harness: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect((await tree.run("models", "XXL")).code).toBe(2);
	expect(JSON.parse((await tree.run("models", "XL", "--role", "review", "--json")).stdout)).toEqual(REVIEWS.XL.models);
	expect((await tree.run("models", "L", "--role", "review", "--arm", "A", "--cohort", "l-opus-astra")).code).toBe(2);
	for (const role of ["advice", "bogus"]) expect((await tree.run("models", "M", "--role", role)).code).toBe(2);
	const arm = (size: string, name: string, cohort = "m-backup-writer") =>
		tree.run("models", size, "--arm", name, "--cohort", cohort);
	expect(await arm("M", "A")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort m-backup-writer has ended"),
	});
	expect(await arm("M", "B", "advisor-2026-11")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort advisor-2026-11 has ended"),
	});
	expect(await arm("L", "A", "l-backup-writer")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort l-backup-writer has ended"),
	});
	expect(await tree.run("models", "S", "--arm", "B")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("together"),
	});
	expect((await arm("S", "C")).code).toBe(2);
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

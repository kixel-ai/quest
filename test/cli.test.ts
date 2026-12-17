// The command line's own contract: output streams, exit codes, and arguments.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, setSystemTime, test } from "bun:test";

import { WRITER_EXPERIMENTS } from "@kixel-ai/quest-core/core";
import { ADVICE, WRITER_MODELS, REVIEWS, WRITERS } from "../packages/cli/src/models";
import { ONE, Tree, run, tempDir } from "./fixture";

test("check reports the document count", () => {
	expect(Tree.baseline().run("check")).toEqual({ code: 0, stdout: "quest: 5 documents ok\n", stderr: "" });
});

test("check prints findings on stderr and fails", () => {
	const out = Tree.baseline().append("quest/m0/epic/one.md", "\n## Requires\n").run("check");
	expect(out.code).toBe(1);
	expect(out.stdout).toBe("");
	expect(out.stderr).toContain("quest: quest/m0/epic/one.md:7: unknown '## Requires'");
});

// Blocked or not, unblocked <path> exits 0: the blocker list on stdout is the result.
test("unblocked with a path prints blockers on stdout and explains on stderr", () => {
	const out = Tree.baseline().run("unblocked", "/quest/m0/epic/two.md");
	expect(out.code).toBe(0);
	expect(out.stdout).toBe("quest/m0/epic/one.md\n");
	expect(out.stderr).toContain("quest: blocked by quest/m0/epic/one.md\n");
	expect(out.stderr).toContain("quest: /quest/m0/epic/two.md is blocked;");
});

test("unblocked with a ready quest prints nothing", () => {
	expect(Tree.baseline().run("unblocked", "quest/m0/epic/one.md")).toEqual({ code: 0, stdout: "", stderr: "" });
});

test("unblocked accepts a filesystem path", () => {
	const tree = Tree.baseline();
	expect(tree.run("unblocked", `${tree.path}/quest/m0/epic/two.md`).stdout).toBe("quest/m0/epic/one.md\n");
});

test("waiting lists the maintainer's items first, one per line, and says drafts were skipped offline", async () => {
	const tree = Tree.baseline()
		.append("quest/m0/epic/one.md", "\n## Waiting\n\n- moq-dev/moq: a release carries the fix.\n")
		.append(
			"quest/m0/epic/two.md",
			"\n## Waiting\n\n- Maintainer: pick a name.\n  - Foo (Recommended) - short\n  - Bar\n" +
				"- Maintainer (PC): log in.\n- Maintainer (action): approve the install.\n",
		);
	expect(await tree.exec("waiting")).toEqual({
		code: 0,
		stdout:
			"0\t0\t0\tblocked\tquest/m0/epic/two.md\tMaintainer: pick a name. Choices: Foo (Recommended) - short; Bar\n" +
			"0\t0\t0\tblocked\tquest/m0/epic/two.md\tMaintainer (PC): log in.\n" +
			"0\t0\t0\tblocked\tquest/m0/epic/two.md\tMaintainer (action): approve the install.\n" +
			"1\t0\t0\tready\tquest/m0/epic/one.md\tmoq-dev/moq: a release carries the fix.\n",
		stderr: "quest: no origin remote, so draft PRs were skipped\n",
	});
	expect((await tree.exec("waiting", "--maintainer", "--no-pc")).stdout).toBe(
		"0\t0\t0\tblocked\tquest/m0/epic/two.md\tMaintainer: pick a name. Choices: Foo (Recommended) - short; Bar\n" +
			"0\t0\t0\tblocked\tquest/m0/epic/two.md\tMaintainer (action): approve the install.\n",
	);
	expect(JSON.parse((await tree.exec("waiting", "--json", "--limit", "1")).stdout)).toEqual([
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

test("unblocked rejects a path that is not a quest", () => {
	const out = Tree.baseline().run("unblocked", "nope.md");
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: nope.md is not a quest document under .*\/quest\n$/);
});

test("unblocked rejects ranking options with a path", () => {
	for (const option of ["--json", "--unclaimed", "--limit=1"]) {
		expect(Tree.baseline().run("unblocked", "quest/m0/epic/one.md", option).code).toBe(2);
	}
});

test("the root option is accepted after the command", () => {
	const tree = Tree.baseline();
	expect(run("unblocked", "--root", tree.path).stdout).toBe("1\tquest/m0/epic/one.md\n");
});

test("init and uninstall print each changed path and nothing else", () => {
	const root = tempDir();
	const init = run("--root", root, "init");
	expect(init.code).toBe(0);
	expect(init.stdout).toMatch(/^(\S+\n)+$/);
	expect(init.stdout).toContain("quest/README.md\nAGENTS.md\n.gitattributes\n");
	expect(run("--root", root, "init").stdout).toBe("");
	expect(run("--root", root, "uninstall").stdout).toMatch(/^(\S+\n)+$/);
	expect(run("--root", root, "uninstall").stdout).toBe("");
});

test("version", () => {
	expect(run("--version")).toEqual({ code: 0, stdout: "quest dev\n", stderr: "" });
});

test("skill lists every skill", () => {
	const out = run("skill");
	expect(out.code).toBe(0);
	expect(out.stdout).toMatch(/^advice - /m);
	expect(out.stdout).toMatch(/^start - /m);
});

test("skill prints what the skill builds on", () => {
	const out = run("skill", "plan");
	expect(out.code).toBe(0);
	expect(out.stdout).toContain("\n# The grill skill\n");
	expect(out.stdout).toContain("\n# Quest guide\n\n## Model\n");
});

test("guide prints the named sections in the guide's order", () => {
	const out = run("guide", "prompting", "FORMAT");
	expect(out.code).toBe(0);
	expect(out.stdout).toMatch(/^## Format\n[\s\S]*\n## Prompting\n/);
	expect(out.stdout).not.toContain("## Model");
});

test("skill rejects an unknown name", () => {
	const out = run("skill", "nope");
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: no skill named nope \(have: advice, afk, back, brainstorm, finish, import, /);
});

test("usage errors exit 2", () => {
	expect(run("bogus").code).toBe(2);
	expect(run("guide", "nope").code).toBe(2);
	expect(run("unblocked", "a", "b").code).toBe(2);
	expect(run().code).toBe(2);
});

test("an empty root is a usage error", () => {
	expect(run("--root", "", "check").code).toBe(2);
});

test("a missing tree names the directory as given", () => {
	const out = run("--root", "./nonexistent", "check");
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: scanning \.\/nonexistent\/quest: ENOENT/);
});

test("a document that is not UTF-8 is an error", () => {
	const tree = Tree.baseline();
	writeFileSync(join(tree.path, "quest/m0/epic/one.md"), Buffer.from([0x23, 0x20, 0xff, 0x0a]));
	const out = tree.run("check");
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: reading quest\/m0\/epic\/one\.md: /);
});

test("a wait that alone stalls a quest is named on unblocked's stderr and counted by waiting", async () => {
	const tree = Tree.baseline().append("quest/m0/epic/one.md", "\n## Waiting\n\n- moq-dev/moq: a release ships.\n");
	expect(tree.run("unblocked")).toEqual({
		code: 0,
		stdout: "",
		stderr:
			"quest: quest/m0/epic/one.md: its waits stall 1 blocked quest(s) alone and 0 jointly with other waits; " +
			"settle them, or ask whether those quests' ## Required links should become ## Related\n",
	});
	expect(tree.run("unblocked", "--json").stderr).toBe(tree.run("unblocked").stderr);
	expect((await tree.exec("waiting")).stdout).toBe(
		"1\t1\t0\tready\tquest/m0/epic/one.md\tmoq-dev/moq: a release ships.\n",
	);
	expect(JSON.parse((await tree.exec("waiting", "--json")).stdout)).toMatchObject([
		{ path: "quest/m0/epic/one.md", dependents: 1, ready: true, gates: { alone: 1, jointly: 0 } },
	]);
});

test("unblocked prints ranked counts and paths, with deterministic JSON and a limit", () => {
	const tree = Tree.baseline();
	expect(tree.run("unblocked")).toEqual({ code: 0, stdout: "1\tquest/m0/epic/one.md\n", stderr: "" });
	const opusMedium = '{"harness":"claude","model":"claude-opus-5-5","effort":"medium"}';
	const astraMedium = '{"harness":"codex","model":"gpt-6.3-astra","effort":"medium"}';
	const neonMedium = '{"harness":"agy","model":"gemini-4-neon","effort":"medium"}';
	expect(tree.run("unblocked", "--json", "--limit", "1")).toEqual({
		code: 0,
		stdout: `[{"path":"quest/m0/epic/one.md","dependents":1,"hosts":{"os":[],"arch":[],"nix":false},"size":"S","role":"code","arm":"B","cohort":"s-neon-astra","models":[${neonMedium},${astraMedium},${opusMedium}]}]\n`,
		stderr: "",
	});
	tree.write("quest/m0/epic/two.md", "# [S] Two\n\n## Goal\n\nWork.\n");
	expect(JSON.parse(tree.run("unblocked", "--json", "--limit", "1").stdout)).toHaveLength(1);
	expect(JSON.parse(tree.run("unblocked", "--json").stdout)).toHaveLength(2);
});

test("unblocked and waiting report independent host constraints", async () => {
	const tree = Tree.baseline().append("quest/m0/epic/one.md", "\n## Hosts\n\n- windows\n- macos - the camera.\n");
	const os = ["macos", "windows"];
	expect(JSON.parse(tree.run("unblocked", "--json").stdout)[0].hosts).toEqual({ os, arch: [], nix: false });
	tree.append("quest/m0/epic/one.md", "- aarch64 - hardware\n- nix\n- x86_64\n");
	const hosts = { os, arch: ["x86_64", "aarch64"], nix: true };
	expect(JSON.parse(tree.run("unblocked", "--json").stdout)[0].hosts).toEqual(hosts);
	tree.append("quest/m0/epic/one.md", "\n## Waiting\n\n- outside: pending\n");
	expect(JSON.parse((await tree.exec("waiting", "--json")).stdout)[0].hosts).toEqual(hosts);
});

test("unblocked leaves out a quest waiting on its own or an epic's ## Waiting, and its path names each item", () => {
	const paths = (tree: Tree) =>
		JSON.parse(tree.run("unblocked", "--json").stdout).map((quest: { path: string }) => quest.path);
	const tree = Tree.baseline();
	expect(JSON.parse(tree.run("unblocked", "--json").stdout)[0]).toMatchObject({
		path: "quest/m0/epic/one.md",
		size: "S",
		arm: "B",
		cohort: "s-neon-astra",
		models: [WRITERS.S[2]!, WRITERS.S[0]!, WRITERS.S[1]!],
	});
	tree.append("quest/m0/epic/one.md", "\n## Waiting\n\n- moq-dev/moq: a release.\n");
	expect(paths(tree)).toEqual([]);
	expect(tree.run("unblocked", "quest/m0/epic/one.md")).toEqual({
		code: 0,
		stdout: "Waiting: moq-dev/moq: a release.\n",
		stderr: expect.stringContaining("quest start --cleared"),
	});

	tree.write("quest/m0/epic/one.md", ONE).append(
		"quest/m0/epic/README.md",
		"\n## Waiting\n\n- Maintainer: pick a name.\n",
	);
	expect(paths(tree)).toEqual([]);
	const explained = tree.run("unblocked", "quest/m0/epic/one.md");
	expect(explained.stdout).toBe("quest/m0/epic/README.md\n  Waiting: Maintainer: pick a name.\n");
	expect(explained.stderr).toContain("waiting on the maintainer");
	expect(explained.stderr).not.toContain("--cleared");
});

test("unblocked routes ## Role: advice quests to ADVICE, and others to code", () => {
	const tree = Tree.baseline()
		.write("quest/m0/epic/think.md", "# [S] Think\n\n## Goal\n\nWork.\n\n## Role\n\n- advice - planning\n")
		.write("quest/m0/epic/plain.md", "# [M] Plain\n\n## Goal\n\nWork.\n");
	const byPath = new Map(
		(
			JSON.parse(tree.run("unblocked", "--json").stdout) as {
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
		models: ADVICE.S.models,
	});
	expect(byPath.get("quest/m0/epic/plain.md")).toMatchObject({
		role: "code",
		arm: "B",
		cohort: "m-neon-writer",
		models: [WRITERS.M[2]!, WRITERS.M[0]!, WRITERS.M[1]!],
	});
});

test("no role routes work to Sol or Sonnet, Fable is advice-only, and advice never routes to Astra", () => {
	const nonAdvice = [
		...Object.values(WRITERS).flat(),
		...Object.values(WRITER_MODELS).flatMap((arms) => Object.values(arms)),
		...Object.values(REVIEWS).flatMap(({ models }) => models),
	];
	const advice = Object.values(ADVICE).flatMap(({ models }) => models);
	expect([...nonAdvice, ...advice].filter(({ model }) => /\b(sol|sonnet)\b/i.test(model))).toEqual([]);
	expect(nonAdvice.filter(({ model }) => /\bfable\b/i.test(model))).toEqual([]);
	expect(advice.filter(({ model }) => /astra/i.test(model))).toEqual([]);
});

test("models ranks each role's list, serves running writer cohorts, and rejects ended ones", () => {
	const tree = Tree.baseline();
	expect(tree.run("models", "XS")).toEqual({
		code: 0,
		stdout: "codex\tgpt-6.3-astra\tmedium\nclaude\tclaude-opus-5-5\tmedium\nagy\tgemini-4-neon\tmedium\n",
		stderr: "",
	});
	expect(tree.run("models", "S").stdout).toBe(
		"codex\tgpt-6.3-astra\tmedium\nclaude\tclaude-opus-5-5\tmedium\nagy\tgemini-4-neon\tmedium\n",
	);
	expect(JSON.parse(tree.run("models", "M", "--json").stdout)).toEqual([
		{ harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
		{ harness: "claude", model: "claude-opus-5-5", effort: "high" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect(JSON.parse(tree.run("models", "L", "--json").stdout)).toEqual([
		{ harness: "codex", model: "gpt-6.3-astra", effort: "high" },
		{ harness: "claude", model: "claude-opus-5-5", effort: "xhigh" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect(JSON.parse(tree.run("models", "XL", "--json").stdout)).toEqual([
		{ harness: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
		{ harness: "claude", model: "claude-opus-5-5", effort: "xhigh" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect(tree.run("models", "XXL").code).toBe(2);
	expect(tree.run("models", "M", "--role", "advice")).toEqual({
		code: 0,
		stdout: "agy\tgemini-4-neon\thigh\nclaude\tclaude-fable-5-2\thigh\n",
		stderr: "",
	});
	expect(JSON.parse(tree.run("models", "XS", "--role", "advice", "--json").stdout)).toEqual(ADVICE.XS.models);
	expect(JSON.parse(tree.run("models", "XL", "--role", "review", "--json").stdout)).toEqual(REVIEWS.XL.models);
	expect(tree.run("models", "M", "--role", "advice", "--arm", "A", "--cohort", "m-neon-writer").code).toBe(2);
	expect(tree.run("models", "M", "--role", "bogus").code).toBe(2);
	const arm = (size: string, name: string, cohort = "m-backup-writer") =>
		tree.run("models", size, "--arm", name, "--cohort", cohort);
	for (const ended of ["xs-astra-low", "s-neon-writer", "s-neon-opus"])
		expect(arm("XS", "B", ended)).toMatchObject({
			code: 2,
			stderr: expect.stringContaining(`cohort ${ended} has ended`),
		});
	expect(arm("M", "B", "s-neon-astra")).toEqual({
		code: 0,
		stdout: "agy\tgemini-4-neon\tmedium\n",
		stderr: "",
	});
	expect(arm("S", "B", "s-neon-astra")).toEqual({
		code: 0,
		stdout: "agy\tgemini-4-neon\tmedium\n",
		stderr: "",
	});
	expect(arm("M", "B", "m-neon-writer")).toEqual({
		code: 0,
		stdout: "agy\tgemini-4-neon\thigh\n",
		stderr: "",
	});
	expect(arm("L", "B", "l-astra-medium")).toEqual({
		code: 0,
		stdout: "codex\tgpt-6.3-astra\tmedium\n",
		stderr: "",
	});
	expect(arm("XL", "B", "xl-astra-high")).toEqual({
		code: 0,
		stdout: "codex\tgpt-6.3-astra\thigh\n",
		stderr: "",
	});
	expect(arm("M", "A")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort m-backup-writer has ended"),
	});
	expect(arm("M", "B", "advisor-2026-11")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort advisor-2026-11 has ended"),
	});
	expect(arm("L", "A", "l-backup-writer")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort l-backup-writer has ended"),
	});
	expect(tree.run("models", "S", "--arm", "B")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("together"),
	});
	expect(arm("S", "C").code).toBe(2);
});

test("unblocked enrolls every code size in its 75/25 writer cohort", () => {
	const tree = Tree.baseline();
	for (const size of Object.keys(WRITERS)) {
		tree.write(`quest/m0/epic/${size}.md`, `# [${size}] Work\n\n## Goal\n\nWork.\n`);
	}
	const items = JSON.parse(tree.run("unblocked", "--json").stdout) as {
		path: string;
		size: string;
		role: string;
		arm: "A" | "B" | null;
		cohort: string | null;
		models: { harness: string; model: string; effort: string }[];
	}[];
	for (const cohort of WRITER_EXPERIMENTS) {
		const item = items.find((each) => each.path === `quest/m0/epic/${cohort.sizes[0]}.md`);
		expect(item).toBeDefined();
		expect(item!.role).toBe("code");
		expect(item!.cohort).toBe(cohort.id);
		expect(item!.arm === "A" || item!.arm === "B").toBe(true);
		expect(item!.models[0]).toEqual(WRITER_MODELS[cohort.id][item!.arm!]);
	}
});

test("unblocked explains the count on a terminal, including NO_COLOR", () => {
	const result = Tree.baseline().runOn({ colour: false }, "unblocked");
	expect(result.code).toBe(0);
	expect(result.stdout).toContain("other prerequisites may remain");
	expect(result.stdout).toContain("1\tquest/m0/epic/one.md\n");
});

test("unblocked returns an empty JSON array for an empty milestone", () => {
	const tree = Tree.baseline().remove("quest/m0/epic").write("quest/m0/README.md", "# M0\n\n## Goal\n\nWork.\n");
	expect(tree.run("unblocked", "--json")).toEqual({ code: 0, stdout: "[]\n", stderr: "" });
});

test("unblocked fails without output for invalid trees and unresolved links", () => {
	const tree = Tree.baseline().append("quest/m0/epic/one.md", "\n## Required\n\n- [Two](/quest/m0/epic/two.md)\n");
	const cycle = tree.run("unblocked", "--json");
	expect(cycle.code).toBe(1);
	expect(cycle.stdout).toBe("");
	expect(cycle.stderr).toContain("Required cycle");
	const missing = Tree.baseline().append("quest/m0/epic/one.md", "\n[Missing](/missing.txt)\n").run("unblocked");
	expect(missing.code).toBe(1);
	expect(missing.stdout).toBe("");
	expect(missing.stderr).toContain("link does not resolve");
});

test.each(["0", "-1", "1.5", "NaN", "Infinity", "9007199254740992"])("unblocked rejects invalid limit %s", (limit) => {
	const result = Tree.baseline().run("unblocked", "--limit", limit);
	expect(result.code).toBe(2);
	expect(result.stdout).toBe("");
	expect(result.stderr).toContain("limit must be a positive safe integer");
});

test("unblocked reads Scheduled dates on the local calendar day", () => {
	const tree = Tree.baseline().append("quest/m0/epic/one.md", "\n## Scheduled\n\n- 2026-11-11 - the window opens\n");
	try {
		setSystemTime(new Date(2026, 10, 10, 23, 59));
		expect(tree.run("unblocked").stdout).toBe("");
		const out = tree.run("unblocked", "quest/m0/epic/one.md");
		expect(out.stdout).toBe("Scheduled: 2026-11-11 - the window opens\n");
		expect(out.stderr).toContain("quest: blocked by Scheduled: 2026-11-11 - the window opens\n");
		setSystemTime(new Date(2026, 10, 11, 0, 0));
		expect(tree.run("unblocked").stdout).toBe("1\tquest/m0/epic/one.md\n");
		expect(tree.run("unblocked", "quest/m0/epic/one.md").stdout).toBe("");
	} finally {
		setSystemTime();
	}
});

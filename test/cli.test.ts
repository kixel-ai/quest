// The command line's own contract: output streams, exit codes, and arguments.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, setSystemTime, test } from "bun:test";

import { ADVICE, REVIEWS, WRITERS } from "../packages/cli/src/models";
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

test("unblocked names the parking and says how to unpark instead of advising a split", () => {
	const out = Tree.baseline()
		.append("quest/m0/epic/README.md", "\n## Parked\n\n- until spring\n")
		.run("unblocked", "quest/m0/epic/one.md");
	expect(out.stdout).toBe("quest/m0/epic/README.md\n  Parked: until spring\n");
	expect(out.stderr).toContain(
		"quest: quest/m0/epic/one.md is parked; unpark it by deleting the '## Parked' section",
	);
	expect(out.stderr).not.toContain("split");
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
			pr: null,
			dependents: 0,
			ready: false,
			gates: { alone: 0, jointly: 0 },
			problems: [],
			advise: false,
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
	expect(init.stdout).toContain(
		"quest/README.md\nAGENTS.md\n.gitattributes\nquest/m0/README.md\nquest/m1/README.md\nquest/m1/audit-deps.md\nquest/m1/audit-code.md\nquest/m1/audit-cost.md\nquest/m1/audit-ci.md\nquest/m1/audit-docs.md\nquest/m1/audit-instructions.md\nquest/m1/audit-invariants.md\nquest/m1/audit-brainstorm.md\n",
	);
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
	expect(out.stderr).toMatch(/^quest: no skill named nope \(have: advice, afk, brainstorm, finish, import, /);
});

test("audit lists the pack, and prints a definition with how every run plans the next", () => {
	expect(run("audit").stdout).toBe(
		"deps - [M] Audit dependencies\ncode - [L] Audit the code\ncost - [L] Audit build and CI cost\nci - [M] Audit scheduled CI and cold builds\ndocs - [M] Audit the docs\ninstructions - [XL] Audit agent instructions\ninvariants - [L] Audit invariants\nbrainstorm - [L] Brainstorm simplifications and bold bets\n",
	);
	const out = run("audit", "deps");
	expect(out.code).toBe(0);
	expect(out.stdout).toMatch(/^# Dependency audit\n[\s\S]*\n# Running an audit\n[\s\S]*\n## Next run\n/);
	expect(run("audit", "ci").stdout).toMatch(/^# CI audit\n[\s\S]*\n# Running an audit\n/);
	expect(run("audit", "brainstorm").stdout).toMatch(/^# Brainstorm audit\n[\s\S]*\n# Running an audit\n/);
	const missing = run("audit", "perf");
	expect(missing.code).toBe(1);
	expect(missing.stderr).toBe(
		"quest: no audit named perf (have: deps, code, cost, ci, docs, instructions, invariants, brainstorm)\n",
	);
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
	const solHigh = '{"harness":"codex","model":"gpt-6.2-sol","effort":"high"}';
	expect(tree.run("unblocked", "--json", "--limit", "1")).toEqual({
		code: 0,
		stdout: `[{"path":"quest/m0/epic/one.md","dependents":1,"hosts":[],"size":"S","role":"code","arm":null,"cohort":null,"models":[${opusMedium},${solHigh}],"advise":false}]\n`,
		stderr: "",
	});
	tree.write("quest/m0/epic/two.md", "# [S] Two\n\n## Goal\n\nWork.\n");
	expect(JSON.parse(tree.run("unblocked", "--json", "--limit", "1").stdout)).toHaveLength(1);
	expect(JSON.parse(tree.run("unblocked", "--json").stdout)).toHaveLength(2);
});

test("unblocked reports the hosts a quest names", () => {
	const tree = Tree.baseline().append("quest/m0/epic/one.md", "\n## Hosts\n\n- windows\n- macos - the camera.\n");
	expect(JSON.parse(tree.run("unblocked", "--json").stdout)[0].hosts).toEqual(["macos", "windows"]);
});

test("unblocked leaves out a quest waiting on its own or an epic's ## Waiting, and its path names each item", () => {
	const paths = (tree: Tree) =>
		JSON.parse(tree.run("unblocked", "--json").stdout).map((quest: { path: string }) => quest.path);
	const tree = Tree.baseline();
	expect(JSON.parse(tree.run("unblocked", "--json").stdout)[0]).toMatchObject({
		path: "quest/m0/epic/one.md",
		size: "S",
		models: WRITERS.S,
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

test("unblocked routes shipped audits and ## Role: advice quests to ADVICE, and honors ## Role: code overrides", () => {
	const tree = Tree.baseline()
		.write("quest/m0/epic/audit.md", "# [M] Audit deps\n\n## Goal\n\nWork.\n\n## Audit\n\n- deps\n")
		.write("quest/m0/epic/think.md", "# [S] Think\n\n## Goal\n\nWork.\n\n## Role\n\n- advice - planning\n")
		.write(
			"quest/m0/epic/override.md",
			"# [M] Audit override\n\n## Goal\n\nWork.\n\n## Audit\n\n- code\n\n## Role\n\n- code\n",
		);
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
	expect(byPath.get("quest/m0/epic/audit.md")).toMatchObject({
		role: "advice",
		arm: null,
		cohort: null,
		models: ADVICE.M.models,
	});
	expect(byPath.get("quest/m0/epic/think.md")).toMatchObject({
		role: "advice",
		arm: null,
		cohort: null,
		models: ADVICE.S.models,
	});
	// An explicit `## Role: code` overrides `## Audit`'s default `advice` role and enters the M writer A/B.
	expect(byPath.get("quest/m0/epic/override.md")).toMatchObject({
		role: "code",
		cohort: "m-writer-effort",
	});
	expect(byPath.get("quest/m0/epic/override.md")!.arm).toMatch(/^[AB]$/);
});

test("models ranks each role's list, or the entry a PR's writer arm runs", () => {
	const tree = Tree.baseline();
	expect(tree.run("models", "XS")).toEqual({
		code: 0,
		stdout: "claude\tclaude-sonnet-5-5\thigh\ncodex\tgpt-6.2-sol\txhigh\n",
		stderr: "",
	});
	expect(JSON.parse(tree.run("models", "L", "--json").stdout)).toEqual([
		{ harness: "claude", model: "claude-opus-5-5", effort: "high" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
		{ harness: "codex", model: "gpt-6.2-sol", effort: "xhigh" },
	]);
	expect(JSON.parse(tree.run("models", "XL", "--json").stdout)).toEqual([
		{ harness: "claude", model: "claude-opus-5-5", effort: "xhigh" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
		{ harness: "codex", model: "gpt-6.2-sol", effort: "xhigh" },
	]);
	expect(tree.run("models", "XXL").code).toBe(2);
	expect(tree.run("models", "M", "--role", "advice")).toEqual({
		code: 0,
		stdout: "agy\tgemini-4-neon\thigh\nclaude\tclaude-fable-5-2\thigh\ncodex\tgpt-6.2-astra\txhigh\n",
		stderr: "",
	});
	expect(JSON.parse(tree.run("models", "XS", "--role", "advice", "--json").stdout)).toEqual(ADVICE.XS.models);
	expect(JSON.parse(tree.run("models", "XL", "--role", "review", "--json").stdout)).toEqual(REVIEWS.XL.models);
	expect(tree.run("models", "M", "--role", "advice", "--arm", "A", "--cohort", "m-writer-effort").code).toBe(2);
	expect(tree.run("models", "M", "--role", "bogus").code).toBe(2);
	const arm = (size: string, name: string, cohort = "m-writer-effort") =>
		tree.run("models", size, "--arm", name, "--cohort", cohort);
	expect(arm("M", "A").stdout).toBe("claude\tclaude-opus-5-5\thigh\n");
	expect(arm("M", "B").stdout).toBe("claude\tclaude-opus-5-5\tmedium\n");
	expect(arm("L", "A", "l-neon-writer").stdout).toBe("claude\tclaude-opus-5-5\thigh\n");
	expect(arm("L", "B", "l-neon-writer").stdout).toBe("agy\tgemini-4-neon\thigh\n");
	expect(arm("XL", "A", "xl-neon-writer").stdout).toBe("claude\tclaude-opus-5-5\txhigh\n");
	expect(arm("XL", "B", "xl-neon-writer").stdout).toBe("agy\tgemini-4-neon\thigh\n");
	expect(arm("M", "B", "advisor-2026-11")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort advisor-2026-11 has ended"),
	});
	// After resizing or when iterating at a smaller remaining-work size, each cohort resolves to its original enrollment entry.
	expect(arm("L", "B").stdout).toBe("claude\tclaude-opus-5-5\tmedium\n");
	expect(arm("L", "A", "xl-neon-writer").stdout).toBe("claude\tclaude-opus-5-5\txhigh\n");
	expect(arm("XS", "A", "l-neon-writer").stdout).toBe("claude\tclaude-opus-5-5\thigh\n");
	expect(arm("XS", "B", "xl-neon-writer").stdout).toBe("agy\tgemini-4-neon\thigh\n");
	expect(tree.run("models", "S", "--arm", "B")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("together"),
	});
	expect(arm("S", "C").code).toBe(2);
});

test("unblocked leaves unarmed sizes out of a running cohort and always ranks the first writer first", () => {
	const tree = Tree.baseline();
	for (let n = 0; n < 40; n++) tree.write(`quest/m0/epic/q${n}.md`, `# [S] Q${n}\n\n## Goal\n\nWork.\n`);
	const items = JSON.parse(tree.run("unblocked", "--json").stdout) as {
		path: string;
		role: string;
		arm: string | null;
		cohort: string | null;
		models: { harness: string; model: string; effort: string }[];
	}[];
	expect(items.every((q) => q.role === "code" && q.arm === null && q.cohort === null)).toBe(true);
	expect(items.every((q) => q.models[0]!.harness === "claude")).toBe(true);
});

test("unblocked splits all M code quests deterministically between Opus high and medium", () => {
	const tree = Tree.baseline().remove("quest/m0/epic/one.md").remove("quest/m0/epic/two.md");
	for (let n = 0; n < 40; n++) tree.write(`quest/m0/epic/q${n}.md`, `# [M] Q${n}\n\n## Goal\n\nWork.\n`);
	const draw = () => tree.run("unblocked", "--json");
	const first = draw();
	expect(first.code).toBe(0);
	expect(draw()).toEqual(first);
	const counts: Record<string, number> = {};
	for (const each of JSON.parse(first.stdout)) {
		const key = String(each.arm);
		counts[key] = (counts[key] ?? 0) + 1;
		expect(each).toMatchObject({ role: "code", cohort: "m-writer-effort" });
		expect(each.models[0]).toEqual({
			harness: "claude",
			model: "claude-opus-5-5",
			effort: each.arm === "A" ? "high" : "medium",
		});
	}
	expect(counts).toEqual({ A: 21, B: 19 });
});

test("unblocked splits L and XL code quests 75/25 between Opus and Neon high, keeping advice quests out", () => {
	const tree = Tree.baseline().remove("quest/m0/epic/one.md").remove("quest/m0/epic/two.md");
	for (let n = 0; n < 200; n++) {
		const size = n < 100 ? "L" : "XL";
		tree.write(`quest/m0/epic/q${n}.md`, `# [${size}] Q${n}\n\n## Goal\n\nWork.\n`);
	}
	tree.write("quest/m0/epic/adv.md", "# [XL] Plan\n\n## Goal\n\nWork.\n\n## Role\n\n- advice\n");
	const draw = () => tree.run("unblocked", "--json");
	const first = draw();
	expect(first.code).toBe(0);
	expect(draw()).toEqual(first);
	const items = JSON.parse(first.stdout) as {
		path: string;
		size: "L" | "XL";
		role: string;
		arm: "A" | "B" | null;
		cohort: string | null;
		models: { harness: string; model: string; effort: string }[];
	}[];
	const advice = items.find((each) => each.path === "quest/m0/epic/adv.md")!;
	expect(advice).toMatchObject({ role: "advice", arm: null, cohort: null, models: ADVICE.XL.models });
	const code = items.filter((each) => each.role === "code");
	expect(code).toHaveLength(200);
	let armB = 0;
	for (const each of code) {
		expect(each.cohort).toBe(each.size === "L" ? "l-neon-writer" : "xl-neon-writer");
		const opusEffort = each.size === "L" ? "high" : "xhigh";
		if (each.arm === "B") {
			armB++;
			expect(each.models).toEqual([
				{ harness: "agy", model: "gemini-4-neon", effort: "high" },
				{ harness: "claude", model: "claude-opus-5-5", effort: opusEffort },
				{ harness: "codex", model: "gpt-6.2-sol", effort: "xhigh" },
			]);
		} else {
			expect(each.arm).toBe("A");
			expect(each.models).toEqual(WRITERS[each.size]);
		}
	}
	// Exact 25% expected (50 of 200); sanity-check well within normal variation around 0.25.
	expect(armB).toBeGreaterThanOrEqual(35);
	expect(armB).toBeLessThanOrEqual(65);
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

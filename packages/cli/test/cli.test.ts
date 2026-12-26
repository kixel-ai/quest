// The command line's own contract: output streams, exit codes, and arguments.

import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@kixel-ai/quest-core/doc";
import { InputError, Refusal } from "@kixel-ai/quest-core/forge";
import {
	ChangedWhileReading,
	GitHubGraphQLError,
	GitHubHttpError,
	GitHubOutage,
	GitHubRateLimitError,
} from "@kixel-ai/quest-github/client";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { createCli, UsageError } from "../src/commands/cli";
import { describeFailure, errorOutput } from "../src/commands/failure";
import * as claims from "../src/pr/claims";
import { CredentialError } from "../src/pr/github";
import * as gathering from "../src/pr/next/gather";
import { WaitTimeout } from "../src/pr/wait";
import { ReviewOutageError } from "../src/review/errors";
import * as models from "../src/review/models";
import { ADVICE, REVIEWS, WRITERS } from "../src/review/models";
import { GitError } from "../src/sys/git";
import * as prState from "../src/telemetry/pr-state";
import { cli as run2 } from "./claim-fakes";
import { described, ONE, run, Tree, tempDir } from "./fixture";

afterEach(() => {
	mock.restore();
	unstubAllEnvs();
});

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
	expect(out.code).toBe(2);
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
	expect(out.stdout).toMatch(/^afk - /m);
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
	expect(out.code).toBe(2);
	expect(out.stderr).toMatch(/^error: no skill named nope \(have: afk, back, brainstorm, finish, import, /);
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
	const astraXhigh = '{"harness":"codex","model":"gpt-6.3-astra","effort":"xhigh"}';
	const opusHigh = '{"harness":"claude","model":"claude-opus-5-6","effort":"high"}';
	const neonMedium = '{"harness":"agy","model":"gemini-4-neon","effort":"medium"}';
	expect(tree.run("unblocked", "--json", "--limit", "1")).toEqual({
		code: 0,
		stdout: `[{"path":"quest/m0/epic/one.md","dependents":1,"hosts":{"os":[],"arch":[],"nix":false},"size":"S","role":"code","arm":"A","cohort":"s-astra-opus","models":[${astraXhigh},${opusHigh},${neonMedium}]}]\n`,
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
		arm: "A",
		cohort: "s-astra-opus",
		models: WRITERS.S,
	});
	tree.append("quest/m0/epic/one.md", "\n## Waiting\n\n- moq-dev/moq: a release.\n");
	expect(paths(tree)).toEqual([]);
	expect(tree.run("unblocked", "quest/m0/epic/one.md")).toEqual({
		code: 0,
		stdout: "Waiting: moq-dev/moq: a release.\n",
		stderr: expect.stringContaining("quest start --cleared"),
	});

	tree
		.write("quest/m0/epic/one.md", ONE)
		.append("quest/m0/epic/README.md", "\n## Waiting\n\n- Maintainer: pick a name.\n");
	expect(paths(tree)).toEqual([]);
	const explained = tree.run("unblocked", "quest/m0/epic/one.md");
	expect(explained.stdout).toBe("quest/m0/epic/README.md\n  Waiting: Maintainer: pick a name.\n");
	expect(explained.stderr).toContain("waiting on the maintainer");
	expect(explained.stderr).not.toContain("--cleared");
});

test("unblocked starts advice quests on the advice ladder and code quests on writers", () => {
	const tree = Tree.baseline()
		.write("quest/m0/epic/think.md", "# [S] Think\n\n## Goal\n\nWork.\n\n## Role\n\n- advice - planning\n")
		.write("quest/m0/epic/pilot.md", "# [S] Pilot\n\n## Goal\n\nWork.\n");
	const byPath = new Map(
		(
			JSON.parse(tree.run("unblocked", "--json").stdout) as {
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
		cohort: "s-astra-opus",
		models: WRITERS.S,
	});
});

test("models --route prints each entry's routing command, dropping and naming those passed", () => {
	const tree = Tree.baseline();
	const [first, second, third] = WRITERS.M.map(
		({ harness, model, effort }) =>
			`quest records route --size M --harness ${harness} --model ${model} --effort ${effort}`,
	);
	expect(tree.run("models", "M", "--route").stdout).toBe(`${first}\n${second}\n${third}\n`);
	const passed = (at: number, reason: string) => {
		const { harness, model, effort } = WRITERS.M[at]!;
		return ["--passed", `${harness}/${model}/${effort}=${reason}`];
	};
	// Rank order, whatever order they are given in.
	const both = tree.run("models", "M", "--route", ...passed(1, "limited"), ...passed(0, "missing"));
	expect(both.stdout).toBe(`${[third, ...passed(0, "missing"), ...passed(1, "limited")].join(" ")}\n`);
	// An entry names only those ranked above it.
	const lower = tree.run("models", "M", "--route", "--json", ...passed(1, "limited"));
	expect(JSON.parse(lower.stdout)).toEqual([
		{ ...WRITERS.M[0], routeCommand: first },
		{ ...WRITERS.M[2], routeCommand: [third, ...passed(1, "limited")].join(" ") },
	]);
	for (const args of [
		passed(0, "limited"),
		["--route", ...passed(0, "tired")],
		["--route", "--passed", "codex/gpt-6.3-astra/low=limited"],
	])
		expect(tree.run("models", "M", ...args).code).toBe(2);
});

test("schema lists the commands that print JSON, and describes what one prints", () => {
	const { code, stdout } = run("schema");
	expect(code).toBe(0);
	const commands = stdout.trimEnd().split("\n");
	expect(commands).toEqual(expect.arrayContaining(["unblocked", "waiting", "next", "pr status", "pr view", "review"]));
	// Every command that takes --json is described, so none is left to a hand-kept list.
	const always = ["gate status", "admit --probe", "admit --rank", "loop"];
	expect(commands).toEqual(expect.arrayContaining(always));
	for (const command of commands) {
		const words = command.split(" ");
		if (![...always, "error"].includes(command)) expect(run(...words, "--help").stdout).toContain("--json");
		expect(JSON.parse(run("schema", ...words).stdout)).toBeObject();
	}
	expect(JSON.parse(run("schema", "unblocked").stdout)).toMatchObject({
		type: "array",
		items: {
			additionalProperties: false,
			properties: { path: { type: "string" }, size: { enum: ["XS", "S", "M", "L", "XL", null] } },
		},
	});
	for (const words of [["pr"], ["gate"], ["test", "--query"], ["pr", "merge"], ["bogus"], ["unblocked", "--bogus"]]) {
		const refused = run("schema", ...words);
		expect(refused).toMatchObject({ code: 2, stdout: "" });
		expect(refused.stderr).toContain(`quest ${words.join(" ")} prints no JSON`);
	}
});

/** The commands each group of `quest --help` lists, by its heading. */
function helpGroups(help: string): Record<string, string[]> {
	const sections = [...help.matchAll(/^(\S.*:)\n((?: {2}.*\n)+)/gm)];
	return Object.fromEntries(
		sections.map(([, heading, lines]) => [heading, [...lines!.matchAll(/^ {2}(\S+)/gm)].map(([, name]) => name!)]),
	);
}

test("help groups the commands, a newcomer's before Quest's own plumbing", () => {
	const { "Options:": _, ...groups } = helpGroups(run("--help").stdout);
	expect(Object.keys(groups)).toEqual([
		"Setup:",
		"Quest tree:",
		"Pull requests & review:",
		"CI & gate:",
		"Reference:",
		"Telemetry & plumbing:",
	]);
	const order = Object.values(groups).flat();
	const last = (names: string[]) => Math.max(...names.map((name) => order.indexOf(name)));
	const plumbing = ["hook", "resolve", "loop", "records", "ci", "cache"].map((name) => order.indexOf(name));
	expect(plumbing).not.toContain(-1);
	expect(last(["init", "setup", "check", "unblocked", "start", "review", "pr"])).toBeLessThan(Math.min(...plumbing));
	expect(groups["Reference:"]).toContain("help");
	expect(helpGroups(run("pr", "--help").stdout)["Commands:"]).toContain("help");
});

test("the install commands' help says what they print, how they exit, and where to read more", () => {
	for (const name of ["init", "uninstall", "upgrade"]) {
		const { code, stdout } = run(name, "--help");
		expect(code).toBe(0);
		for (const part of ["Prints ", "Exits 0 when done", "/docs/getting-started.md#"]) expect(stdout).toContain(part);
	}
});

test("schema describes the error object, and lists it", () => {
	expect(run("schema").stdout).toContain("\nerror\n");
	expect(JSON.parse(run("schema", "error").stdout)).toMatchObject({
		required: ["error"],
		properties: { error: { required: ["code", "category", "retryable", "message"] } },
	});
});

/** The error object `stderr` ends in, as `quest schema error` describes it. */
function reported(stderr: string) {
	const line = stderr.trimEnd().split("\n").at(-1)!;
	return described(errorOutput, JSON.parse(line)).error;
}

test("a failed --json command prints one error object on stderr and nothing on stdout", async () => {
	const usage = { category: "usage", code: "invalid_arguments", retryable: false };
	for (const args of [
		["unblocked", "--json", "--bogus"],
		["unblocked", "quest/m0/epic/one.md", "--json"],
		["models", "--json"],
		["models", "M", "--json", "--arm", "A"],
		["models", "M", "--json", "--pr", "1", "--role", "review"],
		["next", "1", "--json", "--back"],
	]) {
		const out = Tree.baseline().run(...args);
		expect(out).toMatchObject({ code: 2, stdout: "" });
		expect(out.stderr.trimEnd().split("\n")).toHaveLength(1);
		expect(reported(out.stderr)).toMatchObject(usage);
	}
	const status = await Tree.baseline().exec("pr", "status", "nope", "--json");
	expect(status).toMatchObject({ code: 2, stdout: "" });
	expect(reported(status.stderr)).toMatchObject(usage);

	const broken = Tree.baseline().append("quest/m0/epic/one.md", "\n## Requires\n");
	const findings = broken.run("unblocked", "--json");
	expect(findings).toMatchObject({ code: 1, stdout: "" });
	expect(reported(findings.stderr)).toMatchObject({
		category: "domain_finding",
		code: "invalid_quest_tree",
		message: expect.stringContaining("quest/m0/epic/one.md:7: unknown '## Requires'"),
	});
	// Plain output keeps its words, and an entry given as --json <entry> asks for no JSON.
	expect(broken.run("unblocked").stderr).toStartWith("quest: quest/m0/epic/one.md:7: unknown '## Requires'");
	expect(run("records", "route", "--json", "{").stderr).toStartWith("error: ");
});

test("each kind of error leaves its exit code and names what a caller does about it", () => {
	const source = "gh_cli";
	for (const [error, exit, failure] of [
		[new UsageError("x"), 2, { category: "usage" }],
		[new InputError("x"), 2, { category: "usage" }],
		[new Refusal("x"), 3, { category: "refusal", code: "refused" }],
		[new WaitTimeout(), 3, { category: "timeout", retryable: true }],
		[new ReviewOutageError("S", [], []), 3, { category: "outage", retryable: true }],
		[new CredentialError("x"), 1, { category: "auth", code: "no_credential" }],
		[new GitHubRateLimitError("x", "primary", 90), 1, { category: "outage", retryable: true, retryAfterSeconds: 90 }],
		[new GitHubOutage("x"), 1, { category: "outage", retryable: true }],
		[new ChangedWhileReading("x"), 1, { category: "failure", code: "changed_while_reading", retryable: true }],
		[new GitHubHttpError(401, "x", source), 1, { category: "auth", credentialSource: source }],
		[new GitHubHttpError(404, "x", source), 1, { code: "github_not_found", credentialSource: source }],
		[new GitHubHttpError(422, "x", source), 1, { code: "github_refused", category: "failure" }],
		[new GitHubGraphQLError(["FORBIDDEN"], ["x"], source), 1, { category: "auth", credentialSource: source }],
		[new GitHubGraphQLError(["INTERNAL"], ["x"]), 1, { code: "github_unavailable", retryable: true }],
		[
			new GitError("ls-remote", 128, "", "fatal: Could not resolve host: github.com"),
			1,
			{ code: "git_unreachable", category: "outage", retryable: true },
		],
		[new GitError("rev-parse", 128, "", "fatal: bad revision"), 1, { code: "git_failed", retryable: false }],
		// Context around an outage keeps it retryable, and never turns a wrapped refusal into another exit code.
		[new Error("PR #1", { cause: new GitHubOutage("x") }), 1, { category: "outage", message: "PR #1" }],
		[new Error("x", { cause: new Refusal("y") }), 1, { category: "failure", code: "failed", retryable: false }],
		["x", 1, { category: "failure", message: "x" }],
	] as const) {
		const found = describeFailure(error);
		expect(found).toMatchObject({ exit, failure });
		described(errorOutput, { error: found.failure });
	}
});

test("settle reports what the done callback throws, sync or async, with its exit code", async () => {
	for (const [argv, stderr] of [
		[[], "error: late\n"],
		[["--json"], expect.stringContaining('"code":"invalid_arguments"')],
	] as const) {
		for (const done of [
			() => {
				throw new UsageError("late");
			},
			async () => {
				throw new UsageError("late");
			},
		]) {
			let text = "";
			const cli = createCli([...argv], { stdout: () => {}, stderr: (line) => (text += line) });
			cli.settle(Promise.resolve(), done);
			expect(await cli.outcome.pending).toBe(2);
			expect(text).toEqual(stderr);
		}
	}
});

test("nothing a --json command still reads warns after its error object", () => {
	let text = "";
	const cli = createCli(["--json"], { stdout: () => {}, stderr: (line) => (text += line) });
	cli.warn("before");
	cli.fail(new UsageError("x"));
	cli.warn("after");
	expect(text).toStartWith("quest: before\n");
	expect(reported(text)).toMatchObject({ message: "x" });
});

test("an invalid quest tree keeps a named PR's quest, and drops every quest from the full plan", async () => {
	stubEnv("GH_TOKEN", "token");
	spyOn(globalThis, "fetch").mockImplementation((async () => new Response("{}", { status: 404 })) as never);
	const docs = [parse(ONE, "# [S] One\n\n## Requires\n")];
	spyOn(claims, "target").mockResolvedValue({
		base: "b",
		branches: new Map(),
		tree: { docs, exists: () => true },
	} as never);
	const gather = spyOn(gathering, "gather").mockRejectedValue(new Refusal("stop"));
	for (const [args, read] of [
		[["https://github.com/o/r/pull/7"], docs],
		[[], []],
	] as const) {
		expect((await run2("next", ...args)).code).toBe(3);
		expect(gather.mock.lastCall![2].docs).toEqual(read as never);
	}
});

test("models --pr ranks what an iterate runs, a running arm first, every entry keeping the PR's arm", async () => {
	const url = "https://github.com/o/r/pull/7";
	stubEnv("GH_TOKEN", "token");
	spyOn(claims, "currentRepository").mockImplementation(async (_client, repository) => ({ repository, id: 9 }));
	const none = { models: [], arm: null, cohort: null };
	const read = spyOn(prState, "pullStates").mockImplementation(async () => [
		{ writers: none, progress: null as never },
	]);
	const list = (await run2("models", "S", "--pr", url)).stdout;
	expect(list).toBe(run("models", "S").stdout);
	expect(read.mock.calls[0]![0]).toEqual([{ repositoryId: 9, number: 7 }]);
	// Without a record, the size's list stands.
	read.mockImplementation(async () => [null]);
	expect(await run2("models", "S", "--pr", url)).toEqual({ code: 0, stdout: list, stderr: "" });

	const entry = WRITERS.L[1]!;
	spyOn(models, "armEntry").mockReturnValue(entry);
	read.mockImplementation(async () => [{ writers: { ...none, arm: "B", cohort: "m-try" }, progress: null as never }]);
	const [first, second] = (await run2("models", "S", "--pr", url)).stdout.split("\n");
	expect(first).toBe([entry.harness, entry.model, entry.effort, "B", "m-try"].join("\t"));
	expect(second).toEndWith("\tB\tm-try");
	const routed = JSON.parse((await run2("models", "S", "--pr", url, "--route", "--json")).stdout);
	expect(routed[0]).toMatchObject({ ...entry, arm: "B", cohort: "m-try" });
	expect(routed[0].routeCommand).toEndWith("--role iterating --arm B --cohort m-try");
	expect(routed[1]).toMatchObject({ arm: "B", cohort: "m-try" });
	expect(routed[1].routeCommand).toEndWith("--role iterating --arm B --cohort m-try");
	// The PR stays in the arm it drew when that arm's entry is passed over.
	const passed = `${entry.harness}/${entry.model}/${entry.effort}=limited`;
	const [next] = (await run2("models", "S", "--pr", url, "--route", "--passed", passed)).stdout.split("\n");
	expect(next).toEndWith(`--role iterating --arm B --cohort m-try --passed ${passed}`);
	// An advice PR iterate uses the advice ladder with no arm, never Codex/Astra.
	const adviceIterate = JSON.parse(
		(await run2("models", "M", "--role", "advice", "--pr", url, "--route", "--json")).stdout,
	);
	expect(adviceIterate).toEqual(
		ADVICE.M.map((each) => ({
			...each,
			routeCommand: `quest records route --size M --harness ${each.harness} --model ${each.model} --effort ${each.effort} --role iterating`,
		})),
	);
	for (const flags of [
		["--arm", "A", "--cohort", "x"],
		["--role", "review"],
	])
		expect((await run2("models", "S", "--pr", url, ...flags)).code).toBe(2);
});

test("models ranks each role's list and rejects ended writer cohorts", () => {
	const tree = Tree.baseline();
	expect(tree.run("models", "XS")).toEqual({
		code: 0,
		stdout: "codex\tgpt-6.3-astra\thigh\nclaude\tclaude-opus-5-6\tlow\nagy\tgemini-4-neon\tmedium\n",
		stderr: "",
	});
	expect(tree.run("models", "S").stdout).toBe(
		"codex\tgpt-6.3-astra\txhigh\nclaude\tclaude-opus-5-6\thigh\nagy\tgemini-4-neon\tmedium\n",
	);
	expect(JSON.parse(tree.run("models", "M", "--json").stdout)).toEqual([
		{ harness: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
		{ harness: "claude", model: "claude-opus-5-6", effort: "high" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect(JSON.parse(tree.run("models", "L", "--json").stdout)).toEqual([
		{ harness: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
		{ harness: "claude", model: "claude-opus-5-6", effort: "xhigh" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect(JSON.parse(tree.run("models", "XL", "--json").stdout)).toEqual([
		{ harness: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
		{ harness: "claude", model: "claude-opus-5-6", effort: "xhigh" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect(tree.run("models", "XXL").code).toBe(2);
	expect(JSON.parse(tree.run("models", "XL", "--role", "review", "--json").stdout)).toEqual(REVIEWS.XL.models);
	expect(JSON.parse(tree.run("models", "S", "--role", "advice", "--json").stdout)).toEqual(ADVICE.S);
	expect(JSON.parse(tree.run("models", "M", "--role", "advice", "--json").stdout)).toEqual(ADVICE.M);
	expect(tree.run("models", "L", "--role", "review", "--arm", "A", "--cohort", "l-opus-astra").code).toBe(2);
	expect(tree.run("models", "M", "--role", "advice", "--arm", "A", "--cohort", "m-opus-astra").code).toBe(2);
	expect(tree.run("models", "M", "--role", "bogus").code).toBe(2);
	const arm = (size: string, name: string, cohort = "m-backup-writer") =>
		tree.run("models", size, "--arm", name, "--cohort", cohort);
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
	expect(arm("M", "B", "m-astra-opus")).toEqual({
		code: 0,
		stdout: "claude\tclaude-opus-5-6\thigh\n",
		stderr: "",
	});
	expect(arm("L", "B", "l-opus-effort-down")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort l-opus-effort-down has ended"),
	});
	expect(tree.run("models", "S", "--arm", "B")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("together"),
	});
	expect(arm("S", "C").code).toBe(2);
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

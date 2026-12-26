// The command line's own contract: output streams, exit codes, and arguments.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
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
import { WRITERS } from "../src/review/models";
import { GitError } from "../src/sys/git";
import * as prState from "../src/telemetry/pr-state";
import { cli as run2 } from "./claim-fakes";
import { described, ONE, run, Tree, tempDir } from "./fixture";

afterEach(() => {
	mock.restore();
	unstubAllEnvs();
});

test("check reports the document count", async () => {
	expect(await Tree.baseline().run("check")).toEqual({ code: 0, stdout: "quest: 5 documents ok\n", stderr: "" });
});

test("check prints findings on stderr and fails", async () => {
	const out = await Tree.baseline().append("quest/m0/epic/one.md", "\n## Requires\n").run("check");
	expect(out.code).toBe(1);
	expect(out.stdout).toBe("");
	expect(out.stderr).toContain("quest: quest/m0/epic/one.md:7: unknown '## Requires'");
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

test("skill rejects an unknown name", async () => {
	const out = await run("skill", "nope");
	expect(out.code).toBe(2);
	expect(out.stderr).toMatch(/^error: no skill named nope \(have: afk, back, brainstorm, finish, import, /);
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

test("schema lists the commands that print JSON, and describes what one prints", async () => {
	const { code, stdout } = await run("schema");
	expect(code).toBe(0);
	const commands = stdout.trimEnd().split("\n");
	expect(commands).toEqual(expect.arrayContaining(["unblocked", "waiting", "next", "status", "pr view", "review"]));
	// Every command that takes --json is described, so none is left to a hand-kept list.
	const always = ["gate status", "gate admit --probe", "gate admit --rank", "loop"];
	expect(commands).toEqual(expect.arrayContaining(always));
	for (const command of commands) {
		const words = command.split(" ");
		if (![...always, "error"].includes(command)) expect((await run(...words, "--help")).stdout).toContain("--json");
		expect(JSON.parse((await run("schema", ...words)).stdout)).toBeObject();
	}
	expect(JSON.parse((await run("schema", "unblocked")).stdout)).toMatchObject({
		type: "array",
		items: {
			additionalProperties: false,
			properties: { path: { type: "string" }, size: { enum: ["XS", "S", "M", "L", "XL", null] } },
		},
	});
	for (const words of [["pr"], ["gate"], ["test", "--query"], ["pr", "merge"], ["bogus"], ["unblocked", "--bogus"]]) {
		const refused = await run("schema", ...words);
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

test("help groups the commands, a newcomer's before Quest's own plumbing", async () => {
	const { "Options:": _, ...groups } = helpGroups((await run("--help")).stdout);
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
	expect(last(["init", "setup", "check", "unblocked", "start", "review", "merge"])).toBeLessThan(Math.min(...plumbing));
	expect(groups["Reference:"]).toContain("help");
	expect(helpGroups((await run("pr", "--help")).stdout)["Commands:"]).toContain("help");
});

test("the install commands' help says what they print, how they exit, and where to read more", async () => {
	for (const name of ["init", "uninstall", "upgrade"]) {
		const { code, stdout } = await run(name, "--help");
		expect(code).toBe(0);
		for (const part of ["Prints ", "Exits 0 when done", "/docs/getting-started.md#"]) expect(stdout).toContain(part);
	}
});

test("schema describes the error object, and lists it", async () => {
	expect((await run("schema")).stdout).toContain("\nerror\n");
	expect(JSON.parse((await run("schema", "error")).stdout)).toMatchObject({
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
		const out = await Tree.baseline().run(...args);
		expect(out).toMatchObject({ code: 2, stdout: "" });
		expect(out.stderr.trimEnd().split("\n")).toHaveLength(1);
		expect(reported(out.stderr)).toMatchObject(usage);
	}
	const status = await Tree.baseline().run("status", "nope", "--json");
	expect(status).toMatchObject({ code: 2, stdout: "" });
	expect(reported(status.stderr)).toMatchObject(usage);

	const broken = Tree.baseline().append("quest/m0/epic/one.md", "\n## Requires\n");
	const findings = await broken.run("unblocked", "--json");
	expect(findings).toMatchObject({ code: 1, stdout: "" });
	expect(reported(findings.stderr)).toMatchObject({
		category: "domain_finding",
		code: "invalid_quest_tree",
		message: expect.stringContaining("quest/m0/epic/one.md:7: unknown '## Requires'"),
	});
	// Plain output keeps its words, and an entry given as --json <entry> asks for no JSON.
	expect((await broken.run("unblocked")).stderr).toStartWith("quest: quest/m0/epic/one.md:7: unknown '## Requires'");
	expect((await run("records", "route", "--json", "{")).stderr).toStartWith("error: ");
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

test("nothing a --json command still reads warns after its error object", async () => {
	let text = "";
	const cli = createCli(["--json"], { stdout: () => {}, stderr: (line) => (text += line) });
	cli.warn("before");
	await cli.fail(new UsageError("x"));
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
	expect(list).toBe((await run("models", "S")).stdout);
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
	for (const flags of [
		["--arm", "A", "--cohort", "x"],
		["--role", "review"],
	])
		expect((await run2("models", "S", "--pr", url, ...flags)).code).toBe(2);
});

// How `quest review`, `accept`, and `range` split their flags, exit codes, and typed output.

import { afterEach, expect } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { parseState, sessionFile } from "../src/review/state";
import { accept, FINDING, fakes, git, quest, questFrom, reviewed, setup, UNRECORDED, write } from "./review-fakes";
import { onGitHub } from "./review-shared";

const PASS = JSON.stringify({ score: 10, rationale: "Ready.", findings: [] });

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

fakes("each form of the command refuses the others' flags, and runs no reviewer", async () => {
	const s = setup();
	const accepted = ["accept", "--reason", "Fine.", "--user-asked"];
	const range = ["range", "--base", "main", "--head", "feature", "--seat", "claude/claude-opus-5-6/high"];
	for (const [args, message] of [
		// What the subcommands replaced.
		[["--accept", "Fine."], "unknown option '--accept'"],
		[["--reviewers"], "unknown option '--reviewers'"],
		[["--pr", "7"], "unknown option '--pr'"],
		[["--reason", "Fine."], "unknown option '--reason'"],
		[["--head", "main"], "unknown option '--head'"],
		[["7", "--branch", "main"], "takes no --branch"],
		[["--effort", "max"], "--effort"],

		[["accept", "--user-asked"], "--reason"],
		[["accept", "--orchestrator"], "--reason"],
		[["accept", "--reason", " ", "--user-asked"], "--reason"],
		[["accept", "--reason", "Fine."], "pass QUEST_USER_ASKED=1 quest review accept --user-asked only if they asked"],
		[["accept", "--reason", "Fine.", "--user-asked", "--orchestrator"], "cannot be used with"],
		[[...accepted, "--responses", "-"], "unknown option '--responses'"],
		[[...accepted, "--size", "S"], "unknown option '--size'"],
		[[...accepted, "--harness", "claude"], "unknown option '--harness'"],
		[["--size", "S", "--new", ...accepted], "quest review accept takes no --size, --new before it"],

		[["range", "--base", "main", "--head", "feature"], "--seat"],
		[[...range.slice(0, -1), "claude"], "--seat"],
		[[...range.slice(0, -1), "gemini/gemini-3-pro/high"], "--seat"],
		[[...range.slice(0, -1), "claude/claude-opus-5-6/max"], "--seat"],
		[[...range, "--responses", "-"], "unknown option '--responses'"],
		[[...range, "7"], "too many arguments"],
		[["--json", ...range], "quest review range takes no --json before it"],
		[["range", "--base", "none", ...range.slice(3)], "--base names no commit in this clone: none"],
	] as const) {
		const result = await quest("--root", s.repo, "review", ...args);
		expect(result.code, args.join(" ")).toBe(2);
		expect(result.stderr, args.join(" ")).toContain(message);
		expect(result.stdout).toBe("");
	}
	expect(s.calls()).toEqual([]);
});

fakes("each disposition matches its exit code, and a refusal prints no JSON", async () => {
	const s = setup();
	const pull = { number: 11, body: "" };
	const writes = onGitHub(s.repo, [pull]);
	const json = async (...args: string[]) => {
		const { code, stdout } = await quest("--root", s.repo, "review", ...args, "--json");
		return { code, ...JSON.parse(stdout) };
	};
	expect(await json()).toMatchObject({
		code: 0,
		disposition: "respond",
		recordError: null,
		record: { url: "https://github.com/acme/widget/pull/11" },
		next: expect.stringMatching(/^next respond: /),
	});

	const taken = await accept(s.repo, " Not \n a bug. ", "--json");
	expect(taken.code, taken.stderr).toBe(0);
	expect(JSON.parse(taken.stdout)).toMatchObject({ disposition: "done", accepted: "Not a bug.", recordError: null });
	expect(writes.statuses.map(({ state }) => state)).toEqual(["failure", "success"]);

	stubEnv("FAKE_REPLY", PASS);
	expect(await json("--new")).toMatchObject({ code: 0, disposition: "done", recordError: null });
	const none = await accept(s.repo, "Fine.", "--json");
	expect({ code: none.code, stdout: none.stdout }).toEqual({ code: 3, stdout: "" });
	expect(none.stderr).toContain("there is nothing to accept");

	write(s.repo, "src/lib.ts", "dirty\n");
	const dirty = await quest("--root", s.repo, "review", "--json");
	expect({ code: dirty.code, stdout: dirty.stdout }).toEqual({ code: 3, stdout: "" });
	expect(JSON.parse(dirty.stderr)).toMatchObject({
		error: {
			code: "refused",
			category: "refusal",
			message: expect.stringContaining("the checkout has uncommitted changes"),
		},
	});
});

fakes("the build a PR changes reviews it without an attestation", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const own = await questFrom([join(s.repo, "src/lib.ts")], "--root", s.repo, "review", "--json");
	expect(own.code).toBe(UNRECORDED);
	expect(JSON.parse(own.stdout)).toMatchObject({
		disposition: "unrecorded",
		record: { skipped: expect.stringContaining("the checkout it judges") },
		recordError: null,
		next: expect.stringMatching(/^next stop: nothing was recorded, since /),
	});
	expect(writes.statuses).toEqual([]);
});

fakes("a stalled review asks for the maintainer even where GitHub attests no round", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	writes.pushAccess["acme/widget"] = false;
	stubEnv("FAKE_DISPOSITION", "open");
	const responses = join(s.repo, ".tmp", "responses.md");
	write(s.repo, ".tmp/responses.md", "1. Checked.\n");
	const run = async (...args: string[]) =>
		JSON.parse((await quest("--root", s.repo, "review", "--harness", "codex", "--json", ...args)).stdout);
	expect(await run()).toMatchObject({ stalled: false, next: expect.stringContaining("takes --responses for") });
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [] }));
	await run("--responses", responses);
	expect(await run("--responses", responses)).toMatchObject({
		disposition: "unrecorded",
		stalled: true,
		next: expect.stringMatching(/^next stop: the head has no status, .*; stop iterating and ask the maintainer/),
	});
});

fakes("a round is saved before GitHub hears of it, so a run that fails to record it repeats it for free", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const dir = join(s.repo, ".git", "quest", "review");
	const saved = () =>
		readdirSync(dir)
			.filter((name) => /^[0-9a-f]+\.v2\.json$/.test(name))
			.map((name) => parseState(JSON.parse(readFileSync(join(dir, name), "utf8"))));
	const github = globalThis.fetch;
	let before: ReturnType<typeof saved> = [];
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (!new URL(input).pathname.includes("/statuses/") || init?.method !== "POST") return github(input, init);
		before = saved();
		return Response.json({}, { status: 201 });
	});
	const lost = await quest("--root", s.repo, "review", "--json");
	expect(lost.code).toBe(UNRECORDED);
	expect(JSON.parse(lost.stdout)).toMatchObject({
		disposition: "unrecorded",
		record: null,
		recordError: expect.stringContaining("without a valid numeric ID"),
		rounds: [{ reviewer: "claude" }, { reviewer: "codex" }],
		next: "next stop: the round was not recorded; fix what the error names, then review again",
	});
	expect(JSON.parse(lost.stderr)).toMatchObject({
		error: {
			code: "failed",
			partialState: "stdout has the finished round, which is saved but not recorded on the PR",
			message: expect.stringContaining("the round finished, but recording it failed"),
		},
	});
	expect(before).toMatchObject([
		{ sessions: [{ reviewer: "claude", last: { head: git(s.repo, "rev-parse", "HEAD") } }, { reviewer: "codex" }] },
	]);
	expect(before[0]!.sessions[0]).not.toHaveProperty("posted");

	stubGlobal("fetch", github);
	const calls = s.calls().length;
	const again = await quest("--root", s.repo, "review", "--json");
	expect(again.code, again.stderr).toBe(0);
	expect(JSON.parse(again.stdout)).toMatchObject({
		disposition: "done",
		rounds: [{ unchanged: true }, { unchanged: true }],
	});
	expect(reviewed(s.calls().slice(calls))).toEqual([]);
	expect(writes.statuses.map(({ state }) => state)).toEqual(["success"]);
	expect(saved()).toMatchObject([{ sessions: [{ posted: { number: 11 } }, { posted: { number: 11 } }] }]);
});

fakes("an acceptance GitHub does not attest leaves its findings open", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	const file = sessionFile(join(s.repo, ".git"), "feature");
	const saved = readFileSync(file, "utf8");
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname.includes("/statuses/") && init?.method === "POST")
			return Response.json({}, { status: 201 });
		return github(input, init);
	});
	const lost = await accept(s.repo, "Fine.", "--json");
	expect(lost.code).toBe(UNRECORDED);
	expect(JSON.parse(lost.stdout)).toMatchObject({
		disposition: "unrecorded",
		recordError: expect.stringContaining("without a valid numeric ID"),
		next: "next stop: the acceptance was not recorded; fix what the error names, then accept again",
	});
	expect(readFileSync(file, "utf8")).toBe(saved);
	stubGlobal("fetch", github);
	expect((await accept(s.repo, "Fine.")).code).toBe(0);
	expect(writes.statuses.at(-1)?.state).toBe("success");
});

fakes("an audit reads a range in a private checkout and leaves no session, ref, or status", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	const { repo } = s;
	const base = git(repo, "rev-parse", "main");
	const head = git(repo, "rev-parse", "feature");
	git(repo, "checkout", "-q", "main");
	// Neither a dirty checkout nor an unreachable origin matters to it.
	write(repo, "src/lib.ts", "dirty\n");
	git(repo, "config", "remote.origin.url", join(repo, "..", "gone.git"));
	const seat = ["--seat", "codex/gpt-6.3-astra/low"];
	const audit = ["--root", repo, "review", "range", "--base", "main", "--head", "feature", ...seat];
	const refs = git(repo, "for-each-ref");
	const found = await quest(...audit, "--json");
	expect(found.code, found.stderr).toBe(0);
	expect(JSON.parse(found.stdout)).toMatchObject({
		base,
		mergeBase: base,
		head,
		reviewer: "codex",
		model: "gpt-6.3-astra",
		effort: "low",
		findings: [{ title: FINDING.title }],
	});
	const [call] = reviewed(s.calls());
	expect(call!.cwd).not.toBe(repo);
	expect(call!.instructions).toContain("BASE-REVIEW rule");
	expect(existsSync(call!.cwd)).toBe(false);
	expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
	expect(git(repo, "for-each-ref")).toBe(refs);
	expect(readdirSync(join(repo, ".git", "quest", "review")).filter((name) => !name.startsWith("schema-"))).toEqual([]);
	expect(writes.statuses).toEqual([]);
	expect(writes.posts).toEqual([]);

	const plain = await quest(...audit);
	expect(plain.code, plain.stderr).toBe(0);
	expect(plain.stdout).toStartWith(
		`base ${base}\nmerge-base ${base}\nhead ${head}\n\nreviewer codex gpt-6.3-astra low\n`,
	);
	expect(plain.stdout).not.toContain("next ");

	stubEnv("FAKE_LOGGED_OUT", "1");
	const out = await quest(...audit);
	expect(out.code).toBe(3);
	expect(out.stderr).toContain("codex is not logged in");
});

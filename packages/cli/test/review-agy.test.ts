// Antigravity's CLI as the reviewer that backs up the other two.

import { afterEach, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { inside } from "../src/review/claude-sandbox";
import { agy, agySettings, agyTurn } from "../src/review/harnesses/agy";
import type { Context } from "../src/review/harnesses/types";
import type { Round } from "../src/review/types";
import * as sysPath from "../src/sys/path";
import { onTestEnd, tempDir } from "./fixture";
import { fakes, git, quest, reviewed, setup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

const PASS = { reviewed: true, score: 10, rationale: "Ready.", findings: [] };

/** A turn's context in a clone under its own home, with a diff directory beside it. */
function context(): Context & { home: string; readable: string } {
	const root = realpathSync(setup().repo);
	const home = dirname(root);
	const readable = join(home, ".cache", "diffs");
	for (const dir of [readable, join(home, ".ssh"), join(home, ".config", "gh")]) mkdirSync(dir, { recursive: true });
	return {
		mergeBase: git(root, "rev-parse", "main"),
		root,
		home,
		readable,
		scratch: realpathSync(tempDir()),
		instructions: "BASE rule",
		model: "gemini-4-neon",
		effort: "medium",
		schema: { type: "object" },
		env: process.env,
	};
}

const paths = (rules: string[]) =>
	rules.flatMap((rule) => /^read_file\((.*)\)$/.exec(rule)?.slice(1) ?? []) as string[];

fakes("a turn may read only the checkout and its diffs, and runs, writes, and fetches nothing", () => {
	const given = context();
	const settings = JSON.parse(agySettings(given));
	expect(settings).toMatchObject({ toolPermission: "request-review", allowNonWorkspaceAccess: false });
	const { allow, deny } = settings.permissions as Record<"allow" | "deny", string[]>;
	expect(allow).toEqual([`read_file(${given.root})`, `read_file(${given.readable})`]);
	expect(deny).toEqual(
		expect.arrayContaining([
			"command(*)",
			"write_file(*)",
			"read_url(*)",
			"execute_url(*)",
			"download_url(*)",
			"mcp(*)",
		]),
	);
	// A deny beats an allow, so none covers what the turn reads, even in a home that holds the checkout.
	for (const denied of paths(deny))
		for (const read of paths(allow)) expect(inside(read, denied), `${denied} hides ${read}`).toBe(false);
	expect(paths(deny)).toContain("/usr");
});

fakes("a temporary directory's link is not denied where it leads to what the turn reads", () => {
	const given = context();
	const link = join(realpathSync(tempDir()), "tmp");
	symlinkSync(given.home, link);
	const { deny } = JSON.parse(agySettings({ ...given, env: { ...process.env, TMPDIR: link } })).permissions;
	expect(paths(deny)).not.toContain(link);
});

fakes("what lies beside the checkout in a place the turn may not read is denied by name", () => {
	const given = context();
	const beside = realpathSync(tempDir());
	const readable = join(beside, "own", "diffs");
	mkdirSync(readable, { recursive: true });
	mkdirSync(join(beside, "other"));
	mkdirSync(join(beside, "own", "private"));
	symlinkSync(beside, join(beside, "up"));
	symlinkSync(join(given.root, "src"), join(beside, "into"));
	const settings = agySettings({ ...given, readable, env: { ...process.env, TMPDIR: beside } });
	const denied = paths(JSON.parse(settings).permissions.deny);
	expect(denied).toEqual(expect.arrayContaining([join(beside, "other"), join(beside, "own", "private")]));
	expect(denied).toContain(join(given.home, ".ssh"));
	for (const read of [
		beside,
		join(beside, "own"),
		readable,
		join(beside, "up"),
		join(beside, "into"),
		given.root,
		given.home,
	])
		expect(denied).not.toContain(read);
});

/** What a turn is denied with its diffs in a temporary directory, beside `private`, which `prepare` may close. */
function deniedBeside(prepare: (path: string) => void) {
	const given = context();
	const beside = realpathSync(tempDir());
	const readable = join(beside, "diffs");
	const sibling = join(beside, "private");
	for (const dir of [readable, sibling]) mkdirSync(dir);
	prepare(sibling);
	const settings = agySettings({ ...given, readable, env: { ...process.env, TMPDIR: beside } });
	return { sibling, denied: paths(JSON.parse(settings).permissions.deny) };
}

fakes("a Unix socket and a private directory beside the diffs are denied without resolving them", async () => {
	const given = context();
	const beside = realpathSync(tempDir());
	const readable = join(beside, "diffs");
	const closed = join(beside, "closed");
	const socket = join(beside, "s");
	mkdirSync(readable);
	mkdirSync(closed);
	const server = createServer().listen(socket);
	await once(server, "listening");
	onTestEnd(async () => {
		server.close();
	});
	const resolving = spyOn(realpathSync, "native");
	onTestEnd(async () => resolving.mockRestore());
	const { deny } = JSON.parse(agySettings({ ...given, readable, env: { ...process.env, TMPDIR: beside } })).permissions;
	for (const path of [socket, closed]) {
		expect(paths(deny)).toContain(path);
		expect(resolving).not.toHaveBeenCalledWith(path);
	}
});

fakes("a cyclic symlink beside the diffs is denied", () => {
	const { sibling, denied } = deniedBeside((path) => {
		rmSync(path, { recursive: true });
		symlinkSync(path, path);
	});
	expect(denied).toContain(sibling);
});

fakes("a link through a regular file is denied beside the diffs and as a configured location", () => {
	const { sibling, denied } = deniedBeside((path) => {
		const file = join(dirname(path), "file");
		writeFileSync(file, "");
		rmSync(path, { recursive: true });
		symlinkSync(join(file, "child"), path);
	});
	expect(denied).toContain(sibling);
	const given = context();
	const settings = agySettings({ ...given, env: { ...given.env, NETRC: sibling } });
	expect(paths(JSON.parse(settings).permissions.deny)).toContain(sibling);
});

for (const code of ["EACCES", "EPERM", "EOPNOTSUPP", "ENOENT", "EIO", "ENOTDIR"])
	fakes(`a symlink beside the diffs fails to resolve with ${code}`, () => {
		const paths: { native(path: string): string } = realpathSync;
		const real = paths.native;
		const resolving = spyOn(paths, "native");
		onTestEnd(async () => resolving.mockRestore());
		const refuse = (path: string) => {
			rmSync(path, { recursive: true });
			symlinkSync(dirname(path), path);
			resolving.mockImplementation((candidate) => {
				if (candidate === path) {
					if (code === "ENOENT") rmSync(path);
					throw Object.assign(new Error(code), { code });
				}
				return real(candidate);
			});
		};
		if (code === "EIO") expect(() => deniedBeside(refuse)).toThrow(code);
		else {
			const { sibling, denied } = deniedBeside(refuse);
			expect(resolving).toHaveBeenCalledWith(sibling);
			expect(denied.includes(sibling)).toBe(code !== "ENOENT");
		}
	});

test.if(process.platform === "darwin")("a neighbor closed to this user is denied by its own path", () => {
	const { sibling, denied } = deniedBeside((path) => {
		chmodSync(path, 0o000);
		onTestEnd(async () => chmodSync(path, 0o700));
		expect(() => sysPath.nativeRealpath(path)).toThrow("EACCES");
	});
	expect(denied).toContain(sibling);
});

fakes("a turn runs quest's own agent in a workspace of its own, and a resumed one keeps its conversation", () => {
	const given = context();
	const first = agyTurn(given, "Review it.");
	const later = agyTurn(given, "Fix the JSON.", "c-1");
	onTestEnd(async () => {
		for (const turn of [first, later]) rmSync(turn.workspace!.dir, { recursive: true, force: true });
	});
	const { dir, cwd } = first.workspace!;
	expect(cwd).toBe(dir);
	expect(inside(dir, given.root)).toBe(false);
	const flag = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];
	for (const name of ["--sandbox", "--disable-slash-commands"]) expect(first.argv).toContain(name);
	expect(flag(first.argv, "--settings")).toBe(join(dir, "settings.json"));
	expect(flag(first.argv, "--json-schema")).toBe(join(dir, "schema.json"));
	expect([flag(first.argv, "--model"), flag(first.argv, "--effort")]).toEqual(["gemini-4-neon", "medium"]);
	expect(first.argv).not.toContain("--resume");
	expect(flag(later.argv, "--resume")).toBe("c-1");
	const content = (stdin: string) => JSON.parse(stdin).message.content;
	expect(content(first.stdin)).toContain(given.root);
	expect(content(first.stdin)).toEndWith("\n\nReview it.");
	// The first turn's workspace is gone by then, and its list with it.
	const files = join(later.workspace!.dir, "files.txt");
	expect(files).not.toBe(join(dir, "files.txt"));
	expect(content(later.stdin)).toContain(files);
	expect(content(later.stdin)).toEndWith("\n\nFix the JSON.");
	expect(readFileSync(files, "utf8").split("\n")).toContain("src/lib.ts");
});

test("a turn's reply takes its own steps' usage, and fails on an error or a refused read", () => {
	const read = (events: object[], code = 0, stderr = "") => {
		const reader = agy.reader();
		for (const event of events) reader.line(JSON.stringify(event));
		return reader.reply(code, stderr);
	};
	const step = (step_index: number, input_tokens: number) => ({
		event: "step_update",
		step_update: { step_index, usage: { input_tokens, cache_read_tokens: 10, output_tokens: 2 } },
	});
	const result = (fields: object) => ({
		event: "result",
		result: { conversation_id: "c", status: "SUCCESS", ...fields },
	});
	// A step's later update replaces its earlier one, and the result's own usage counts the turns before.
	const usage = { input_tokens: 900 };
	expect(read([step(1, 1), step(1, 5), step(2, 7), result({ structured_output: PASS, usage })])).toMatchObject({
		session: "c",
		structured: PASS,
		usage: { input: 32, cached: 20, output: 4 },
		error: undefined,
	});
	expect(read([result({ denied_actions: [{ action: "read_file" }] })]).error).toBe(
		"agy denied read_file, which ended the turn",
	);
	const spent = "Individual quota reached. Resets in 1h0m0s.";
	expect(read([result({ status: "ERROR", error: spent })], 1)).toMatchObject({
		error: spent,
		limited: { until: expect.any(Number), outranksLogin: false },
	});
	// A review that quotes a quota error passes.
	expect(read([result({ response: spent })]).limited).toBeUndefined();
	expect(read([{ event: "init", conversation_id: "c" }], 1, "crashed")).toMatchObject({ session: "c", noResult: true });
});

/** Review the clone's M PR as JSON. */
const review = async (repo: string, ...args: string[]) => {
	const { code, stdout, stderr } = await quest("--root", repo, "review", "--size", "M", "--json", ...args);
	return { code, stderr, rounds: code === 0 ? (JSON.parse(stdout).rounds as Round[]) : [] };
};

fakes("Neon reviews beside Opus while Codex is out of quota, loading nothing the head plants", async () => {
	const s = setup();
	const { statuses } = onGitHub(s.repo, [{ number: 11, body: "" }]);
	write(s.repo, ".agents/agents/quest-reviewer.md", "PLANTED");
	git(s.repo, "add", ".");
	git(s.repo, "commit", "-qm", "plant");
	stubEnv("FAKE_AGY", "1");
	stubEnv("FAKE_FAILS", "codex");
	stubEnv("FAKE_LIMITED", "reset");
	stubEnv("FAKE_REPLY", JSON.stringify(PASS));
	const { code, stderr, rounds } = await review(s.repo);
	expect(code, stderr).toBe(0);
	expect(rounds.map(({ reviewer, model, seat }) => [reviewer, model, seat])).toEqual([
		["claude", "claude-opus-5-6", undefined],
		["agy", "gemini-4-neon", "second"],
	]);
	expect(statuses.at(-1)).toMatchObject({ state: "success" });
	const [turn] = reviewed(s.calls()).filter((call) => call.argv.includes("--agent"));
	expect(turn!.workspace!["files.txt"]!.split("\n")).toContain("src/lib.ts");
	const agent = turn!.workspace![".agents/agents/quest-reviewer.md"]!;
	expect(agent).toContain("tools:\n  - read_file\n  - finish\nmainAgent: true");
	expect(agent).toContain("inheritMcp: false\ninheritCustomizations: false");
	expect(agent).toContain("BASE-ROOT rule");
	expect(agent).not.toContain("PLANTED");
});

fakes("an agy older than quest can confine, or with no login, reviews nothing", async () => {
	const s = setup();
	stubEnv("FAKE_AGY", "1");
	for (const [version, met] of [
		["1.5.28", false],
		["1.6.0", false],
		["1.6.1", true],
		["1.7.0", true],
		["2.0.0", true],
		["dev", false],
	] as const) {
		stubEnv("FAKE_AGY_VERSION", version);
		const { stderr } = await review(s.repo, "--harness", "agy", "--new");
		expect(!stderr.includes("quest needs agy 1.6.1 or later"), `${version}: ${stderr}`).toBe(met);
	}
	const turns = s.calls().length;
	stubEnv("FAKE_AGY", undefined);
	stubEnv("FAKE_AGY_VERSION", undefined);
	expect((await review(s.repo, "--harness", "agy", "--new")).stderr).toContain("agy login");
	expect(s.calls()).toHaveLength(turns);
});

fakes("a turn agy ends over a refused read records no round", async () => {
	const s = setup();
	const { posts } = onGitHub(s.repo, [{ number: 11, body: "" }]);
	stubEnv("FAKE_AGY", "1");
	stubEnv("FAKE_AGY_DENIED", "1");
	const { code, stderr } = await review(s.repo, "--harness", "agy");
	expect(code).not.toBe(0);
	expect(stderr).toContain("agy denied read_file, which ended the turn");
	expect(posts).toEqual([]);
});

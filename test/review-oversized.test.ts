import { execFileSync } from "node:child_process";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import { diffLines, raiseOversized } from "../packages/cli/src/oversized";
import { tempDir } from "./fixture";
import { fakes, git, quest, setup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "./stubs";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

const lines = (count: number, tag = "line") => Array.from({ length: count }, (_, i) => `${tag} ${i}\n`).join("");

/** A repository whose main holds `base`, with a branch off it; `commit` adds a commit there and returns its change. */
function repository(base: Record<string, string>) {
	const repo = join(tempDir(), "repo");
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	write(repo, "README.md", "repo\n");
	for (const [path, text] of Object.entries(base)) write(repo, path, text);
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	const mergeBase = git(repo, "rev-parse", "HEAD");
	git(repo, "checkout", "-qb", "work");
	const commit = (files: Record<string, string>, moves: Record<string, string> = {}) => {
		for (const [from, to] of Object.entries(moves)) renameSync(join(repo, from), join(repo, to));
		for (const [path, text] of Object.entries(files)) write(repo, path, text);
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "work");
		return { mergeBase, head: git(repo, "rev-parse", "HEAD") };
	};
	return { repo, commit };
}

test("a diff within its size's limit keeps the size, and one that grows past it across commits is raised one rung", () => {
	const { repo, commit } = repository({});
	const sized = { size: "S" as const, from: "quest/m0/a.md" };
	const first = commit({ "src/a.ts": lines(200) });
	expect(diffLines(repo, first)).toEqual({ lines: 200, excluded: [] });
	expect(raiseOversized(repo, sized, first)).toBe(sized);
	// Exactly at the limit still fits.
	const second = commit({ "src/b.ts": lines(100) });
	expect(raiseOversized(repo, sized, second)).toBe(sized);
	const third = commit({ "src/b.ts": lines(101) });
	expect(raiseOversized(repo, sized, third)).toEqual({
		size: "M",
		from: "quest/m0/a.md raised from S (301 changed lines over S's 300)",
	});
	// XS shares S's limit, M has its own, and L has none.
	expect(raiseOversized(repo, { size: "XS", from: "default" }, third).size).toBe("S");
	expect(raiseOversized(repo, { size: "M", from: "default" }, third).size).toBe("M");
	const big = commit({ "src/c.ts": lines(600) });
	expect(raiseOversized(repo, { size: "M", from: "default" }, big).size).toBe("L");
	expect(raiseOversized(repo, { size: "L", from: "default" }, big).size).toBe("L");
});

test("lockfiles and files the merge base marks generated never count, while the head cannot mark its own", () => {
	const { repo, commit } = repository({ ".gitattributes": "gen/** linguist-generated\n" });
	const change = commit({
		"bun.lock": lines(1000),
		"nested/Cargo.lock": lines(1000),
		"gen/api.ts": lines(1000),
		"src/a.ts": lines(10),
		"logo.png": "\0binary\0".repeat(100),
	});
	expect(diffLines(repo, change)).toEqual({
		lines: 10,
		excluded: ["bun.lock", "gen/api.ts", "logo.png", "nested/Cargo.lock"],
	});
	expect(raiseOversized(repo, { size: "S", from: "default" }, change).size).toBe("S");
	// An attribute the change adds is not the merge base's, so its lines count.
	const marked = commit({
		".gitattributes": "gen/** linguist-generated\nsrc/** linguist-generated\n",
		"src/b.ts": lines(400),
	});
	expect(diffLines(repo, marked).lines).toBe(411);
	expect(raiseOversized(repo, { size: "S", from: "default" }, marked)).toEqual({
		size: "M",
		from: `default raised from S (411 changed lines over S's 300, excluding "bun.lock", "gen/api.ts", "logo.png" and 1 more)`,
	});
});

test("a renamed file counts only its edits", () => {
	const { repo, commit } = repository({ "src/old.ts": lines(1000) });
	const change = commit({ "src/new.ts": `${lines(1000)}one more\n` }, { "src/old.ts": "src/new.ts" });
	expect(diffLines(repo, change)).toEqual({ lines: 1, excluded: [] });
});

test("a path with a tab or newline keeps its whole name, and the report quotes it", () => {
	const { repo } = repository({ ".gitattributes": "gen/** linguist-generated\n" });
	const blob = (text: string) =>
		execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"], { input: text, encoding: "utf8" }).trim();
	// Through the index, since Windows names no file with a tab or newline, and Git for Windows refuses one by default.
	git(
		repo,
		"-c",
		"core.protectNTFS=false",
		"update-index",
		"--add",
		"--cacheinfo",
		`100644,${blob(lines(400))},src/a\tb.ts`,
	);
	git(
		repo,
		"-c",
		"core.protectNTFS=false",
		"update-index",
		"--add",
		"--cacheinfo",
		`100644,${blob(lines(10))},\tlead.ts`,
	);
	git(
		repo,
		"-c",
		"core.protectNTFS=false",
		"update-index",
		"--add",
		"--cacheinfo",
		`100644,${blob(lines(1000))},gen/a\nnext decide`,
	);
	git(repo, "commit", "-qm", "work");
	const change = { mergeBase: git(repo, "rev-parse", "main"), head: git(repo, "rev-parse", "HEAD") };
	expect(diffLines(repo, change)).toEqual({ lines: 410, excluded: ["gen/a\nnext decide"] });
	expect(raiseOversized(repo, { size: "S", from: "default" }, change).from).toBe(
		`default raised from S (410 changed lines over S's 300, excluding "gen/a\\nnext decide")`,
	);
});

fakes("an oversized diff raises the review one size, and excluding it never lowers a path's high risk", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "Ordinary." }));
	write(s.repo, "src/big.ts", lines(400));
	git(s.repo, "add", ".");
	git(s.repo, "commit", "-qm", "grow");
	const raised = await quest("--root", s.repo, "review", "--size", "S");
	expect(raised.code, raised.stderr).toBe(0);
	expect(raised.stdout).toMatch(/^size M --size raised from S \(402 changed lines over S's 300\)\n[^]*\nlevel M\n/);

	// A workflow the base marks generated adds no lines, yet its path still holds the change high.
	const t = setup();
	onGitHub(t.repo, [{ number: 8, body: "" }]);
	git(t.repo, "checkout", "-q", "main");
	write(t.repo, ".gitattributes", ".github/workflows/** linguist-generated\n");
	git(t.repo, "add", ".");
	git(t.repo, "commit", "-qm", "attributes");
	git(t.repo, "push", "-q", "origin", "main");
	git(t.repo, "checkout", "-q", "feature");
	git(t.repo, "rebase", "-q", "main");
	write(t.repo, ".github/workflows/ci.yml", lines(1000));
	git(t.repo, "add", ".");
	git(t.repo, "commit", "-qm", "workflow");
	const high = await quest("--root", t.repo, "review", "--size", "S");
	expect(high.code, high.stderr).toBe(0);
	expect(high.stdout).toMatch(/^size S --size\n[^]*\nrisk high [^]*\nlevel M\n/);
});

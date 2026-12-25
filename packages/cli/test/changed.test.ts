// quest changed: resolving the base a change is diffed against, and printing the paths changed since.

import { beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";

import { resolveBase } from "../src/ci/changed";
import { git } from "../src/sys/git";
import { configure, initRepository, run, tempDir } from "./fixture";

// The stub gh is a shell script.
const posix = process.platform !== "win32";

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

// The suite may itself run in a landing or a PR's job.
beforeEach(() => {
	for (const name of ["QUEST_LAND_BASE", "GITHUB_BASE_REF"]) stubEnv(name, undefined);
});

function write(dir: string, files: Record<string, string>): void {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
}

function commit(dir: string, files: Record<string, string>): string {
	write(dir, files);
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "-q", "--allow-empty", "-m", "commit"]);
	return git(dir, ["rev-parse", "HEAD"]);
}

/** A repository on branch `topic` with one commit, which each of origin's `branches` is at. */
function repository(branches: string[] = ["main"], files: Record<string, string> = {}): string {
	const dir = initRepository(tempDir());
	commit(dir, { "kept.txt": "kept", ...files });
	git(dir, ["remote", "add", "origin", dir]);
	for (const branch of branches) git(dir, ["update-ref", `refs/remotes/origin/${branch}`, "HEAD"]);
	git(dir, ["switch", "-q", "-c", "topic", "--no-track"]);
	return dir;
}

/** A PATH whose `gh` logs its arguments, then runs `body`. */
function stubGh(body: string): { PATH: string; log: () => string[] } {
	const bin = tempDir();
	const log = join(bin, "log");
	writeFileSync(log, "");
	writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$GH_PROMPT_DISABLED $*" >> ${quote(log)}\n${body}\n`, {
		mode: 0o755,
	});
	return {
		PATH: `${bin}:${process.env.PATH}`,
		log: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
	};
}

/** A `gh` finding `pulls`, keyed by the head branch it is asked for. */
const ghFinding = (pulls: Record<string, { baseRefName: string; isCrossRepository: boolean }[]>) =>
	stubGh(
		`case "$6" in\n${Object.entries(pulls)
			.map(([head, found]) => `${head}) echo ${quote(JSON.stringify(found))} ;;`)
			.join("\n")}\n*) echo '[]' ;;\nesac`,
	);

const own = (baseRefName: string) => ({ baseRefName, isCrossRepository: false });
const asking = (head: string) => `1 pr list --state open --head ${head} --json baseRefName,isCrossRepository`;

/** Resolve with a PR lookup, returning the base and what it warned. */
function online(dir: string, env: NodeJS.ProcessEnv, timeout?: number): { base: string; warnings: string[] } {
	const warnings: string[] = [];
	const warn = (line: string) => void warnings.push(line);
	const base = resolveBase(dir, undefined, env, { merge: () => "trunk", lookupPr: true, timeout, warn });
	return { base, warnings };
}

test.if(posix)("each source of the base wins over those after it", () => {
	const dir = repository(["main", "stable"]);
	git(dir, ["branch", "-q", "--set-upstream-to=origin/stable"]);
	const gh = ghFinding({ topic: [own("parent")] });
	const env = { PATH: gh.PATH, QUEST_LAND_BASE: "landed", GITHUB_BASE_REF: "pulled" };
	const options = { merge: () => "trunk", lookupPr: true };
	expect(resolveBase(dir, "given", env, options)).toBe("given");
	expect(resolveBase(dir, "", env, options)).toBe("landed");
	expect(resolveBase(dir, undefined, { ...env, QUEST_LAND_BASE: "" }, options)).toBe("origin/pulled");
	expect(gh.log()).toEqual([]);
	const neither = { PATH: gh.PATH, QUEST_LAND_BASE: "", GITHUB_BASE_REF: "" };
	expect(resolveBase(dir, undefined, neither, options)).toBe("origin/parent");
	expect(gh.log()).toEqual([asking("topic")]);
	expect(resolveBase(dir, undefined, neither, { ...options, lookupPr: false })).toBe("origin/stable");
	expect(gh.log()).toHaveLength(1);
	git(dir, ["branch", "-q", "--unset-upstream"]);
	expect(resolveBase(dir, undefined, neither, { ...options, lookupPr: false })).toBe("origin/trunk");
});

test("an upstream is the base only when it names main, stable, or release, whatever its remote", () => {
	const dir = repository(["main", "stable", "release", "feature"]);
	git(dir, ["update-ref", "refs/remotes/fork/main", "HEAD"]);
	configure(dir, { "remote.fork.url": dir, "remote.fork.fetch": "+refs/heads/*:refs/remotes/fork/*" });
	const options = { merge: () => "trunk", lookupPr: false };
	for (const upstream of ["origin/main", "origin/stable", "origin/release", "fork/main", "main"]) {
		git(dir, ["branch", "-q", `--set-upstream-to=${upstream}`]);
		expect(resolveBase(dir, undefined, {}, options)).toBe(upstream);
	}
	git(dir, ["branch", "-q", "--set-upstream-to=origin/feature"]);
	expect(resolveBase(dir, undefined, {}, options)).toBe("origin/trunk");
	git(dir, ["switch", "-q", "--detach"]);
	expect(resolveBase(dir, undefined, {}, { ...options, lookupPr: true })).toBe("origin/trunk");
});

test.if(posix)("the PR lookup tries the branch, then the PR head it tracks", () => {
	const dir = repository(["main", "head", "parent"]);
	git(dir, ["branch", "-q", "--set-upstream-to=origin/head"]);
	const tracked = ghFinding({ head: [own("stable")] });
	expect(online(dir, { PATH: tracked.PATH }).base).toBe("origin/stable");
	expect(tracked.log()).toEqual([asking("topic"), asking("head")]);

	// Someone else's fork may have a branch of the same name.
	const fork = ghFinding({ topic: [{ baseRefName: "stable", isCrossRepository: true }, own("release")] });
	expect(online(dir, { PATH: fork.PATH }).base).toBe("origin/release");

	// A base the branch tracks is that upstream, which another remote may hold.
	git(dir, ["update-ref", "refs/remotes/fork/parent", "HEAD"]);
	configure(dir, { "remote.fork.url": dir, "remote.fork.fetch": "+refs/heads/*:refs/remotes/fork/*" });
	git(dir, ["branch", "-q", "--set-upstream-to=fork/parent"]);
	expect(online(dir, { PATH: ghFinding({ topic: [own("parent")] }).PATH }).base).toBe("fork/parent");

	// A long-lived branch's own PR, such as a promotion, is not this branch's.
	git(dir, ["branch", "-q", "--set-upstream-to=origin/main"]);
	const main = ghFinding({ main: [own("stable")] });
	expect(online(dir, { PATH: main.PATH })).toEqual({ base: "origin/main", warnings: [] });
	expect(main.log()).toEqual([asking("topic")]);
	git(dir, ["switch", "-q", "main"]);
	git(dir, ["branch", "-q", "--set-upstream-to=origin/main"]);
	expect(online(dir, { PATH: main.PATH }).base).toBe("origin/main");
	expect(main.log()).toHaveLength(1);
});

test.if(posix)("a gh that fails, hangs, or is missing leaves the base offline's", () => {
	const dir = repository(["main", "head"]);
	git(dir, ["branch", "-q", "--set-upstream-to=origin/head"]);
	const failed = stubGh("echo 'not logged in' >&2; exit 4");
	expect(online(dir, { PATH: failed.PATH })).toEqual({
		base: "origin/trunk",
		warnings: ["cannot look up an open PR's base, so resolving it offline: not logged in"],
	});
	expect(failed.log()).toHaveLength(1);

	// Never exits on its own, so only the lookup's timeout ends it.
	const hung = online(dir, { PATH: stubGh("exec tail -f /dev/null").PATH }, 50);
	expect(hung.base).toBe("origin/trunk");
	expect(hung.warnings).toHaveLength(1);

	expect(online(dir, { PATH: tempDir() })).toEqual({ base: "origin/trunk", warnings: [] });
});

test("the command prints changed paths, its base, or the merge base", async () => {
	const dir = repository(["main"], { "old.txt": "moved\n", "gone.txt": "gone", ".gitignore": "ignored\n" });
	const root = git(dir, ["rev-parse", "HEAD"]);
	const quest = (...args: string[]) => run("--root", dir, "changed", "--offline", ...args);
	expect(await quest()).toEqual({
		code: 0,
		stdout: "",
		stderr: `quest: base origin/main (${root.slice(0, 12)}), 0 changed paths\n`,
	});
	const second = commit(dir, { "committed.txt": "1" });
	renameSync(join(dir, "old.txt"), join(dir, "new.txt"));
	git(dir, ["add", "-A"]);
	rmSync(join(dir, "gone.txt"));
	write(dir, { "sub/a b é.txt": "untracked", ignored: "ignored", "committed.txt": "2" });

	const since = ["gone.txt", "new.txt", "old.txt", "sub/a b é.txt"];
	const paths = ["committed.txt", ...since];
	expect((await quest()).stdout).toBe(paths.map((path) => `${path}\n`).join(""));
	expect((await quest("-z")).stdout).toBe(paths.map((path) => `${path}\0`).join(""));
	// From a subdirectory too, still relative to the root.
	expect((await run("--root", join(dir, "sub"), "changed", "--offline", "--null")).stdout).toBe(
		(await quest("-z")).stdout,
	);

	expect(await quest("--base")).toEqual({ code: 0, stdout: "origin/main\n", stderr: "" });
	expect((await quest("--base", "nowhere")).stdout).toBe("nowhere\n");
	expect(await quest("--merge-base")).toEqual({ code: 0, stdout: `${root}\n`, stderr: "" });
	expect((await quest("--merge-base", "HEAD")).stdout).toBe(`${second}\n`);
	for (const pair of [
		["--base", "--merge-base"],
		["--base", "-z"],
		["--merge-base", "-z"],
	])
		expect((await quest(...pair)).code).toBe(2);
});

test("the command falls back to quest.toml's merge branch, and reads it only then", async () => {
	const dir = repository(["main", "trunk"], { "quest.toml": '[repo]\nmerge = "trunk"\n' });
	const base = (...args: string[]) => run("--root", dir, "changed", "--offline", "--base", ...args);
	expect((await base()).stdout).toBe("origin/trunk\n");
	write(dir, { "quest.toml": "[repo\n" });
	expect((await base()).code).toBe(1);
	expect((await base("origin/main")).stdout).toBe("origin/main\n");
	rmSync(join(dir, "quest.toml"));
	expect((await base()).stdout).toBe("origin/main\n");
});

test.if(posix)("the command looks up the PR unless --offline", async () => {
	const dir = repository();
	const gh = ghFinding({ topic: [own("parent")] });
	stubEnv("PATH", gh.PATH);
	expect((await run("--root", dir, "changed", "--base")).stdout).toBe("origin/parent\n");
	expect((await run("--root", dir, "changed", "--base", "--offline")).stdout).toBe("origin/main\n");
	expect(gh.log()).toHaveLength(1);
});

test("a base sharing no history, or that does not exist, fails", async () => {
	const dir = repository();
	git(dir, ["switch", "-q", "--orphan", "unrelated"]);
	commit(dir, { other: "1" });
	for (const args of [[], ["--merge-base"], ["nowhere"]]) {
		const { code, stdout, stderr } = await run("--root", dir, "changed", "--offline", ...args);
		expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
		expect(stderr).toContain("cannot find the merge base of ");
	}
});

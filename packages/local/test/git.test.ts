// The one Git runner: which environment, hooks, and failures each option gives.

import { afterEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { discoveryEnv, GitError, git } from "../src/sys/git";
import { initRepository } from "./repository";

afterEach(unstubAllEnvs);

/** A repository with one commit whose post-commit hook leaves a tag named `hooked`. */
function hooked(): string {
	const root = tempDir();
	initRepository(root);
	const hook = join(root, ".git", "hooks", "post-commit");
	writeFileSync(hook, "#!/bin/sh\ngit tag -f hooked\n");
	chmodSync(hook, 0o755);
	return root;
}

const AUTHOR = {
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@t",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@t",
};

test.each([
	["by default", {}, "hooked"],
	["without hooks", { hooks: false }, ""],
	["trusted", { trusted: true }, ""],
	["trusted, even asking for hooks", { trusted: true, hooks: true }, ""],
])("a commit %s runs the repository's hook as told", (_, options, tag) => {
	const root = hooked();
	git(root, ["commit", "-q", "--allow-empty", "-m", "one"], { env: AUTHOR, ...options });
	expect(git(root, ["tag"])).toBe(tag);
});

test("trusted work reads no global configuration and none of the caller's variables but its own", () => {
	const root = tempDir();
	initRepository(root);
	const global = join(tempDir(), "gitconfig");
	writeFileSync(global, "[quest]\n\tprobe = global\n");
	stubEnv("GIT_CONFIG_GLOBAL", global);
	const probe = ["config", "--get", "quest.probe"];
	expect(git(root, probe)).toBe("global");
	expect(git(root, probe, { trusted: true })).toBe("");
	const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "quest.probe", GIT_CONFIG_VALUE_0: "given" };
	expect(git(root, probe, { trusted: true, env })).toBe("given");
	// A sandbox's environment replaces the caller's rather than joining it.
	const { GIT_CONFIG_GLOBAL: _, ...base } = discoveryEnv();
	expect(git(root, probe, { base: { ...base, GIT_CONFIG_GLOBAL: "/dev/null" } })).toBe("");
	stubEnv("GIT_CONFIG_COUNT", "1");
	stubEnv("GIT_CONFIG_KEY_0", "quest.probe");
	stubEnv("GIT_CONFIG_VALUE_0", "leaked");
	expect(git(root, probe)).toBe("leaked");
	expect(git(root, probe, { base })).toBe("");
});

test("a failure throws with what Git printed, or is returned when allowed", () => {
	const root = tempDir();
	initRepository(root);
	const missing = ["rev-parse", "--verify", "nope"];
	expect(() => git(root, missing)).toThrow(GitError);
	expect(git(root, missing, { allowFailure: true })).toMatchObject({ status: 128, stdout: "" });
	expect(git(root, ["hash-object", "--stdin"], { input: "", allowFailure: true })).toEqual({
		status: 0,
		stdout: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391\n",
		stderr: "",
	});
	// Only a lookup may match nothing; a refused write fails.
	expect(() => git(root, ["config", "invalid", "x"])).toThrow(GitError);
});

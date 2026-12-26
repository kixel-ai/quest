import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { repository } from "@kixel-ai/quest-cli/test/quest-repository";
import { commit, git } from "@kixel-ai/quest-core/test/git-history";
import { GenerateRefusal, type Generation, generatedBy, generation, regenerate } from "../src/land-generated";
import { questOnPath } from "./land-shared";

questOnPath();

const MANIFEST = (command: string) =>
	`[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", ${JSON.stringify(command)}]\n`;
/** Regenerates `nix/hash` from `lock`, as a Nix hash follows its lockfile, and leaves a stray file the pass never commits. */
const REGENERATE = "mkdir -p nix && cat lock > nix/hash && echo stray > stray.txt";

/**
 * A base declaring `nix` generated from `lock`, and a PR branched before the base moved: with `conflict`, both edit the
 * generated `nix/hash`; with `code`, both also edit `code.txt`, which is not generated.
 */
function history({ conflict = true, code = false } = {}) {
	const root = repository();
	commit(root, { "quest.toml": MANIFEST(REGENERATE), lock: "1\n", "nix/hash": "1\n", "code.txt": "one\n" });
	git(root, "switch", "-q", "-c", "pr");
	const head = commit(root, {
		lock: "2\n",
		...(conflict ? { "nix/hash": "2\n" } : {}),
		...(code ? { "code.txt": "pr\n" } : {}),
		// The PR's own command never runs: only the base's manifest counts.
		"quest.toml": MANIFEST("touch pwned"),
	});
	git(root, "switch", "-q", "main");
	const base = commit(root, {
		"nix/hash": "base\n",
		"other.txt": "base\n",
		...(code ? { "code.txt": "base\n" } : {}),
	});
	return { root, head, base };
}

describe("generation", () => {
	test("merges the base, taking its side of a conflict only in declared paths, with the base's command", () => {
		const { root, head, base } = history();
		const pass = generation(root, head, base) as Generation;
		expect(pass.generated).toEqual({ paths: ["nix"], command: ["sh", "-c", REGENERATE], onFailureUnits: [] });
		expect(pass.parents).toEqual([head, base]);
		expect(git(root, "rev-parse", `${pass.merge}^1`, `${pass.merge}^2`).split("\n")).toEqual([head, base]);
		expect(git(root, "show", `${pass.merge}:nix/hash`)).toBe("base");
		expect(git(root, "show", `${pass.merge}:lock`)).toBe("2");
		expect(git(root, "show", `${pass.merge}:other.txt`)).toBe("base");
	});

	test("leaves a conflict outside the declared paths, or a gitlink in them, unresolved", () => {
		const { root, head, base } = history({ code: true });
		expect(generation(root, head, base)).toEqual({
			not: "the merge conflicts at code.txt, which [land.generated] does not cover",
		});

		const linked = history({ conflict: false });
		const gitlink = (sha: string) => {
			git(linked.root, "update-index", "--add", "--cacheinfo", `160000,${sha},nix/sub`);
			git(linked.root, "commit", "-qm", "gitlink");
			return git(linked.root, "rev-parse", "HEAD");
		};
		git(linked.root, "switch", "-q", "pr");
		const pr = gitlink("a".repeat(40));
		git(linked.root, "switch", "-q", "main");
		const main = gitlink("b".repeat(40));
		expect(generation(linked.root, pr, main)).toEqual({
			not: "the merge conflicts at nix/sub, which [land.generated] does not cover",
		});
	});

	test("regenerates on the head itself when it already holds the base, and needs the base to declare one", () => {
		const { root, head, base } = history({ conflict: false });
		git(root, "switch", "-q", "pr");
		const merged = commit(root, {});
		git(root, "merge", "-q", "--no-edit", base);
		const holding = git(root, "rev-parse", "HEAD");
		expect(generation(root, holding, base)).toMatchObject({ merge: holding, parents: [holding] });
		expect(merged).not.toBe(holding);
		// The PR's own [land.generated] counts for nothing when the base declares none.
		git(root, "switch", "-q", "main");
		const bare = commit(root, { "quest.toml": null });
		expect(generation(root, head, bare)).toEqual({ not: `${bare} declares no [land.generated]` });
	});

	test("reads a base manifest that includes another at the same commit", () => {
		const { root } = history();
		const manifest = `[repo]\ninclude = ["ci/quest.toml"]\n${MANIFEST(REGENERATE)}[tests.a]\ntier = "pr"\nrun = "a"\nafter = ["b"]\n`;
		commit(root, { "quest.toml": manifest, "ci/quest.toml": '[setup.b]\nrun = "b"\n' });
		git(root, "switch", "-q", "-c", "later");
		const head = commit(root, { lock: "3\n" });
		git(root, "switch", "-q", "main");
		const base = commit(root, { "other.txt": "moved\n" });
		expect(generation(root, head, base)).toMatchObject({ parents: expect.arrayContaining([base]) });
		const missing = commit(root, { "ci/quest.toml": null });
		expect(() => generation(root, head, missing)).toThrow("ci/quest.toml: there is no such file");
	});

	test("fails loud on a base whose manifest is invalid", () => {
		const { root, head } = history();
		const broken = commit(root, { "quest.toml": "[land.generated]\npaths = []\n" });
		expect(() => generation(root, head, broken)).toThrow(`quest.toml at ${broken} is invalid`);
	});
});
describe("a generator sandbox", () => {
	const sandbox = () => {
		const path = join(tempDir(), "sandbox");
		writeFileSync(path, '#!/bin/sh\nset -eu\ntest -z "$' + '{QUEST_LAND_KEY:-}"\nexec "$@"\n', { mode: 0o755 });
		return path;
	};
	test("only publishes declared output on trusted parents, ignoring the generator's Git metadata", async () => {
		const { root, head, base } = history();
		const state = tempDir();
		const pass = generation(root, head, base) as Generation;
		pass.generated.command[2] += " && echo tampered > code.txt && git add code.txt && echo broken > .git/config";
		const sha = (await regenerate(root, state, 1, pass, sandbox(), true))!;
		expect(git(root, "rev-parse", `${sha}^1`, `${sha}^2`).split("\n")).toEqual([head, base]);
		expect(git(root, "show", `${sha}:code.txt`)).toBe("one");
		expect(git(root, "show", `${sha}:nix/hash`)).toBe("2");
		expect(git(root, "ls-tree", "-r", "--name-only", sha)).not.toContain("stray.txt");
		expect(generatedBy(state, 1, sha)).toEqual({ kind: "generated", parents: [head, base], earlier: [] });
		expect(generatedBy(state, 1, head)).toBeUndefined();
	});
	test("refuses a symlink the generator writes, new or over a file", async () => {
		const { root, head, base } = history();
		const pass = generation(root, head, base) as Generation;
		for (const path of ["nix/link", "nix/hash"]) {
			pass.generated.command = ["sh", "-c", `ln -sf /etc/passwd ${path}`];
			const run = regenerate(root, tempDir(), 1, pass, sandbox(), true);
			await expect(run).rejects.toBeInstanceOf(GenerateRefusal);
			await expect(run).rejects.toThrow(`unexpected generated change at ${path}`);
		}
	});
	test("only a conflict justifies publishing unchanged output, and a failed command never publishes", async () => {
		const { root, head, base } = history();
		const pass = generation(root, head, base) as Generation;
		const run = (conflict: boolean) => regenerate(root, tempDir(), 1, pass, sandbox(), conflict);
		pass.generated.command = ["sh", "-c", 'test "$1" = ""', "sh", ""];
		expect(await run(false)).toBeUndefined();
		expect(await run(true)).toBeString();
		pass.generated.command = ["sh", "-c", "exit 3"];
		await expect(run(true)).rejects.toThrow("[land.generated] exited 3");
		pass.generated.command = ["sh", "-c", "kill -TERM $$"];
		await expect(run(true)).rejects.toThrow("[land.generated] exited SIGTERM");
	});
	test("uploads a bounded checkout of a repository whose history is over the sandbox's limit", async () => {
		const root = repository();
		commit(root, { blob: randomBytes(1 << 20).toString("base64") });
		commit(root, { blob: null, "quest.toml": MANIFEST(REGENERATE), lock: "1\n", "nix/hash": "1\n" });
		const fork = commit(root, { lock: "2\n" });
		git(root, "switch", "-q", "-c", "pr");
		commit(root, { "pr.txt": "1\n" });
		const head = commit(root, { lock: "3\n", "nix/hash": "3\n" });
		git(root, "switch", "-q", "main");
		commit(root, { "other.txt": "1\n" });
		const base = commit(root, { "nix/hash": "base\n" });
		const pass = generation(root, head, base) as Generation;
		// What a generator reads to keep a pull request's own choice: both sides and their fork. The history is whole.
		pass.generated.command[2] = [
			"set -e",
			`test "$(git log -1 --format=%P)" = "${head} ${base}"`,
			`test "$(git merge-base HEAD^1 HEAD^2)" = ${fork}`,
			`test "$(git show ${fork}:lock) $(git show HEAD^1:lock) $(git show HEAD^2:lock)" = "2 3 2"`,
			`test "$(git rev-list --count HEAD)" = ${git(root, "rev-list", "--count", pass.merge)}`,
			"git reset -q --hard",
			'test -z "$(git status --porcelain)"',
			"cat lock > nix/hash",
		].join("\n");
		// The host's client refuses a `.git` whose tar is over its limit before it starts a sandbox.
		const limited = join(tempDir(), "limited");
		writeFileSync(
			limited,
			'#!/bin/sh\n[ "$(tar -cf - .git | wc -c)" -le 524288 ] || { echo "upload exceeds 512 KiB" >&2; exit 1; }\nexec "$@"\n',
			{ mode: 0o755 },
		);
		const sha = (await regenerate(root, tempDir(), 1, pass, limited, true))!;
		expect(git(root, "show", `${sha}:nix/hash`)).toBe("3");
	});
	test("a refusal keeps the end of both streams, and the command cannot flood out the sandbox's own", async () => {
		const { root, head, base } = history();
		const pass = generation(root, head, base) as Generation;
		pass.generated.command = ["sh", "-c", "yes noise | head -n 200000; echo last line; exit 3"];
		const refusing = join(tempDir(), "refusing");
		writeFileSync(refusing, '#!/bin/sh\necho "quest land check: refused" >&2\nexec "$@"\n', { mode: 0o755 });
		const error = await regenerate(root, tempDir(), 1, pass, refusing, true).catch((error: unknown) => error);
		expect(error).toBeInstanceOf(GenerateRefusal);
		const { output } = error as GenerateRefusal;
		expect(output).toEndWith("noise\nlast line\nquest land check: refused");
		expect(output.length).toBeLessThan(4_100);
	});
});

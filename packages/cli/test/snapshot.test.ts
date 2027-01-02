import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { check, formatFinding } from "@kixel-ai/quest-core/rules";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { blobCache, checkout, committedSources, parseCommitted, snapshot, TREE_CACHE_LIMIT } from "../src/quest/tree";
import { configure, GIT_SETTINGS, initRepository, REFERENCE_WARNING, run, Tree, tempDir, template } from "./fixture";

function git(root: string, ...args: string[]): string {
	return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
}

function commit(root: string): string {
	git(root, "add", ".");
	git(root, "commit", "-q", "-m", "fixture");
	return git(root, "rev-parse", "HEAD");
}

/**
 * A dependency repository, and the baseline tree with it as an initialized
 * submodule linked from a quest. The submodule's origin is the template's own
 * dependency, so commits there go to the per-test `dependency` instead.
 */
const fixtures = template((dir) => {
	const dependency = initRepository(join(dir, "dependency"));
	writeFileSync(join(dependency, "README.md"), "# Dependency\n");
	const pin = commit(dependency);
	const tree = join(dir, "tree");
	Tree.baseline()
		.append(
			"quest/m0/epic/one.md",
			"\n## Plan\n\n- [Dependency](../../../dependency/README.md) - the committed source\n",
		)
		.copy(tree);
	initRepository(tree);
	git(tree, "-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "dependency");
	configure(join(tree, ".git", "modules", "dependency"), GIT_SETTINGS);
	const head = commit(tree);
	writeFileSync(join(dir, "commits.json"), JSON.stringify({ head, pin }));
});

function fixture() {
	const dir = fixtures();
	const { head, pin } = JSON.parse(readFileSync(join(dir, "commits.json"), "utf8")) as { head: string; pin: string };
	const tree = new Tree(join(dir, "tree"));
	return { tree, head, pin, dependency: join(dir, "dependency"), module: join(tree.path, "dependency") };
}

/** A note callback that records what it is called with. */
function notes(): { note: (message: string) => void; seen: string[] } {
	const seen: string[] = [];
	return { note: (message) => seen.push(message), seen };
}

const LINK = "quest/m0/epic/one.md:11: link does not resolve: ../../../dependency/missing.md";
const SKIPPED = "skipped links into submodule dependency: no local git directory holds its pinned commit";

describe("committed submodule links", () => {
	test("resolves a link to the submodule root", () => {
		const { tree } = fixture();
		tree.append("quest/m0/epic/one.md", "\nSee the [dependency](/dependency).\n");
		const at = snapshot(tree.path, commit(tree.path), () => {});
		expect(check(at.docs, at.exists)).toEqual([]);
	});

	test("snapshot validation resolves links inside an initialized gitlink", () => {
		const { tree, head } = fixture();
		tree.accepts();
		const { note, seen } = notes();
		const at = snapshot(tree.path, head, note);
		expect(check(at.docs, at.exists).map(formatFinding)).toEqual([]);
		expect(at.exists("dependency")).toBe(true);
		expect(at.exists("dependency/missing.md")).toBe(false);
		tree.append("quest/m0/epic/one.md", "\nMissing [source](../../../dependency/missing.md).\n");
		const missing = snapshot(tree.path, commit(tree.path), note);
		expect(check(missing.docs, missing.exists).map(formatFinding)).toEqual([LINK]);
		expect(seen).toEqual([]);
	});

	test("batch link probing keeps present, missing, and repository-root targets distinct", () => {
		const { tree } = fixture();
		tree.append(
			"quest/m0/epic/one.md",
			"\n[Root](/) [Present](/dependency/README.md) [Missing](/does-not-exist.md).\n",
		);
		const at = snapshot(tree.path, commit(tree.path), () => {});
		expect(at.exists("")).toBe(true);
		expect(at.exists("dependency/README.md")).toBe(true);
		expect(at.exists("does-not-exist.md")).toBe(false);
		expect(check(at.docs, at.exists).map(formatFinding)).toEqual([
			"quest/m0/epic/one.md:11: link does not resolve: /does-not-exist.md",
		]);
	});

	test("reuses a parsed regular blob by object ID", () => {
		const source = {
			path: "quest/m0/epic/one.md",
			mode: "100644",
			oid: "cache-fixture",
			text: "# [S] One\n\n## Goal\n\nWork.\n",
		};
		expect(parseCommitted(source)).toBe(parseCommitted(source));
	});

	test("uses the snapshot's pin rather than a different or dirty checkout", () => {
		const { tree, head, module } = fixture();
		rmSync(join(module, "README.md"));
		writeFileSync(join(module, "later.md"), "# Later\n");
		commit(module);
		writeFileSync(join(module, "dirty.md"), "# Local only\n");
		const at = snapshot(tree.path, head, () => {});
		expect(at.exists("dependency/README.md")).toBe(true);
		expect(at.exists("dependency/later.md")).toBe(false);
		expect(at.exists("dependency/dirty.md")).toBe(false);
		expect(check(at.docs, at.exists)).toEqual([]);
	});

	test("resolves nested gitlinks without importing their quests", () => {
		const { tree, module } = fixture();
		const nested = initRepository();
		mkdirSync(join(nested, "quest"));
		writeFileSync(join(nested, "quest", "README.md"), "not a valid quest\n");
		writeFileSync(join(nested, "README.md"), "# Nested\n");
		commit(nested);
		git(module, "-c", "protocol.file.allow=always", "submodule", "add", "-q", nested, "nested");
		commit(module);
		const head = commit(tree.path);
		const at = snapshot(tree.path, head, () => {});
		expect(at.exists("dependency/nested/README.md")).toBe(true);
		expect(at.exists("dependency/nested/missing.md")).toBe(false);
		expect(check(at.docs, at.exists)).toEqual([]);
	});

	test("reads a deinitialized submodule from the git directory kept for it", () => {
		const { tree, head, module } = fixture();
		rmSync(join(module, ".git"));
		const at = snapshot(tree.path, head, () => {});
		expect(at.exists("dependency/README.md")).toBe(true);
		expect(at.exists("dependency/missing.md")).toBe(false);
	});

	test("notes and skips a submodule no local git directory holds", () => {
		const { tree, head, module, pin } = fixture();
		rmSync(join(module, ".git"));
		rmSync(join(tree.path, ".git", "modules"), { recursive: true });
		const { note, seen } = notes();
		const at = snapshot(tree.path, head, note);
		expect(at.exists("dependency/README.md")).toBe(true);
		expect(at.exists("dependency/missing.md")).toBe(true);
		expect(seen).toEqual([`${SKIPPED} ${pin}; run git submodule update --init --recursive to check them`]);
	});

	test("notes and skips a pinned commit absent from an initialized submodule", () => {
		const { tree, dependency } = fixture();
		writeFileSync(join(dependency, "new.md"), "# Not fetched\n");
		const pin = commit(dependency);
		git(tree.path, "update-index", "--cacheinfo", `160000,${pin},dependency`);
		git(tree.path, "commit", "-q", "-m", "pin newer source");
		const { note, seen } = notes();
		const at = snapshot(tree.path, git(tree.path, "rev-parse", "HEAD"), note);
		expect(at.exists("dependency/new.md")).toBe(true);
		expect(at.exists("dependency/missing.md")).toBe(true);
		expect(seen).toEqual([`${SKIPPED} ${pin}; run git submodule update --init --recursive to check them`]);
	});
});

describe("committed blobs", () => {
	/** A repository whose quests are `docs`, by path. */
	const repository = (docs: Record<string, string>) => {
		const root = initRepository(tempDir());
		mkdirSync(join(root, "quest"));
		for (const [path, text] of Object.entries(docs)) writeFileSync(join(root, path), text);
		return root;
	};

	test.skipIf(process.platform === "win32")("a followed link reads the commit a moved ref names now", () => {
		const root = repository({ "target.md": "# [S] Before\n" });
		symlinkSync("../target.md", join(root, "quest", "linked.md"));
		const read = (ref: string) => committedSources(root, ref, null, "follow").sources.map(({ text }) => text);
		const before = commit(root);
		expect(read("HEAD")).toEqual(["# [S] Before\n"]);
		writeFileSync(join(root, "target.md"), "# [S] After\n");
		commit(root);
		expect(read("HEAD")).toEqual(["# [S] After\n"]);
		expect(read(before)).toEqual(["# [S] Before\n"]);
	});

	test("keeps copies, not the batch they were read in, and shares them between worktrees", () => {
		const root = repository({ "quest/a.md": "# [S] A\n", "quest/b.md": `# [S] B\n${"b".repeat(5000)}\n` });
		const head = commit(root);
		const [a] = committedSources(root, head, null).sources;
		const kept = blobCache.get(a!.oid!)!;
		expect(kept.buffer.byteLength).toBe(kept.byteLength);
		const linked = join(tempDir(), "linked");
		git(root, "worktree", "add", "-q", linked);
		committedSources(linked, head, null);
		expect(blobCache.get(a!.oid!)).toBe(kept);
	});

	test("reads a tree larger than the cache whole, and keeps no more than its limit", () => {
		const text = (name: string) => `# [S] ${name}\n\n${name.repeat(TREE_CACHE_LIMIT / 3)}\n`;
		const names = ["a", "b", "c", "d"];
		const root = repository(Object.fromEntries(names.map((name) => [`quest/${name}.md`, text(name)])));
		const head = commit(root);
		for (let read = 0; read < 2; read++)
			expect(committedSources(root, head, null).sources.map((source) => source.text === text(source.path[6]!))).toEqual(
				names.map(() => true),
			);
		expect(blobCache.weight).toBeLessThanOrEqual(TREE_CACHE_LIMIT);
		expect(blobCache.weight).toBeGreaterThan(TREE_CACHE_LIMIT / 2);
	});
});

describe("checkout submodule links", () => {
	afterEach(() => {
		unstubAllEnvs();
	});

	test("reads a checked-out submodule from disk", () => {
		const { tree, module } = fixture();
		writeFileSync(join(module, "dirty.md"), "# Local only\n");
		const { note, seen } = notes();
		const at = checkout(tree.path, note);
		expect(at.exists("dependency/dirty.md")).toBe(true);
		tree.append("quest/m0/epic/one.md", "\nMissing [source](../../../dependency/missing.md).\n");
		const missing = checkout(tree.path, note);
		expect(check(missing.docs, missing.exists).map(formatFinding)).toEqual([LINK]);
		expect(seen).toEqual([]);
	});

	test("resolves an uninitialized submodule in a fresh worktree at its pin", () => {
		const { tree } = fixture();
		tree.append("quest/m0/epic/one.md", "\nMissing [source](../../../dependency/missing.md).\n");
		commit(tree.path);
		const worktree = join(tempDir(), "worktree");
		git(tree.path, "worktree", "add", "-q", worktree);
		const { note, seen } = notes();
		const at = checkout(worktree, note);
		expect(at.exists("dependency")).toBe(true);
		expect(at.exists("dependency/README.md")).toBe(true);
		expect(check(at.docs, at.exists).map(formatFinding)).toEqual([LINK]);
		expect(seen).toEqual([]);
	});

	test("ignores the repository location a Git hook exports", async () => {
		const { tree, module } = fixture();
		const nested = initRepository();
		writeFileSync(join(nested, "README.md"), "# Nested\n");
		commit(nested);
		git(module, "-c", "protocol.file.allow=always", "submodule", "add", "-q", nested, "nested");
		commit(module);
		git(module, "submodule", "deinit", "-q", "-f", "nested");
		tree.append(
			"quest/m0/epic/one.md",
			"\n[Nested](../../../dependency/nested/README.md) and [missing](../../../dependency/nested/missing.md).\n",
		);
		commit(tree.path);
		// A pre-commit hook in the superproject runs `quest check` with these set.
		const store = join(tree.path, ".git");
		stubEnv("GIT_DIR", store);
		stubEnv("GIT_WORK_TREE", tree.path);
		stubEnv("GIT_INDEX_FILE", join(store, "index"));
		const result = await run("--root", tree.path, "check");
		expect(result.stderr).toBe(
			`${REFERENCE_WARNING}quest: quest/m0/epic/one.md:11: link does not resolve: ../../../dependency/nested/missing.md\n`,
		);
	});

	test("finds a deinitialized submodule's git directory by its name", () => {
		const { tree } = fixture();
		git(tree.path, "submodule", "deinit", "-q", "-f", "dependency");
		renameSync(join(tree.path, ".git", "modules", "dependency"), join(tree.path, ".git", "modules", "renamed"));
		const gitmodules = join(tree.path, ".gitmodules");
		writeFileSync(gitmodules, readFileSync(gitmodules, "utf8").replace('"dependency"', '"renamed"'));
		const { note, seen } = notes();
		const at = checkout(tree.path, note);
		expect(at.exists("dependency/.git")).toBe(false);
		expect(at.exists("dependency/README.md")).toBe(true);
		expect(at.exists("dependency/missing.md")).toBe(false);
		expect(seen).toEqual([]);
	});

	test("notes and skips an uninitialized submodule whose commit is unavailable", async () => {
		const { tree, pin } = fixture();
		tree.append("quest/m0/epic/one.md", "\nMissing [source](../../../dependency/missing.md).\n");
		git(tree.path, "submodule", "deinit", "-q", "-f", "dependency");
		rmSync(join(tree.path, ".git", "modules"), { recursive: true });
		// A relative root, which git must not resolve twice once it runs there.
		const cwd = process.cwd();
		process.chdir(dirname(tree.path));
		let result: Awaited<ReturnType<typeof run>>;
		try {
			result = await run("--root", basename(tree.path), "check");
		} finally {
			process.chdir(cwd);
		}
		expect(result.code).toBe(0);
		expect(result.stderr).toContain(`${SKIPPED} ${pin}; run git submodule update --init --recursive to check them`);
	});
});

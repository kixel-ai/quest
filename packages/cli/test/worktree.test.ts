import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { claudeSandbox } from "../src/review/claude-sandbox";
import { isolatedSnapshot, reapAbandoned } from "../src/review/worktree";
import { nativeRealpath } from "../src/sys/path";
import { save } from "../src/sys/state-io";
import { tempDir } from "./fixture";
import { git, write } from "./review-fakes";

function history(format: string) {
	const repo = realpathSync(tempDir());
	git(repo, "init", "-q", "-b", "main", `--object-format=${format}`);
	write(repo, "file", "before\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	const base = git(repo, "rev-parse", "HEAD");
	write(repo, "file", "after\n");
	write(repo, ".gitattributes", "file text eol=crlf\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "change");
	return { repo, base, head: git(repo, "rev-parse", "HEAD") };
}

test.each(["sha1", "sha256"])("a %s snapshot borrows only objects and ignores checkout attributes", async (format) => {
	const { repo, base, head } = history(format);
	const common = join(repo, ".git");
	git(repo, "remote", "add", "origin", "https://example.org/project");
	git(repo, "config", "http.extraHeader", "Authorization: Bearer private");
	write(common, "FETCH_HEAD", "private");
	write(common, "hooks/pre-commit", "private");
	write(repo, "ignored", "private");
	const checkout = join(tempDir(), "linked");
	git(repo, "worktree", "add", "-q", "--detach", checkout, base);
	const env = { ...process.env, HOME: tempDir() };
	const dir = await isolatedSnapshot(checkout, head, base, env, async (snapshot) => {
		const { root } = snapshot;
		reapAbandoned(checkout, env);
		expect(git(root, "rev-parse", "--show-object-format")).toBe(format);
		expect(git(root, "rev-parse", "HEAD")).toBe(head);
		expect(git(root, "merge-base", base, "HEAD")).toBe(base);
		expect(git(root, "remote")).toBe("");
		expect(git(root, "config", "--local", "--list")).not.toContain("private");
		expect(git(root, "for-each-ref")).toBe("");
		for (const file of [".git/FETCH_HEAD", ".git/hooks/pre-commit", "ignored"])
			expect(existsSync(join(root, file))).toBe(false);
		expect(readFileSync(join(root, "file"), "utf8")).toBe("after\n");
		const objects = join(nativeRealpath(common), "objects");
		expect(readFileSync(join(root, ".git/objects/info/alternates"), "utf8")).toBe(`${objects}\n`);
		const { denyRead, allowRead } = claudeSandbox({
			...snapshot,
			env,
			trusted: true,
			credentials: [],
			temporary: tempDir(),
		}).sandbox.filesystem;
		expect(denyRead).toEqual(expect.arrayContaining([nativeRealpath(checkout), nativeRealpath(common)]));
		expect(allowRead.filter((path) => path.startsWith(nativeRealpath(common)))).toEqual([objects]);
		return root;
	});
	expect(existsSync(dir)).toBe(false);
	expect(git(checkout, "rev-parse", "HEAD")).toBe(base);
});

test("a snapshot stops at the caller's shallow boundary even when older objects are present", async () => {
	const { repo, head, base } = history("sha1");
	write(repo, ".git/shallow", `${head}\n`);
	await isolatedSnapshot(repo, head, base, process.env, async ({ root }) => {
		expect(git(root, "rev-list", "HEAD")).toBe(head);
		expect(git(root, "show", `${base}:file`)).toBe("before");
	});
});

test("a review reaps dead snapshots of any repository, but only in its own review directory", async () => {
	const [mine, other] = [history("sha1"), history("sha1")];
	const shared: NodeJS.ProcessEnv = { ...process.env, QUEST_REVIEW_DIR: undefined };
	const isolated = { ...shared, QUEST_REVIEW_DIR: tempDir() };
	const dead = { host: hostname(), pid: spawnSync(process.execPath, ["-e", ""]).pid, start: "0" };
	for (const env of [isolated, shared])
		await isolatedSnapshot(other.repo, other.head, other.base, env, async ({ root }) => {
			save(`${root}.owner`, dead);
			if (env === isolated) {
				reapAbandoned(mine.repo, shared);
				expect(existsSync(root)).toBe(true);
			}
			// Another review on this host may reap the shared one first.
			reapAbandoned(mine.repo, env);
			expect(existsSync(root)).toBe(false);
			expect(existsSync(`${root}.owner`)).toBe(false);
		});
});

test.each(["", " ", "reviews", "./reviews"])("QUEST_REVIEW_DIR=%j is refused as not absolute", (dir) => {
	const env = { ...process.env, QUEST_REVIEW_DIR: dir };
	expect(() => reapAbandoned(tempDir(), env)).toThrow("QUEST_REVIEW_DIR must be an absolute path");
});

/** A clone with every commit of `repo` but only the blobs of `checkout`, or not even the trees of the rest. */
function partial(repo: string, filter: string, checkout: string) {
	git(repo, "config", "uploadpack.allowFilter", "true");
	git(repo, "config", "uploadpack.allowAnySHA1InWant", "true");
	const clone = join(tempDir(), "partial");
	git(repo, "clone", "-q", `--filter=${filter}`, "--no-checkout", pathToFileURL(repo).href, clone);
	git(clone, "checkout", "-q", "--detach", checkout);
	return clone;
}

test.each([
	["blob:none", "head"],
	["blob:none", "merge base"],
	["tree:0", "head"],
])(
	"a %s clone missing the %s contents fetches them, and refuses before launching when it cannot",
	async (filter, missing) => {
		const { repo, head, base } = history("sha1");
		const clone = partial(repo, filter, missing === "head" ? base : head);
		const absent = () =>
			git(clone, "rev-list", "--objects", "--no-walk", "--missing=print", head, base)
				.split("\n")
				.filter((line) => line.startsWith("?"));
		const before = absent();
		expect(before.length).toBeGreaterThan(0);
		git(clone, "remote", "set-url", "origin", pathToFileURL(join(repo, "gone")).href);
		await expect(
			isolatedSnapshot(clone, head, base, process.env, async () => {
				throw new Error("reviewer ran");
			}),
		).rejects.toThrow("cannot fetch the objects this partial clone lacks");
		expect(absent()).toEqual(before);
		git(clone, "remote", "set-url", "origin", pathToFileURL(repo).href);
		await isolatedSnapshot(clone, head, base, process.env, async ({ root }) => {
			expect(git(root, "diff", base, head)).toContain("+after");
		});
		expect(absent()).toEqual([]);
	},
);

test.each(["blob:none", "tree:0"])(
	"a %s clone's snapshot holds the history between the base and the head",
	async (filter) => {
		const repo = realpathSync(tempDir());
		const commit = (path: string, text: string) => {
			write(repo, path, text);
			git(repo, "add", ".");
			git(repo, "commit", "-qm", text);
		};
		git(repo, "init", "-q", "-b", "main");
		commit("main", "fork");
		git(repo, "checkout", "-qb", "topic");
		commit("topic", "first");
		commit("topic", "second");
		git(repo, "checkout", "-q", "main");
		commit("main", "moved");
		commit("main", "moved again");
		git(repo, "checkout", "-q", "topic");
		git(repo, "merge", "-q", "--no-edit", "main");
		commit("topic", "third");
		const [head, base] = [git(repo, "rev-parse", "topic"), git(repo, "rev-parse", "main")];
		const clone = partial(repo, filter, base);
		await isolatedSnapshot(clone, head, base, process.env, async ({ root }) => {
			const log = git(root, "log", "-p", `${base}..HEAD`);
			for (const text of ["first", "second", "third"]) expect(log).toContain(`+${text}`);
		});
	},
);

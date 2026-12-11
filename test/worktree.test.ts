import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type Owner, Retained, type Scopes, currentOwner, kill, killable } from "../packages/cli/src/supervise";
import { GitHub } from "../packages/core/src/github/client";
import { landedComment, mergedHolds, QUEUE_APP } from "../packages/core/src/github/claims";
import { REFERENCE_LINE } from "../packages/core/src/core";
import { main } from "../packages/cli/src/main";
import {
	IDLE_MS,
	WORKSPACE,
	Worktrees,
	canonical,
	derivedDefaults,
	diskUsage,
	processDirectories,
	worktreePath,
} from "../packages/cli/src/worktree";
import { claudeHook } from "../packages/cli/src/worktree-hook";
import { agentHeld } from "../packages/cli/src/agent";
import { initRepository, run, template } from "./fixture";
import { stubEnv, unstubAllEnvs } from "./stubs";

const source = dirname(dirname(fileURLToPath(import.meta.url)));
const roots: string[] = [];
function git(root: string, ...args: string[]): string {
	return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
/**
 * `git submodule <args>`, run on Windows as the builtin its shell script ends in, as `Worktrees.create` does, since
 * the script's MSYS forks cost as much as whole Git commands there.
 */
function submodule(root: string, ...args: string[]): string {
	const windows = process.platform === "win32";
	return execFileSync("git", ["-C", root, windows ? "submodule--helper" : "submodule", ...args], {
		encoding: "utf8",
		env: windows ? { ...process.env, GIT_PROTOCOL_FROM_USER: "0" } : process.env,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}
/** A repository whose main holds one file and ignores scratch, at `path`. */
const repository: (path: string) => string = template((dir) => {
	initRepository(dir);
	writeFileSync(join(dir, "file"), "original\n");
	writeFileSync(join(dir, ".gitignore"), "cache/\n.env\n.worktrees/\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "initial");
});

/** Scopes that are never live and whose runs exit at once, except where `overrides` says otherwise. */
function stubScopes(overrides: Partial<Scopes>): Scopes {
	return { check() {}, live: () => false, run: () => Promise.resolve(0), stop: async () => {}, ...overrides };
}
/** Scopes whose runs finish when the test says so, and stay live while listed until stopped. */
function fakeScopes() {
	const live = new Set<string>();
	const finish = new Map<string, (code: number) => void>();
	const scopes = stubScopes({
		live: (unit) => live.has(unit),
		run: (unit) => new Promise((resolve) => finish.set(unit, resolve)),
		stop: async (unit) => void live.delete(unit),
	});
	return { live, finish, scopes };
}
/** Record a run whose supervisor crashed, as `quest worktree run` leaves it. */
function orphan(home: string, unit: string, owner: Owner = deadOwner()) {
	const file = join(home, "registry.json");
	const registry = JSON.parse(readFileSync(file, "utf8"));
	registry.records[0].runs.push({ unit, owner });
	writeFileSync(file, JSON.stringify(registry));
}
function fixture(scopes?: Scopes) {
	const root = mkdtempSync(join(tmpdir(), "quest-worktree-test-"));
	roots.push(root);
	const repo = repository(join(root, "repo"));
	const home = join(root, "state");
	// No other process works in a fixture's checkouts, whatever runs on the host.
	const worktrees = new Worktrees(home, scopes, { processes: () => new Set() });
	return { root, repo, home, worktrees };
}
/** A process that has exited, identified so it can never match a live one. */
function deadOwner() {
	return { host: hostname(), pid: spawnSync(process.execPath, ["-e", ""]).pid!, start: "0" };
}
afterEach(() => {
	unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("worktrees", () => {
	it("excludes .worktrees/ locally once, only when nothing ignores it", async () => {
		const { repo, worktrees } = fixture();
		const exclude = join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "exclude");
		const lines = () => (existsSync(exclude) ? readFileSync(exclude, "utf8") : "").split("\n");
		await worktrees.create(repo, "listed", 1_000_000);
		expect(lines()).not.toContain("/.worktrees/");
		writeFileSync(join(repo, ".gitignore"), "cache/\n.env\n");
		git(repo, "commit", "-qam", "unignore");
		await worktrees.create(repo, "first", 1_000_000);
		await worktrees.create(repo, "second", 1_000_000);
		expect(lines().filter((line) => line === "/.worktrees/")).toHaveLength(1);
		expect(git(repo, "status", "--porcelain=v1")).toBe("");
	});
	it("prunes declared scratch in place and keeps source, Git state, and untracked files", async () => {
		const { repo, worktrees } = fixture();
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache/", "cache/nested", "missing"]);
		expect(record.scratch).toEqual(["cache", "cache/nested", "missing"]);
		writeFileSync(join(record.path, "file"), "committed\n");
		git(record.path, "commit", "-am", "local only");
		const head = git(record.path, "rev-parse", "HEAD");
		writeFileSync(join(record.path, "file"), "staged\n");
		git(record.path, "add", "file");
		writeFileSync(join(record.path, "file"), "unstaged\n");
		writeFileSync(join(record.path, "new-source"), "untracked source");
		writeFileSync(join(record.path, ".env"), "ignored and undeclared");
		mkdirSync(join(record.path, "cache", "nested"), { recursive: true });
		writeFileSync(join(record.path, "cache", "nested", "artifact"), "disposable");
		const status = git(record.path, "status", "--porcelain=v1");
		expect(worktrees.release(record.id).phase).toBe("released");
		expect(existsSync(join(record.path, "cache"))).toBe(false);
		expect(git(record.path, "status", "--porcelain=v1")).toBe(status);
		expect(git(record.path, "rev-parse", "HEAD")).toBe(head);
		expect(git(record.path, "show", ":file")).toBe("staged");
		expect(readFileSync(join(record.path, "file"), "utf8")).toBe("unstaged\n");
		expect(readFileSync(join(record.path, "new-source"), "utf8")).toBe("untracked source");
		expect(readFileSync(join(record.path, ".env"), "utf8")).toBe("ignored and undeclared");
		expect(worktrees.restore(record.id).phase).toBe("active");
	});
	it("refuses scratch that is tracked, not ignored, or outside the checkout", async () => {
		const { repo, worktrees } = fixture();
		for (const path of ["../outside", ".git", ".GIT", "/absolute", ".", "./", ""])
			await expect(worktrees.create(repo, "invalid", 10_000_000, "HEAD", [path])).rejects.toThrow(
				"relative path",
			);
		let count = 0;
		const declare = async (scratch: string) => {
			const record = await worktrees.create(repo, `case-${count++}`, 1_000_000, "HEAD", [scratch]);
			writeFileSync(join(record.path, "new"), "source");
			mkdirSync(join(record.path, "cache"));
			writeFileSync(join(record.path, "cache", "forced"), "tracked despite the ignore rule");
			git(record.path, "add", "-f", "cache/forced");
			return record;
		};
		const tracked = await declare("file");
		expect(() => worktrees.release(tracked.id)).toThrow("tracked files: file");
		const cached = await declare("cache");
		expect(() => worktrees.release(cached.id)).toThrow("tracked files: cache/forced");
		// Another spelling, which a case-insensitive filesystem resolves to the tracked directory.
		const aliased = await declare("CACHE");
		mkdirSync(join(aliased.path, "CACHE"), { recursive: true });
		appendFileSync(join(repo, ".git", "info", "exclude"), "/CACHE/\n");
		expect(() => worktrees.release(aliased.id)).toThrow("tracked files: cache/forced");
		const unignored = await declare("new");
		expect(() => worktrees.release(unignored.id)).toThrow("ignored by Git: new");
		// Any other alias of the .git entry, here a hard link that an ignore rule matches.
		const linked = await declare(".env");
		linkSync(join(linked.path, ".git"), join(linked.path, ".env"));
		expect(() => worktrees.release(linked.id)).toThrow(".git entry: .env");
		expect(readFileSync(join(unignored.path, "new"), "utf8")).toBe("source");
		expect(readFileSync(join(unignored.path, "cache", "forced"), "utf8")).toBe("tracked despite the ignore rule");
		expect(worktrees.status().records.every((record) => record.phase === "active")).toBe(true);
	});
	it.skipIf(process.platform === "win32")("never follows symlinks out of the checkout", async () => {
		const { root, repo, worktrees } = fixture();
		const outside = join(root, "outside");
		mkdirSync(join(outside, "cache"), { recursive: true });
		writeFileSync(join(outside, "cache", "keep"), "outside");
		const through = await worktrees.create(repo, "through", 10_000_000, "HEAD", ["linked/cache"]);
		symlinkSync(outside, join(through.path, "linked"));
		expect(() => worktrees.release(through.id)).toThrow("reached through a symlink");
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache", ".env"]);
		mkdirSync(join(record.path, "cache"));
		symlinkSync(outside, join(record.path, "cache", "link"));
		symlinkSync(outside, join(record.path, ".env"));
		worktrees.release(record.id);
		expect(existsSync(join(record.path, "cache"))).toBe(false);
		expect(existsSync(join(record.path, ".env"))).toBe(false);
		expect(readFileSync(join(outside, "cache", "keep"), "utf8")).toBe("outside");
	});
	it.skipIf(process.platform === "win32")("unlinks a scratch symlink to another worktree", async () => {
		const { repo, worktrees } = fixture();
		const other = await worktrees.create(repo, "other", 10_000_000);
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", [".env"]);
		symlinkSync(other.path, join(record.path, ".env"));
		expect(worktrees.release(record.id).phase).toBe("released");
		expect(existsSync(join(record.path, ".env"))).toBe(false);
		expect(existsSync(join(other.path, "file"))).toBe(true);
	});
	it.skipIf(process.platform === "win32")(
		"charges allocated blocks of dangling symlinks and sparse files",
		async () => {
			const { root } = fixture();
			const dangling = join(root, "dangling");
			symlinkSync("missing", dangling);
			expect(diskUsage(dangling)).toBe(lstatSync(dangling).blocks * 512);
			const sparse = join(root, "sparse");
			writeFileSync(sparse, "");
			truncateSync(sparse, 1 << 30);
			expect(diskUsage(sparse)).toBeLessThan(1 << 20);
			const linked = join(root, "linked");
			mkdirSync(linked);
			writeFileSync(join(linked, "a"), Buffer.alloc(1 << 16, 1));
			linkSync(join(linked, "a"), join(linked, "b"));
			expect(diskUsage(linked)).toBe((lstatSync(linked).blocks + lstatSync(join(linked, "a")).blocks) * 512);
		},
	);
	it("refuses a reserve the free space cannot hold at creation, and restores without checking", async () => {
		const { repo, home, worktrees } = fixture();
		await expect(worktrees.create(repo, "huge", Number.MAX_SAFE_INTEGER)).rejects.toThrow(
			"insufficient free space",
		);
		expect(worktrees.status().records).toEqual([]);
		const record = await worktrees.create(repo, "work", 1_000_000);
		worktrees.release(record.id);
		const file = join(home, "registry.json");
		const registry = JSON.parse(readFileSync(file, "utf8"));
		registry.records[0].reserve = Number.MAX_SAFE_INTEGER;
		writeFileSync(file, JSON.stringify(registry));
		// A released checkout keeps its source, so only its rebuild needs space, and that fails loudly with ENOSPC.
		expect(worktrees.restore(record.id).phase).toBe("active");
	});
	it("drops the record once its checkout is removed", async () => {
		const { repo, worktrees } = fixture();
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["missing"]);
		expect(() => worktrees.release(record.id)).not.toThrow();
		git(repo, "worktree", "unlock", record.path);
		git(repo, "worktree", "remove", record.path);
		worktrees.release(record.id);
		expect(worktrees.status().records).toEqual([]);
		expect(() => worktrees.restore(record.id)).toThrow("unknown worktree");
		expect((await worktrees.create(repo, "work", 10_000_000)).phase).toBe("active");
	});
	it("removes a finished checkout once a branch or remote-tracking ref reaches its commits", async () => {
		const { repo, worktrees } = fixture();
		const forge = vi.fn(async () => false);
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache"]);
		mkdirSync(join(record.path, "cache"));
		writeFileSync(join(record.path, "cache", "artifact"), "disposable");
		// Ignored build output nobody declared is scratch too.
		writeFileSync(join(record.path, ".env"), "disposable");
		writeFileSync(join(record.path, "file"), "pushed\n");
		git(record.path, "commit", "-am", "pushed");
		const head = git(record.path, "rev-parse", "HEAD");
		await expect(worktrees.remove(record.id, forge)).rejects.toThrow(
			`remote-tracking ref reaches, and no merged change holds: ${head}`,
		);
		expect(forge.mock.calls).toEqual([[record.repository, head]]);
		git(record.path, "update-ref", "refs/remotes/origin/work", "HEAD");
		forge.mockClear();
		expect((await worktrees.remove(record.id, forge)).id).toBe(record.id);
		expect(forge).not.toHaveBeenCalled();
		expect(existsSync(record.path)).toBe(false);
		expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(".worktrees/work");
		expect(worktrees.status().records).toEqual([]);
		await expect(worktrees.remove(record.id)).rejects.toThrow("unknown worktree");
		// A branch made in the checkout outlives it, so its commits are preserved.
		const branched = await worktrees.create(repo, "branched", 10_000_000);
		git(branched.path, "switch", "-c", "topic");
		git(branched.path, "commit", "--allow-empty", "-m", "on a branch");
		const tip = git(branched.path, "rev-parse", "HEAD");
		await worktrees.remove(branched.id);
		expect(git(repo, "rev-parse", "topic")).toBe(tip);
		// A checkout already removed by hand only drops its record.
		const gone = await worktrees.create(repo, "gone", 10_000_000);
		git(repo, "worktree", "unlock", gone.path);
		git(repo, "worktree", "remove", gone.path);
		await worktrees.remove(gone.id);
		expect(worktrees.status().records).toEqual([]);
	});
	it("removes a squash-merged checkout only when a merged change holds its commit", async () => {
		const { repo, worktrees } = fixture();
		const record = await worktrees.create(repo, "work", 10_000_000);
		git(record.path, "commit", "--allow-empty", "-m", "first");
		const first = git(record.path, "rev-parse", "HEAD");
		git(record.path, "commit", "--allow-empty", "-m", "second");
		const head = git(record.path, "rev-parse", "HEAD");
		// A merged change whose head is an ancestor leaves the later commit unpreserved.
		await expect(worktrees.remove(record.id, async (_, commit) => commit === first)).rejects.toThrow(head);
		expect(existsSync(record.path)).toBe(true);
		await worktrees.remove(
			record.id,
			async (repository, commit) => repository === record.repository && commit === head,
		);
		expect(existsSync(record.path)).toBe(false);
	});
	it("refuses to remove a checkout holding work that is not preserved", async () => {
		const { live, scopes } = fakeScopes();
		const { root, repo, home, worktrees } = fixture(scopes);
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache"]);
		const kept = () => {
			expect(existsSync(join(record.path, "file"))).toBe(true);
			expect(worktrees.status().records).toHaveLength(1);
		};
		writeFileSync(join(record.path, "file"), "modified\n");
		await expect(worktrees.remove(record.id)).rejects.toThrow("modified or untracked files:  M file");
		git(record.path, "checkout", "--", "file");
		writeFileSync(join(record.path, "new"), "untracked");
		await expect(worktrees.remove(record.id)).rejects.toThrow("modified or untracked files: ?? new");
		rmSync(join(record.path, "new"));
		kept();
		// A ref that only this checkout holds, such as a bisect mark, is deleted with it.
		git(record.path, "commit", "--allow-empty", "-m", "marked");
		const marked = git(record.path, "rev-parse", "HEAD");
		git(record.path, "update-ref", "refs/bisect/bad", "HEAD");
		git(record.path, "checkout", "--detach", "HEAD~1");
		await expect(worktrees.remove(record.id)).rejects.toThrow(marked);
		git(record.path, "update-ref", "-d", "refs/bisect/bad");
		kept();
		// A repository or another checkout under an ignored path is work, even nested deep in scratch.
		const clone = join(record.path, "cache", "deep", "clone");
		mkdirSync(clone, { recursive: true });
		git(clone, "init", "-q");
		await expect(worktrees.remove(record.id)).rejects.toThrow(
			`ignored path holds a Git repository or worktree: ${clone}`,
		);
		expect(existsSync(join(clone, ".git"))).toBe(true);
		rmSync(join(record.path, "cache"), { recursive: true });
		const mirror = join(record.path, "cache", "mirror.git");
		mkdirSync(mirror, { recursive: true });
		git(mirror, "init", "-q", "--bare");
		await expect(worktrees.remove(record.id)).rejects.toThrow(
			`ignored path holds a Git repository or worktree: ${mirror}`,
		);
		rmSync(join(record.path, "cache"), { recursive: true });
		const agent = await worktrees.create(record.path, "agent", 10_000_000);
		await expect(worktrees.remove(record.id)).rejects.toThrow(
			`ignored path holds a Git repository or worktree: ${agent.path}`,
		);
		await worktrees.remove(agent.id);
		kept();
		orphan(home, "orphan.scope");
		live.add("orphan.scope");
		await expect(worktrees.remove(record.id)).rejects.toThrow("supervised runs are live");
		live.delete("orphan.scope");
		// A clean submodule whose commits its remote has does not prevent removal.
		const sub = repository(join(root, "sub"));
		stubEnv("GIT_ALLOW_PROTOCOL", "file");
		submodule(record.path, "add", "--quiet", sub, "sub");
		git(record.path, "commit", "-m", "submodule");
		git(record.path, "update-ref", "refs/remotes/origin/work", "HEAD");
		await worktrees.remove(record.id);
		expect(existsSync(record.path)).toBe(false);
	});
	it("initializes nested submodules before returning a new checkout and preserves them on restore", async () => {
		const { root, repo, worktrees } = fixture();
		stubEnv("GIT_ALLOW_PROTOCOL", "file");
		const inner = repository(join(root, "inner"));
		const sub = repository(join(root, "sub"));
		submodule(sub, "add", "--quiet", inner, "nested/inner");
		git(sub, "commit", "-am", "nested submodule");
		submodule(repo, "add", "--quiet", sub, "sub");
		git(repo, "commit", "-am", "submodule");
		const record = await worktrees.create(repo, "nested", 10_000_000, "HEAD", ["sub/nested/inner/cache"]);
		const nested = join(record.path, "sub", "nested", "inner");
		// Git checks text out with CRLF where core.autocrlf is set, as on Windows runners.
		expect(readFileSync(join(nested, "file"), "utf8").replaceAll("\r\n", "\n")).toBe("original\n");
		const direct = (await claudeHook(
			{ hook_event_name: "WorktreeCreate", session_id: "session", cwd: nested, name: "direct" },
			worktrees,
			async () => false,
			nested,
		))!.trim();
		expect(direct).toBe(join(canonical(nested), ".worktrees", "direct"));
		const child = (await claudeHook(
			{ hook_event_name: "WorktreeCreate", session_id: "session", cwd: nested, name: "agent-child" },
			worktrees,
			async () => false,
			repo,
		))!.trim();
		expect(child).toBe(join(canonical(repo), ".worktrees", "agent-child"));
		expect(git(child, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
		await claudeHook(
			{ hook_event_name: "SubagentStop", cwd: join(child, "sub", "nested", "inner"), agent_id: "child" },
			worktrees,
			async () => false,
		);
		expect(worktrees.status().records.find((record) => record.name === "agent-child")?.phase).toBe("released");
		await claudeHook(
			{ hook_event_name: "SubagentStart", cwd: join(child, "sub"), agent_id: "child" },
			worktrees,
			async () => false,
		);
		expect(worktrees.status().records.find((record) => record.name === "agent-child")?.phase).toBe("active");
		// A workflow agent that starts inside a submodule of its checkout binds it there too.
		const flow = "wf_04c8d372-2e7-1";
		const workflow = (await claudeHook(
			{ hook_event_name: "WorktreeCreate", session_id: "session", cwd: nested, name: flow },
			worktrees,
			async () => false,
			repo,
		))!.trim();
		for (const event of ["SubagentStart", "SubagentStop"])
			await claudeHook(
				{ hook_event_name: event, cwd: join(workflow, "sub", "nested", "inner"), agent_id: "flow" },
				worktrees,
				async () => false,
			);
		expect(worktrees.status().records.find((record) => record.name === flow)).toMatchObject({
			phase: "released",
			agent: "flow",
		});
		// A session starting inside a submodule of a session's checkout holds the checkout too.
		const owned = (await claudeHook(
			{ hook_event_name: "WorktreeCreate", session_id: "a", cwd: repo, name: "owned" },
			worktrees,
			async () => false,
		))!.trim();
		await claudeHook(
			{ hook_event_name: "SessionStart", session_id: "b", cwd: join(owned, "sub", "nested", "inner") },
			worktrees,
			async () => false,
		);
		expect(worktrees.status().records.find((record) => record.name === "owned")?.sessions).toEqual({
			a: true,
			b: true,
		});
		writeFileSync(join(nested, "file"), "local work");
		mkdirSync(join(nested, "cache"));
		writeFileSync(join(nested, "cache", "output"), "build output");
		worktrees.release(record.id);
		worktrees.restore(record.id);
		expect(existsSync(join(nested, "cache"))).toBe(false);
		expect(readFileSync(join(nested, "file"), "utf8")).toBe("local work");
	});
	it("ignores inherited Git location variables that select a submodule", async () => {
		const { root, repo, worktrees } = fixture();
		stubEnv("GIT_ALLOW_PROTOCOL", "file");
		const sub = repository(join(root, "sub"));
		submodule(repo, "add", "--quiet", sub, "sub");
		git(repo, "commit", "-am", "submodule");
		const module = join(repo, "sub");
		// A Git hook or `git submodule foreach` running the session exports these for the submodule.
		const store = git(module, "rev-parse", "--absolute-git-dir");
		stubEnv("GIT_DIR", store);
		stubEnv("GIT_WORK_TREE", module);
		stubEnv("GIT_INDEX_FILE", join(store, "index"));
		const path = (await claudeHook(
			{ hook_event_name: "WorktreeCreate", session_id: "session", cwd: module, name: "agent-located" },
			worktrees,
			async () => false,
			repo,
		))!.trim();
		expect(path).toBe(join(canonical(repo), ".worktrees", "agent-located"));
		expect(readFileSync(join(path, "sub", "file"), "utf8").replaceAll("\r\n", "\n")).toBe("original\n");
		const [record] = worktrees.status().records;
		expect(record.repository).toBe(canonical(repo));
		// Removal inspects the checkout itself, not the submodule the variables name.
		writeFileSync(join(path, "file"), "local work");
		await expect(worktrees.remove(record.id)).rejects.toThrow("checkout has modified or untracked files:  M file");
		expect(readFileSync(join(path, "file"), "utf8")).toBe("local work");
	});
	it("keeps a cloned module store that serves another worktree", async () => {
		const { root, repo, worktrees } = fixture();
		stubEnv("GIT_ALLOW_PROTOCOL", "file");
		const sub = repository(join(root, "sub"));
		// Incompressible, so the module store holds about as much as the checked-out file.
		writeFileSync(join(sub, "blob"), randomBytes(1 << 20));
		git(sub, "add", "blob");
		git(sub, "commit", "-q", "-m", "blob");
		submodule(repo, "add", "--quiet", sub, "sub");
		git(repo, "commit", "-am", "submodule");
		expect(derivedDefaults(repo).reserve).toBeGreaterThan(2 << 20);
		const record = await worktrees.create(repo, "stores", 1);
		worktrees.release(record.id);
		const elsewhere = join(root, "elsewhere");
		git(join(record.path, "sub"), "worktree", "add", "--quiet", "--detach", elsewhere);
		await expect(worktrees.remove(record.id)).rejects.toThrow("has linked worktrees that removal would break");
		expect(git(elsewhere, "rev-parse", "HEAD")).toBe(git(join(record.path, "sub"), "rev-parse", "HEAD"));
		git(join(record.path, "sub"), "worktree", "remove", elsewhere);
		await worktrees.remove(record.id);
		expect(existsSync(record.path)).toBe(false);
	});
	it("protects a live creation without giving interrupted-checkout removal advice", async () => {
		const { repo, worktrees } = fixture();
		const creation = worktrees.create(repo, "live", 10_000_000);
		const [record] = worktrees.status().records;
		expect(record.phase).toBe("creating");
		expect(() => worktrees.release(record.id)).toThrow("creation is still running");
		await creation;
		expect(worktrees.status().records[0].creator).toBeUndefined();
	});
	it("records remotely fetched module pins and tags outside the branch-prune namespace", async () => {
		const { root, repo, worktrees } = fixture();
		stubEnv("GIT_ALLOW_PROTOCOL", "file");
		const sub = repository(join(root, "sub"));
		git(sub, "commit", "--allow-empty", "-m", "published pin");
		const pin = git(sub, "rev-parse", "HEAD");
		git(sub, "tag", "-a", "published", "-m", "remote tag", pin);
		git(sub, "reset", "--hard", "HEAD~1");
		for (const name of ["pinned", "tagged"]) submodule(repo, "add", "--quiet", sub, name);
		git(join(repo, "pinned"), "checkout", "--detach", pin);
		git(repo, "commit", "-am", "modules");
		const record = await worktrees.create(repo, "published", 10_000_000);
		for (const name of ["pinned", "tagged"]) {
			const module = join(record.path, name);
			expect(git(module, "rev-list", "HEAD", "--all", "--not", "--remotes")).toBe("");
			git(module, "fetch", "--prune", "origin");
			expect(git(module, "rev-list", "HEAD", "--all", "--not", "--remotes")).toBe("");
		}
		await worktrees.remove(record.id);
		expect(existsSync(record.path)).toBe(false);
	});
	it("keeps a partly initialized creation recorded and gives recovery advice for its lock and submodules", async () => {
		const { root, repo, worktrees } = fixture();
		stubEnv("GIT_ALLOW_PROTOCOL", "file");
		const sub = repository(join(root, "sub"));
		submodule(repo, "add", "--quiet", sub, "first");
		submodule(repo, "add", "--quiet", sub, "second");
		git(repo, "config", "-f", ".gitmodules", "submodule.second.url", join(root, "missing"));
		git(repo, "config", "submodule.second.url", join(root, "missing"));
		git(repo, "commit", "-am", "submodules");
		await expect(worktrees.create(repo, "partial", 10_000_000)).rejects.toThrow();
		const [record] = worktrees.status().records;
		expect(record.phase).toBe("creating");
		expect(existsSync(join(record.path, "first", ".git"))).toBe(true);
		expect(() => worktrees.release(record.id)).toThrow("inspect and preserve");
		expect(() => worktrees.release(record.id)).toThrow("git worktree unlock");
		expect(() => worktrees.release(record.id)).toThrow("--force for submodules");
	});
	it("keeps nested submodule files and commits, including branches whose HEAD is back at the pin", async () => {
		const { root, repo, worktrees } = fixture();
		stubEnv("GIT_ALLOW_PROTOCOL", "file");
		const inner = repository(join(root, "inner"));
		const sub = repository(join(root, "sub"));
		submodule(sub, "add", "--quiet", inner, "nested/inner");
		git(sub, "commit", "-am", "nested submodule");
		submodule(repo, "add", "--quiet", sub, "sub");
		git(repo, "commit", "-am", "submodule");
		const record = await worktrees.create(repo, "nested", 10_000_000);
		// Populate explicitly too, so the removal protection can be tested independently of creation.
		submodule(record.path, "update", "--init", "--recursive");
		const nested = join(record.path, "sub", "nested", "inner");
		writeFileSync(join(nested, "file"), "local work");
		await expect(worktrees.remove(record.id)).rejects.toThrow("modified or untracked");
		git(nested, "checkout", "--", "file");
		const clone = join(nested, "cache", "clone");
		mkdirSync(clone, { recursive: true });
		git(clone, "init", "-q");
		await expect(worktrees.remove(record.id)).rejects.toThrow(
			`ignored path holds a Git repository or worktree: ${clone}`,
		);
		rmSync(join(nested, "cache"), { recursive: true });
		// Ignored build output in a submodule is scratch.
		writeFileSync(join(nested, ".env"), "build output");
		git(
			nested,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"--allow-empty",
			"-m",
			"local",
		);
		const local = git(nested, "rev-parse", "HEAD");
		expect(() => git(inner, "cat-file", "-e", local)).toThrow();
		git(nested, "branch", "local-only", local);
		git(nested, "checkout", "--detach", "HEAD~1");
		await expect(worktrees.remove(record.id)).rejects.toThrow(local);
		// Deinitializing does not make the repository's local refs disposable.
		submodule(record.path, "deinit", "--all");
		writeFileSync(join(record.path, "sub", "untracked"), "kept after deinit");
		await expect(worktrees.remove(record.id)).rejects.toThrow("uninitialized submodule contains files");
		expect(readFileSync(join(record.path, "sub", "untracked"), "utf8")).toBe("kept after deinit");
		rmSync(join(record.path, "sub", "untracked"));
		await expect(worktrees.remove(record.id)).rejects.toThrow(local);
		expect(worktrees.status().records).toHaveLength(1);
		const store = git(
			record.path,
			"rev-parse",
			"--path-format=absolute",
			"--git-path",
			"modules/sub/modules/nested/inner",
		);
		git(
			record.path,
			"--git-dir",
			store,
			"--work-tree",
			record.path,
			"update-ref",
			"refs/remotes/origin/local-only",
			local,
		);
		await worktrees.remove(record.id);
		expect(existsSync(record.path)).toBe(false);
	});
	it("preserves a failed allocation", async () => {
		const { root, repo, worktrees } = fixture();
		const second = repository(join(root, "second"));
		await worktrees.create(repo, "first", 12_000_000);
		await expect(worktrees.create(second, "failed", 1_000_000, "nonexistent-ref")).rejects.toThrow();
		expect(worktrees.status().records.find((record) => record.name === "failed")?.phase).toBe("creating");
		worktrees.release("failed");
		expect(worktrees.status().records.map((record) => record.name)).toEqual(["first"]);
	});
	it("never steals a live registry lock and reclaims one whose owner exited", async () => {
		const { home, worktrees } = fixture();
		const lock = join(home, "lock");
		mkdirSync(lock);
		writeFileSync(join(lock, "live.json"), JSON.stringify(currentOwner()));
		expect(() => worktrees.status()).toThrow(`locked by process ${process.pid}`);
		// Another host's process cannot be checked, so its lock fails at once instead of waiting forever.
		writeFileSync(join(lock, "live.json"), JSON.stringify({ ...deadOwner(), host: "elsewhere" }));
		expect(() => worktrees.status()).toThrow(`on another host (elsewhere); remove ${realpathSync(lock)}`);
		writeFileSync(join(lock, "live.json"), JSON.stringify(deadOwner()));
		expect(worktrees.status().records).toEqual([]);
		expect(existsSync(lock)).toBe(false);
		// An empty lock is one whose owner was releasing or reclaiming it.
		mkdirSync(lock);
		expect(worktrees.status().records).toEqual([]);
		expect(existsSync(lock)).toBe(false);
	});
	it("records simultaneous creators from separate processes", async () => {
		const { root, repo, home } = fixture();
		const second = repository(join(root, "second"));
		const module = new URL("../packages/cli/src/worktree.ts", import.meta.url).href;
		const create = (repository: string, name: string) =>
			new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
				const source = `import { Worktrees } from ${JSON.stringify(module)}; await new Worktrees(${JSON.stringify(home)}).create(${JSON.stringify(repository)}, ${JSON.stringify(name)}, 10_000_000);`;
				const child = spawn(
					process.execPath,
					["--experimental-strip-types", "--input-type=module", "-e", source],
					{ stdio: ["ignore", "ignore", "pipe"] },
				);
				let stderr = "";
				child.stderr.on("data", (chunk) => (stderr += chunk));
				child.on("error", reject);
				child.on("close", (code) => resolve({ code, stderr }));
			});
		const results = await Promise.all([create(repo, "one"), create(second, "two")]);
		expect(
			results.map((result) => result.code),
			results.map((result) => result.stderr).join("\n"),
		).toEqual([0, 0]);
		expect(
			new Worktrees(home)
				.status()
				.records.map((record) => record.name)
				.sort(),
		).toEqual(["one", "two"]);
	});
	it("refuses foreign checkouts and changed ownership", async () => {
		const { repo, worktrees } = fixture();
		mkdirSync(join(repo, ".worktrees", "foreign"), { recursive: true });
		await expect(worktrees.create(repo, "foreign", 10_000_000)).rejects.toThrow("refusing to adopt");
		const record = await worktrees.create(repo, "work", 10_000_000);
		git(repo, "worktree", "unlock", record.path);
		git(repo, "worktree", "lock", "--reason", "another owner", record.path);
		expect(() => worktrees.release(record.id)).toThrow("ownership/lock changed");
		expect(() => worktrees.restore(record.id)).toThrow("ownership/lock changed");
	});
	it("refuses scratch that contains another Git repository or worktree", async () => {
		const { root, repo, worktrees } = fixture();
		const outer = await worktrees.create(repo, "outer", 10_000_000, "HEAD", [".worktrees"]);
		// Created from inside the outer checkout, so it lands in the outer checkout's ignored .worktrees/.
		const inner = await worktrees.create(outer.path, "inner", 10_000_000);
		expect(inner.path).toBe(join(outer.path, ".worktrees", "inner"));
		expect(() => worktrees.release(outer.id)).toThrow("scratch contains a Git repository or worktree");
		expect(existsSync(join(inner.path, "file"))).toBe(true);
		// A linked worktree of an unrelated repository, such as an agent's checkout under an ignored directory.
		const other = await worktrees.create(repo, "other", 10_000_000, "HEAD", ["cache"]);
		const foreign = repository(join(root, "foreign"));
		git(foreign, "worktree", "add", "--detach", join(other.path, "cache", "agent"));
		expect(() => worktrees.release(other.id)).toThrow("scratch contains a Git repository or worktree: cache");
		expect(existsSync(join(other.path, "cache", "agent", "file"))).toBe(true);
		// A temporary clone is a repository whose commits and files are work too.
		const cloned = await worktrees.create(repo, "cloned", 10_000_000, "HEAD", ["cache"]);
		repository(join(cloned.path, "cache", "clone"));
		expect(() => worktrees.release(cloned.id)).toThrow("scratch contains a Git repository or worktree: cache");
		expect(existsSync(join(cloned.path, "cache", "clone", "file"))).toBe(true);
		expect(worktrees.status().records.map((record) => record.phase)).toEqual([
			"active",
			"active",
			"active",
			"active",
		]);
	});
	it.skipIf(process.platform === "win32")("refuses a root replaced by a link to another checkout", async () => {
		const { repo, worktrees } = fixture();
		const replaced = await worktrees.create(repo, "first", 10_000_000, "HEAD", ["cache"]);
		const other = await worktrees.create(repo, "second", 10_000_000);
		mkdirSync(join(other.path, "cache"));
		rmSync(replaced.path, { recursive: true });
		symlinkSync(other.path, replaced.path);
		expect(() => worktrees.release(replaced.id)).toThrow("ownership/lock changed");
		expect(existsSync(join(other.path, "cache"))).toBe(true);
	});
	it("wires reservation, scratch, stop, and removal through the command line", async () => {
		const { repo, home } = fixture();
		stubEnv("QUEST_WORKTREE_HOME", home);
		expect(run("worktree", "create", "cli", "--root", repo).code).toBe(2);
		let created = "";
		expect(
			await main(["--root", repo, "worktree", "create", "cli", "--reserve", "10000000", "--scratch", "cache"], {
				stdout: (text) => (created += text),
				stderr: () => {},
			}),
		).toBe(0);
		const { path } = JSON.parse(created);
		mkdirSync(join(path, "cache"));
		expect(run("worktree", "release", "cli").code).toBe(0);
		expect(existsSync(join(path, "cache"))).toBe(false);
		const status = run("worktree", "status");
		expect(status.code).toBe(0);
		expect(JSON.parse(status.stdout).records[0].phase).toBe("released");
		// The checkout's commit is on main, so removing it asks no forge, and the fixture has no origin.
		let stdout = "";
		const out = { stdout: (text: string) => (stdout += text), stderr: () => {} };
		expect(await main(["worktree", "stop", "cli"], out)).toBe(0);
		expect(await main(["worktree", "remove", "cli"], out)).toBe(0);
		expect(
			stdout
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).path),
		).toEqual([path, path]);
		expect(existsSync(path)).toBe(false);
		expect(await main(["worktree", "remove", "cli"], out)).toBe(1);
	});
});

describe("supervised runs", () => {
	it("keeps scratch while any run is live and prunes it once the last one stops", async () => {
		const { finish, scopes } = fakeScopes();
		const { repo, worktrees } = fixture(scopes);
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache"]);
		worktrees.release(record.id);
		// A run restores a released checkout before it starts.
		const first = worktrees.run(record.id, ["first"]);
		const second = worktrees.run(record.id, ["second"]);
		const units = worktrees.status().records[0].runs.map((run) => run.unit);
		expect(units).toHaveLength(2);
		expect(worktrees.status().records[0].phase).toBe("active");
		mkdirSync(join(record.path, "cache"));
		expect(() => worktrees.release(record.id)).toThrow("supervised runs are live");
		finish.get(units[0])!(0);
		expect(await first).toEqual({ code: 0, failure: undefined });
		expect(existsSync(join(record.path, "cache"))).toBe(true);
		finish.get(units[1])!(7);
		expect(await second).toEqual({ code: 7, failure: undefined });
		expect(existsSync(join(record.path, "cache"))).toBe(false);
		expect(worktrees.status().records[0]).toMatchObject({ phase: "released", runs: [] });
	});
	it("leaves a checkout a Claude Code session holds to the session's end", async () => {
		const { finish, live, scopes } = fakeScopes();
		const { repo, home, worktrees } = fixture(scopes);
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache"]);
		worktrees.attach(record.id, "session");
		mkdirSync(join(record.path, "cache"));
		const running = worktrees.run(record.id, ["build"]);
		const [{ unit }] = worktrees.status().records[0].runs;
		finish.get(unit)!(0);
		await running;
		// A crashed supervisor's run, once its scope empties, leaves it held too.
		orphan(home, "crashed.scope");
		live.add("crashed.scope");
		worktrees.status();
		live.delete("crashed.scope");
		expect(worktrees.status().records[0]).toMatchObject({ phase: "active", runs: [] });
		expect(existsSync(join(record.path, "cache"))).toBe(true);
		await worktrees.detach("session", true);
		expect(existsSync(join(record.path, "cache"))).toBe(false);
	});
	it("reconciles a crashed supervisor only once its scope is empty", async () => {
		const { live, scopes } = fakeScopes();
		const { repo, home, worktrees } = fixture(scopes);
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache"]);
		mkdirSync(join(record.path, "cache"));
		orphan(home, "orphan.scope");
		live.add("orphan.scope");
		expect(worktrees.status().records[0].runs).toHaveLength(1);
		expect(() => worktrees.release(record.id)).toThrow("supervised runs are live");
		expect(existsSync(join(record.path, "cache"))).toBe(true);
		live.delete("orphan.scope");
		expect(worktrees.status().records[0]).toMatchObject({ phase: "released", runs: [] });
		expect(existsSync(join(record.path, "cache"))).toBe(false);
	});
	it("treats a run it cannot inspect as live until an inspection succeeds", async () => {
		const { repo, home } = fixture();
		let inspect = (): boolean => {
			throw new Error("no user manager");
		};
		const worktrees = new Worktrees(home, stubScopes({ live: () => inspect() }));
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache"]);
		mkdirSync(join(record.path, "cache"));
		orphan(home, "orphan.scope");
		expect(worktrees.status().records[0]).toMatchObject({
			phase: "active",
			runs: [{ unit: "orphan.scope", failure: expect.stringContaining("no user manager") }],
		});
		expect(existsSync(join(record.path, "cache"))).toBe(true);
		// The next inspection that succeeds clears the stale reason, though the run is still live.
		inspect = () => true;
		const [run] = worktrees.status().records[0].runs;
		expect(run.unit).toBe("orphan.scope");
		expect(run.failure).toBeUndefined();
		inspect = () => false;
		expect(worktrees.status().records[0]).toMatchObject({ phase: "released", runs: [] });
	});
	it("stops a crashed supervisor's processes and leaves a live supervisor's run alone", async () => {
		const { live, scopes } = fakeScopes();
		const stop = vi.spyOn(scopes, "stop");
		const { repo, home, worktrees } = fixture(scopes);
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache"]);
		mkdirSync(join(record.path, "cache"));
		orphan(home, "crashed.scope");
		orphan(home, "supervised.scope", currentOwner());
		live.add("crashed.scope");
		await expect(worktrees.stop(record.id)).rejects.toThrow(
			`left to it; signal it instead: supervised.scope (process ${process.pid}`,
		);
		expect(stop.mock.calls).toEqual([["crashed.scope"]]);
		expect(worktrees.status().records[0].runs.map((run) => run.unit)).toEqual(["supervised.scope"]);
		expect(existsSync(join(record.path, "cache"))).toBe(true);
		// With only a crashed supervisor's run left, stopping it releases the checkout.
		const file = join(home, "registry.json");
		const registry = JSON.parse(readFileSync(file, "utf8"));
		registry.records[0].runs = [];
		writeFileSync(file, JSON.stringify(registry));
		orphan(home, "crashed-again.scope");
		live.add("crashed-again.scope");
		expect(worktrees.status().records[0].runs).toHaveLength(1);
		expect(await worktrees.stop(record.id)).toMatchObject({ phase: "released", runs: [] });
		expect(existsSync(join(record.path, "cache"))).toBe(false);
	});
	it("reports a failed release as a retained reservation", async () => {
		const { finish, scopes } = fakeScopes();
		const { repo, worktrees } = fixture(scopes);
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache"]);
		const running = worktrees.run(record.id, ["build"]);
		mkdirSync(join(record.path, "cache"));
		writeFileSync(join(record.path, "cache", "forced"), "tracked");
		git(record.path, "add", "-f", "cache/forced");
		finish.get(worktrees.status().records[0].runs[0].unit)!(0);
		const result = await running;
		expect(result.code).toBe(0);
		expect(result.failure).toContain("tracked files: cache/forced");
		expect(worktrees.status().records[0]).toMatchObject({ phase: "active", runs: [] });
	});
	it("keeps scratch when the command never started", async () => {
		const { repo, home } = fixture();
		const worktrees = new Worktrees(home, stubScopes({ run: () => Promise.reject(new Error("no user manager")) }));
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache"]);
		mkdirSync(join(record.path, "cache"));
		await expect(worktrees.run(record.id, ["build"])).rejects.toThrow("no user manager");
		expect(worktrees.status().records[0]).toMatchObject({ phase: "active", runs: [] });
		expect(existsSync(join(record.path, "cache"))).toBe(true);
	});
	it("keeps a run recorded when its processes cannot be confirmed stopped", async () => {
		const { repo, home } = fixture();
		const worktrees = new Worktrees(
			home,
			stubScopes({ run: () => Promise.reject(new Retained("cannot confirm that the scope stopped")) }),
		);
		const record = await worktrees.create(repo, "work", 10_000_000, "HEAD", ["cache"]);
		mkdirSync(join(record.path, "cache"));
		await expect(worktrees.run(record.id, ["build"])).rejects.toThrow("cannot confirm");
		// This process owns the run until it exits; then reconciliation asks the scope.
		expect(worktrees.status().records[0]).toMatchObject({
			phase: "active",
			runs: [{ failure: "cannot confirm that the scope stopped" }],
		});
		expect(() => worktrees.release(record.id)).toThrow("supervised runs are live");
		expect(existsSync(join(record.path, "cache"))).toBe(true);
	});
	it.skipIf(process.platform === "linux" || process.platform === "darwin")(
		"fails explicitly without a supported backend",
		async () => {
			const { repo, home } = fixture();
			stubEnv("QUEST_WORKTREE_HOME", home);
			expect(
				await main(["--root", repo, "worktree", "create", "cli", "--reserve", "10000000"], {
					stdout: () => {},
					stderr: () => {},
				}),
			).toBe(0);
			let stderr = "";
			const code = await main(["worktree", "run", "cli", "--", "git", "status"], {
				stdout: () => {},
				stderr: (text) => {
					stderr += text;
				},
			});
			expect(code).toBe(1);
			expect(stderr).toContain("needs macOS, or Linux 5.14 or later with a systemd user manager");
			expect(new Worktrees(home).status().records[0].runs).toEqual([]);
		},
	);
});

describe("merged PR heads on GitHub", () => {
	/**
	 * GitHub answering the commit query with `found` and each compare from a head with `ahead`, or 404
	 * for a head it lacks, recording the variables and compares it was sent.
	 */
	function github(found: unknown, ahead: Record<string, number> = {}, rows: Record<number, unknown> = {}) {
		const sent: unknown[] = [];
		const fetch = (async (url: unknown, init?: RequestInit) => {
			const path = new URL(String(url)).pathname;
			const pull = /\/pulls\/(\d+)$/.exec(path)?.[1];
			if (pull) {
				sent.push(`pull ${pull}`);
				return Response.json(rows[Number(pull)]);
			}
			const comments = /\/issues\/(\d+)\/comments$/.exec(path)?.[1];
			if (comments) return Response.json((rows[Number(comments)] as { comments?: unknown[] }).comments ?? []);
			if (/\/compare\/[0-9a-f]{40}\.\.\.main$/.test(path)) return Response.json({ status: "ahead" });
			const compare = /\/compare\/(.+)$/.exec(String(url))?.[1];
			if (compare) {
				sent.push(compare);
				const head = compare.split("...")[0];
				return head in ahead
					? Response.json({ ahead_by: ahead[head] })
					: Response.json({ message: "Not Found" }, { status: 404 });
			}
			sent.push(JSON.parse(String(init?.body)).variables);
			return Response.json({ data: { repository: { object: found } } });
		}) as typeof globalThis.fetch;
		return {
			sent,
			client: new GitHub({
				fetch,
				now: Date.now,
				sleep: async () => {},
				token: "test",
				warn() {},
				quota: "wait",
			}),
		};
	}
	const repository = { owner: "example", repo: "project" };
	const pulls = (...nodes: unknown[]) => ({ associatedPullRequests: { nodes } });

	it("accepts a merged PR whose head is the commit or descends from it", async () => {
		const { sent, client } = github(pulls({ merged: true, headRefOid: "abc", mergeCommit: { oid: "m" } }));
		expect(await mergedHolds(client, repository, "abc")).toBe(true);
		expect(sent).toEqual([{ owner: "example", name: "project", oid: "abc" }]);
		// `quest land` merged the base into the head before squashing it.
		const landed = github(
			pulls(
				{ merged: false, headRefOid: "open" },
				{ merged: true, headRefOid: "landed", mergeCommit: { oid: "m" } },
			),
			{
				open: 0,
				landed: 0,
			},
		);
		expect(await mergedHolds(landed.client, repository, "abc")).toBe(true);
		expect(landed.sent.slice(1)).toEqual(["landed...abc"]);
		// The merged head no longer reaches the commit, as after a force push, or GitHub cannot compare them.
		const forced = github(pulls({ merged: true, headRefOid: "later", mergeCommit: { oid: "m" } }), { later: 1 });
		expect(await mergedHolds(forced.client, repository, "abc")).toBe(false);
		expect(
			await mergedHolds(
				github(pulls({ merged: true, headRefOid: "later", mergeCommit: { oid: "m" } })).client,
				repository,
				"abc",
			),
		).toBe(false);
		expect(await mergedHolds(github(pulls({ merged: false, headRefOid: "abc" })).client, repository, "abc")).toBe(
			false,
		);
		// GitHub does not have the commit, or the object is not a commit.
		expect(await mergedHolds(github(null).client, repository, "abc")).toBe(false);
		expect(await mergedHolds(github({}).client, repository, "abc")).toBe(false);
	});

	it("accepts a commit Kixel Quest's queue tested and squash-landed, whether GitHub marked the PR merged or it was closed", async () => {
		const tested = "a".repeat(40);
		const landed = "b".repeat(40);
		const receipt = {
			user: { login: QUEUE_APP },
			body: landedComment("main", landed, tested, "https://example"),
			created_at: "t",
			updated_at: "t",
		};
		const row = (extra: object) => ({
			number: 7,
			head: { sha: landed },
			base: { ref: "main" },
			comments: [receipt],
			...extra,
		});
		// The queue moved the branch to the landed commit, which GitHub marked merged, and which does not reach the tested head.
		const merged = github(
			pulls({ number: 7, state: "MERGED", merged: true, headRefOid: landed, mergeCommit: { oid: landed } }),
			{ [landed]: 1 },
			{ 7: row({ state: "closed", merged_at: "t", merge_commit_sha: landed }) },
		);
		expect(await mergedHolds(merged.client, repository, tested)).toBe(true);
		// A fork's PR the queue closed at its tested head.
		const closed = github(
			pulls({ number: 7, state: "CLOSED", merged: false, headRefOid: tested }),
			{},
			{
				7: row({ state: "closed", merged_at: null, head: { sha: tested } }),
			},
		);
		expect(await mergedHolds(closed.client, repository, tested)).toBe(true);
		// Without the queue's comment, a closed PR holds nothing.
		const bare = github(
			pulls({ number: 7, state: "CLOSED", merged: false, headRefOid: tested }),
			{},
			{
				7: { ...row({ state: "closed", merged_at: null, head: { sha: tested } }), comments: [] },
			},
		);
		expect(await mergedHolds(bare.client, repository, tested)).toBe(false);
		// An open PR is never read.
		const open = github(pulls({ number: 7, state: "OPEN", merged: false, headRefOid: tested }));
		expect(await mergedHolds(open.client, repository, tested)).toBe(false);
		expect(open.sent).toHaveLength(1);
	});
});

describe("cgroup kill", () => {
	it("requires cgroup.kill in this process's unified cgroup", async () => {
		const root = mkdtempSync(join(tmpdir(), "quest-cgroup-test-"));
		roots.push(root);
		const self = join(root, "self");
		const cgroups = join(root, "cgroup");
		mkdirSync(join(cgroups, "user.slice"), { recursive: true });
		writeFileSync(self, "0::/user.slice\n");
		// Before Linux 5.14 the cgroup exists without cgroup.kill, so a run could never empty its scope.
		expect(killable(cgroups, self)).toBe(false);
		writeFileSync(join(cgroups, "user.slice", "cgroup.kill"), "");
		expect(killable(cgroups, self)).toBe(true);
		// A hybrid hierarchy lists v1 controllers, and /sys/fs/cgroup is not its unified mount.
		writeFileSync(self, "1:name=systemd:/user.slice\n");
		expect(killable(cgroups, self)).toBe(false);
	});

	it("ignores a missing cgroup.kill only once the cgroup is gone", async () => {
		const root = mkdtempSync(join(tmpdir(), "quest-cgroup-test-"));
		roots.push(root);
		const group = join(root, "run.scope");
		mkdirSync(group);
		expect(() => kill(group)).toThrow("ENOENT");
		expect(existsSync(join(group, "cgroup.kill"))).toBe(false);
		rmSync(group, { recursive: true });
		expect(() => kill(group)).not.toThrow();
	});
});

describe("Claude Code hooks", () => {
	const noForge = async () => false;
	/** A subagent's hook input, as Claude sends it from inside the subagent's checkout. */
	const subagent = (event: string, cwd: string, agent: string) => ({ hook_event_name: event, cwd, agent_id: agent });

	it("derives scratch from the main checkout's ignored entries and its size as the reserve", async () => {
		const { repo } = fixture();
		mkdirSync(join(repo, "cache", "deep"), { recursive: true });
		writeFileSync(join(repo, "cache", "deep", "artifact"), "x".repeat(100_000));
		writeFileSync(join(repo, ".env"), "secret");
		writeFileSync(join(repo, "untracked"), "source");
		// Nested repositories and other checkouts hold work, not scratch, even where ignored.
		appendFileSync(join(repo, ".gitignore"), "vendor/\n.claude/\n");
		mkdirSync(join(repo, "vendor", "lib"), { recursive: true });
		git(join(repo, "vendor", "lib"), "init");
		mkdirSync(join(repo, ".claude", "worktrees", "old"), { recursive: true });
		mkdirSync(join(repo, ".worktrees", "big"), { recursive: true });
		writeFileSync(join(repo, ".worktrees", "big", "blob"), "x".repeat(5_000_000));
		const { reserve, scratch } = derivedDefaults(repo);
		expect(scratch).toEqual([".env", "cache"]);
		expect(reserve).toBeGreaterThan(100_000);
		expect(reserve).toBeLessThan(5_000_000);
	});
	it("creates under the main checkout at the remote's default branch, or the session's commit without one, and restores a name it already holds", async () => {
		const { root, repo, worktrees } = fixture();
		mkdirSync(join(repo, "cache"));
		const session = join(root, "session");
		git(repo, "worktree", "add", "--detach", session);
		writeFileSync(join(session, "file"), "session\n");
		git(session, "commit", "-am", "session work");
		const created = { hook_event_name: "WorktreeCreate", session_id: "session", cwd: session, name: "agent-1" };
		const path = (await claudeHook(created, worktrees, noForge))!.trim();
		expect(path).toBe(join(canonical(repo), ".worktrees", "agent-1"));
		expect(git(path, "rev-parse", "HEAD")).toBe(git(session, "rev-parse", "HEAD"));
		expect(worktrees.status().records[0]).toMatchObject({ name: "agent-1", scratch: ["cache"] });
		worktrees.release("agent-1");
		expect((await claudeHook(created, worktrees, noForge))!.trim()).toBe(path);
		expect(worktrees.status().records).toHaveLength(1);
		expect(worktrees.status().records[0].phase).toBe("active");
		// With a known remote default branch, a new checkout starts there, as Claude's do by default.
		const initial = git(repo, "rev-parse", "main");
		git(repo, "update-ref", "refs/remotes/origin/main", initial);
		git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
		const fresh = (await claudeHook({ ...created, name: "agent-2" }, worktrees, noForge))!.trim();
		expect(git(fresh, "rev-parse", "HEAD")).toBe(initial);
		for (const project of [root, repository(join(root, "unrelated"))]) {
			const name = project === root ? "nonrepo" : "unrelated";
			const path = (await claudeHook({ ...created, name }, worktrees, noForge, project))!.trim();
			expect(path).toBe(join(canonical(repo), ".worktrees", name));
		}
		await expect(claudeHook({ ...created, cwd: root }, worktrees, noForge)).rejects.toThrow(
			"not in a Git checkout",
		);
	});
	it("releases a stopped subagent's own checkout and restores it on resume", async () => {
		const { repo, worktrees } = fixture();
		mkdirSync(join(repo, "cache"));
		mkdirSync(join(repo, ".tmp"));
		appendFileSync(join(repo, ".git", "info", "exclude"), ".tmp/\n");
		const create = { hook_event_name: "WorktreeCreate", session_id: "session", cwd: repo, name: "agent-abc" };
		const path = (await claudeHook(create, worktrees, noForge))!.trim();
		mkdirSync(join(path, "cache", "nested"), { recursive: true });
		mkdirSync(join(path, ".tmp"));
		writeFileSync(join(path, ".tmp", "report.md"), "findings\n");
		// A subagent without isolation runs in this checkout too, but stops under another ID.
		expect(await claudeHook(subagent("SubagentStop", path, "other"), worktrees, noForge)).toBeUndefined();
		expect(existsSync(join(path, "cache"))).toBe(true);
		// `quest hook` refuses the stop of a subagent whose gate still runs, so it keeps its checkout.
		writeFileSync(join(path, "AGENTS.md"), `${REFERENCE_LINE}\n`);
		const gate = {
			id: "b1",
			type: "shell",
			status: "running",
			description: "test",
			command: "quest gate just test",
		};
		const gated = { ...subagent("SubagentStop", path, "abc"), agent_transcript_path: "", background_tasks: [gate] };
		expect(await claudeHook(gated, worktrees, noForge)).toBeUndefined();
		expect(existsSync(join(path, "cache"))).toBe(true);
		rmSync(join(path, "AGENTS.md"));
		await claudeHook(subagent("SubagentStop", join(path, "cache", "nested"), "abc"), worktrees, noForge);
		expect(existsSync(join(path, "cache"))).toBe(false);
		expect(worktrees.status().records[0].phase).toBe("released");
		// The parent reads the stopped subagent's report from its workspace.
		expect(readFileSync(join(path, ".tmp", "report.md"), "utf8")).toBe("findings\n");
		const resumed = await claudeHook(subagent("SubagentStart", path, "abc"), worktrees, noForge);
		expect(JSON.parse(resumed!).hookSpecificOutput).toMatchObject({
			hookEventName: "SubagentStart",
			additionalContext: expect.not.stringContaining(".tmp"),
		});
		expect(JSON.parse(resumed!).hookSpecificOutput.additionalContext).toContain("cache");
		expect(worktrees.status().records[0].phase).toBe("active");
		// A fresh subagent's checkout is already active and needs no notice.
		expect(await claudeHook(subagent("SubagentStart", path, "abc"), worktrees, noForge)).toBeUndefined();
		// Subagents outside any quest checkout are left alone.
		expect(await claudeHook(subagent("SubagentStop", repo, "abc"), worktrees, noForge)).toBeUndefined();
		// Once the parent is done, removal deletes the workspace with the checkout.
		await claudeHook(subagent("SubagentStop", path, "abc"), worktrees, noForge);
		expect(existsSync(join(path, ".tmp", "report.md"))).toBe(true);
		await claudeHook({ hook_event_name: "WorktreeRemove", cwd: repo, worktree_path: path }, worktrees, noForge);
		expect(existsSync(path)).toBe(false);
		expect(worktrees.status().records).toHaveLength(0);
	});
	it("holds a session's checkout while a session uses it and releases it when the last ends", async () => {
		const { repo, worktrees } = fixture();
		mkdirSync(join(repo, "cache"));
		mkdirSync(join(repo, ".tmp"));
		appendFileSync(join(repo, ".git", "info", "exclude"), ".tmp/\n");
		const event = (hook_event_name: string, cwd: string, session_id: string, extra = {}) =>
			claudeHook({ hook_event_name, cwd, session_id, ...extra }, worktrees, noForge);
		const path = (await event("WorktreeCreate", repo, "a", { name: "feature" }))!.trim();
		const record = () => worktrees.status().records.find((item) => item.name === "feature")!;
		const scratch = () => {
			mkdirSync(join(path, "cache", "deep"), { recursive: true });
			mkdirSync(join(path, ".tmp"), { recursive: true });
			writeFileSync(join(path, ".tmp", "log"), "kept\n");
		};
		scratch();
		expect(record().sessions).toEqual({ a: true });
		// The session that created it starts in it, and a second one joins.
		expect(await event("SessionStart", join(path, "cache"), "a")).toBeUndefined();
		expect(await event("SessionStart", path, "b")).toBeUndefined();
		expect(record().sessions).toEqual({ a: true, b: true });
		// Ending a session that holds nothing, or one of two, keeps the scratch.
		await event("SessionEnd", repo, "other");
		await event("SessionEnd", repo, "a");
		expect(existsSync(join(path, "cache"))).toBe(true);
		// /clear hands the checkout to the session it starts, without a release.
		await event("SessionEnd", path, "b", { reason: "clear" });
		expect(existsSync(join(path, "cache"))).toBe(true);
		expect(await event("SessionStart", path, "c", { source: "clear" })).toBeUndefined();
		// The last session's end releases it from wherever it ended, keeping the workspace.
		await event("SessionEnd", repo, "c", { reason: "prompt_input_exit" });
		expect(existsSync(join(path, "cache"))).toBe(false);
		expect(readFileSync(join(path, ".tmp", "log"), "utf8")).toBe("kept\n");
		expect(record()).toMatchObject({ phase: "released", sessions: { a: false, b: false, c: false } });
		expect(record().failure).toBeUndefined();
		// Resuming starts where Claude was launched, then claims it again and says what to reinstall.
		const resumed = await event("SessionStart", repo, "c", { source: "resume" });
		expect(JSON.parse(resumed!).hookSpecificOutput).toMatchObject({
			hookEventName: "SessionStart",
			additionalContext: expect.stringContaining("(cache)"),
		});
		expect(record().phase).toBe("active");
		expect(record().sessions?.c).toBe(true);
		// A release cut short leaves its failure recorded and the checkout reserved; the next session finishes it.
		scratch();
		const registry = join(worktrees.home, "registry.json");
		const saved = JSON.parse(readFileSync(registry, "utf8"));
		const cut = saved.records.find((item: { name: string }) => item.name === "feature");
		cut.sessions = { c: false };
		cut.failure = "release was cut short";
		writeFileSync(registry, JSON.stringify(saved));
		rmSync(join(path, "cache", "deep"), { recursive: true });
		expect(record().phase).toBe("active");
		const finished = await event("SessionStart", path, "d");
		expect(JSON.parse(finished!).hookSpecificOutput.additionalContext).toContain("(cache)");
		expect(record().failure).toBeUndefined();
		// A session in a checkout the hook did not make for a session holds nothing.
		const sub = (await claudeHook(
			{ hook_event_name: "WorktreeCreate", session_id: "session", cwd: repo, name: "agent-x" },
			worktrees,
			noForge,
		))!.trim();
		const manual = (await worktrees.create(repo, "manual", 1_000_000, "HEAD", ["cache"])).path;
		for (const checkout of [sub, manual]) {
			mkdirSync(join(checkout, "cache"), { recursive: true });
			expect(await event("SessionStart", checkout, "e")).toBeUndefined();
			await event("SessionEnd", checkout, "e");
			expect(existsSync(join(checkout, "cache"))).toBe(true);
		}
		expect(worktrees.status().records.filter((item) => item.sessions)).toHaveLength(1);
		// Its last session ending releases it again.
		await event("SessionEnd", path, "d");
		expect(record().phase).toBe("released");
	});
	it("checks out a pull request's head from origin for Claude's pr-<number> names", async () => {
		const { root, repo, worktrees } = fixture();
		const create = (name: string) =>
			claudeHook(
				{ hook_event_name: "WorktreeCreate", session_id: "session", cwd: repo, name },
				worktrees,
				noForge,
			);
		// Without an origin, a pr- name is only a name.
		const plain = (await create("pr-1"))!.trim();
		expect(git(plain, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
		const origin = join(root, "origin.git");
		git(root, "clone", "--quiet", "--bare", repo, origin);
		git(repo, "remote", "add", "origin", origin);
		// A request's head exists only on origin until it is fetched.
		const identity = ["-c", "user.name=Quest", "-c", "user.email=quest@example.com"];
		const head = git(origin, ...identity, "commit-tree", "-p", "HEAD", "-m", "feature", "HEAD^{tree}");
		git(origin, "update-ref", "refs/pull/7/head", head);
		git(origin, "update-ref", "refs/merge-requests/9/head", head);
		// The head is fetched, as Claude does for --worktree '#7', not the remote's default branch.
		for (const name of ["pr-7", "pr-9"]) {
			const path = (await create(name))!.trim();
			expect(git(path, "rev-parse", "HEAD")).toBe(head);
		}
		expect(git(repo, "rev-parse", "origin/pr/7", "origin/mr/9")).toBe(`${head}\n${head}`);
		// Its remote-tracking ref preserves the request's commits, so the checkout can be removed.
		await worktrees.remove("pr-7");
		// A number origin has no request for starts from the usual base.
		const missing = (await create("pr-8"))!.trim();
		expect(git(missing, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
		// Both forges' refs at different commits are ambiguous, as Claude reports them.
		git(origin, "update-ref", "refs/pull/10/head", head);
		git(origin, "update-ref", "refs/merge-requests/10/head", git(repo, "rev-parse", "HEAD"));
		await expect(create("pr-10")).rejects.toThrow("at different commits");
	});
	it("releases a workflow agent's checkout, bound to the first subagent that starts in it", async () => {
		const { repo, worktrees } = fixture();
		mkdirSync(join(repo, "cache"));
		const name = "wf_04c8d372-2e7-1";
		const create = { hook_event_name: "WorktreeCreate", session_id: "session", cwd: repo, name };
		const path = (await claudeHook(create, worktrees, noForge))!.trim();
		mkdirSync(join(path, "cache"));
		await claudeHook(subagent("SubagentStart", path, "a79f"), worktrees, noForge);
		// A subagent the workflow agent runs without isolation shares the checkout but never owns it.
		await claudeHook(subagent("SubagentStart", path, "b123"), worktrees, noForge);
		await claudeHook(subagent("SubagentStop", path, "b123"), worktrees, noForge);
		expect(existsSync(join(path, "cache"))).toBe(true);
		await claudeHook(subagent("SubagentStop", path, "a79f"), worktrees, noForge);
		expect(existsSync(join(path, "cache"))).toBe(false);
		expect(worktrees.status().records[0]).toMatchObject({ phase: "released", agent: "a79f" });
		// A resumed run reuses the name for a new agent, which binds afresh.
		expect((await claudeHook(create, worktrees, noForge))!.trim()).toBe(path);
		await claudeHook(subagent("SubagentStart", path, "c456"), worktrees, noForge);
		mkdirSync(join(path, "cache"));
		await claudeHook(subagent("SubagentStop", path, "c456"), worktrees, noForge);
		expect(worktrees.status().records[0]).toMatchObject({ phase: "released", agent: "c456" });
		// Other checkouts never bind a subagent.
		const session = (await claudeHook({ ...create, name: "session" }, worktrees, noForge))!.trim();
		await claudeHook(subagent("SubagentStart", session, "d789"), worktrees, noForge);
		await claudeHook(subagent("SubagentStop", session, "d789"), worktrees, noForge);
		expect(worktrees.status().records[1]).toMatchObject({ name: "session", phase: "active" });
		expect(worktrees.status().records[1].agent).toBeUndefined();
	});
	it("removes a finished checkout, never forcing, and refuses one it does not own", async () => {
		const { root, repo, worktrees } = fixture();
		const create = { hook_event_name: "WorktreeCreate", session_id: "session", cwd: repo, name: "session" };
		const path = (await claudeHook(create, worktrees, noForge))!.trim();
		const remove = { hook_event_name: "WorktreeRemove", cwd: repo, worktree_path: path };
		writeFileSync(join(path, "new"), "untracked work");
		await expect(claudeHook(remove, worktrees, noForge)).rejects.toThrow("untracked");
		expect(existsSync(path)).toBe(true);
		rmSync(join(path, "new"));
		mkdirSync(join(path, "cache"));
		await claudeHook(remove, worktrees, noForge);
		expect(existsSync(path)).toBe(false);
		expect(worktrees.status().records).toEqual([]);
		// Gone is removed; a checkout some other tool made is refused.
		await claudeHook(remove, worktrees, noForge);
		const foreign = join(root, "foreign");
		git(repo, "worktree", "add", "--detach", foreign);
		await expect(claudeHook({ ...remove, worktree_path: foreign }, worktrees, noForge)).rejects.toThrow(
			"not a checkout quest worktree owns",
		);
		await expect(claudeHook({ hook_event_name: "Stop", cwd: repo }, worktrees, noForge)).rejects.toThrow(
			"unsupported hook event",
		);
		await expect(
			claudeHook({ hook_event_name: "WorktreeCreate", session_id: "session", cwd: repo }, worktrees, noForge),
		).rejects.toThrow("lacks name");
	});
	it("waits out another holder of the registry lock instead of failing", async () => {
		const { repo, home, worktrees } = fixture();
		const lock = join(home, "lock");
		mkdirSync(lock);
		writeFileSync(join(lock, "live.json"), JSON.stringify(currentOwner()));
		let settled = false;
		const created = claudeHook(
			{ hook_event_name: "WorktreeCreate", session_id: "session", cwd: repo, name: "agent-wait" },
			worktrees,
			noForge,
		);
		void created.finally(() => (settled = true));
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(settled).toBe(false);
		rmSync(lock, { recursive: true });
		expect((await created)!.trim()).toBe(join(canonical(repo), ".worktrees", "agent-wait"));
	});
	it("keeps names unique per repository, and accepts the ID or path where several share one", async () => {
		const { root, repo, home, worktrees } = fixture();
		const other = repository(join(root, "other"));
		const first = await worktrees.create(repo, "feature", 1_000_000);
		const second = await worktrees.create(other, "feature", 1_000_000);
		await expect(worktrees.create(repo, "feature", 1_000_000)).rejects.toThrow("already exists in this repository");
		expect(() => worktrees.release("feature")).toThrow("give the ID or path instead");
		expect(() => worktrees.release("")).toThrow("unknown worktree");
		expect(worktrees.release(second.path).phase).toBe("released");
		expect(worktrees.restore(relative(process.cwd(), second.path)).phase).toBe("active");
		expect(worktreePath(".worktrees/feature", { QUEST_WORKTREE_HOME: home }, repo)).toBe(first.path);
		expect(worktreePath(".worktrees/feature", { QUEST_WORKTREE_HOME: home }, null)).toBeNull();
		expect(worktreePath(second.path, { QUEST_WORKTREE_HOME: home }, null)).toBe(second.path);
		await worktrees.remove(first.path);
		expect(existsSync(first.path)).toBe(false);
		expect(worktrees.release("feature").id).toBe(second.id);
		// Dropping a record by path still works after the directory is gone.
		git(other, "worktree", "unlock", second.path);
		git(other, "worktree", "remove", second.path);
		await worktrees.remove(second.path);
		expect(worktrees.status().records).toEqual([]);
	});
	it("normalizes declared scratch paths and preserves the entire .tmp subtree when kept", async () => {
		const { repo, worktrees } = fixture();
		writeFileSync(join(repo, ".gitignore"), "cache/\n.tmp/\n.worktrees/\n");
		git(repo, "commit", "-qam", "ignore tmp");
		const record = await worktrees.create(repo, "tmp-sub", 1_000_000, "HEAD", [
			"./cache/",
			"./.tmp",
			".tmp/reports/",
		]);
		expect(record.scratch).toEqual(["cache", ".tmp", ".tmp/reports"]);
		mkdirSync(join(record.path, "cache"), { recursive: true });
		writeFileSync(join(record.path, "cache", "a"), "drop");
		mkdirSync(join(record.path, ".tmp", "reports"), { recursive: true });
		writeFileSync(join(record.path, ".tmp", "reports", "out.md"), "keep");
		worktrees.release(record.id, [WORKSPACE]);
		expect(existsSync(join(record.path, "cache"))).toBe(false);
		expect(readFileSync(join(record.path, ".tmp", "reports", "out.md"), "utf8")).toBe("keep");
		await worktrees.remove(record.id);
		expect(existsSync(record.path)).toBe(false);
	});
	it("waits out a busy registry lock when starting a supervised run", async () => {
		const { repo, home, worktrees } = fixture(stubScopes({}));
		const record = await worktrees.create(repo, "busy-run", 1_000_000);
		const lock = join(home, "lock");
		mkdirSync(lock);
		writeFileSync(join(lock, "live.json"), JSON.stringify(currentOwner()));
		let settled = false;
		const running = worktrees.run(record.id, ["true"]);
		void running.finally(() => (settled = true));
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(settled).toBe(false);
		rmSync(lock, { recursive: true });
		expect(await running).toEqual({ code: 0, failure: undefined });
	});
	it("reads the event on stdin and exits 1, never 2, on failure", async () => {
		const { repo, home } = fixture();
		const cli = (input: string) =>
			spawnSync(
				"bun",
				[
					`--config=${join(source, "bunfig.toml")}`,
					join(source, "packages/cli/src/bin.ts"),
					"worktree",
					"hook",
				],
				{
					input,
					encoding: "utf8",
					env: { ...process.env, QUEST_WORKTREE_HOME: home },
				},
			);
		const created = cli(
			JSON.stringify({ hook_event_name: "WorktreeCreate", session_id: "session", cwd: repo, name: "agent-cli" }),
		);
		expect(created.status).toBe(0);
		expect(created.stdout).toBe(`${join(canonical(repo), ".worktrees", "agent-cli")}\n`);
		expect(cli("not json").status).toBe(1);
		expect(
			cli(
				JSON.stringify({
					hook_event_name: "WorktreeCreate",
					session_id: "session",
					cwd: repo,
					name: "agent-cli/x",
				}),
			).status,
		).toBe(1);
	});
});

describe("pruning", () => {
	/** A fixture whose registry asks `merged` and whose repository's origin default branch is its main. */
	function pruning(options: ConstructorParameters<typeof Worktrees>[2] = {}) {
		const { root, repo, home } = fixture();
		git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
		git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
		return {
			root,
			repo,
			home,
			worktrees: new Worktrees(home, undefined, { processes: () => new Set(), ...options }),
		};
	}
	it("removes checkouts released an hour ago before creating, keeping session-held, in-use, dirty, mid-operation, unmerged, and active ones", async () => {
		const squashed: string[] = [];
		let clock = 1_000_000_000_000;
		const used = new Set<string>();
		// An unrelated directory nothing can resolve, as macOS reports another app's container, changes nothing.
		const cwds = new Set(["/nonexistent/Library/Containers/other.app/Data"]);
		const { repo, worktrees } = pruning({
			merged: async (_, commit) => squashed.includes(commit),
			inUse: (path) => used.has(path),
			processes: () => cwds,
			now: () => clock,
		});
		const merged = await worktrees.create(repo, "merged", 1_000_000);
		git(merged.path, "commit", "--allow-empty", "-m", "squash-merged, its branch deleted");
		squashed.push(git(merged.path, "rev-parse", "HEAD"));
		const unmerged = await worktrees.create(repo, "unmerged", 1_000_000);
		git(unmerged.path, "commit", "--allow-empty", "-m", "closed unmerged");
		const dirty = await worktrees.create(repo, "dirty", 1_000_000);
		writeFileSync(join(dirty.path, "untracked"), "work");
		const bisecting = await worktrees.create(repo, "bisecting", 1_000_000);
		git(bisecting.path, "bisect", "start");
		const session = await worktrees.create(repo, "session", 1_000_000);
		worktrees.attach(session.id, "live");
		const active = await worktrees.create(repo, "active", 1_000_000);
		const agent = await worktrees.create(repo, "agent", 1_000_000);
		used.add(canonical(agent.path));
		const busy = await worktrees.create(repo, "busy", 1_000_000);
		cwds.add(join(canonical(busy.path), "sub"));
		for (const record of [merged, unmerged, dirty, bisecting, session, agent, busy]) worktrees.release(record.id);
		// A subagent's parent reads its kept workspace right after the release.
		expect(await worktrees.prune()).toEqual({ removed: [], kept: [] });
		clock += IDLE_MS;

		const pruned = await worktrees.prune();
		expect(pruned.removed).toEqual([merged.path]);
		expect(pruned.kept.map(({ path }) => path)).toEqual([unmerged.path, dirty.path, bisecting.path]);
		expect(pruned.kept[0].reason).toContain("no merged change holds");
		expect(pruned.kept[1].reason).toContain("untracked");
		expect(pruned.kept[2].reason).toBe("an operation is in progress: BISECT_LOG");
		for (const record of [unmerged, dirty, bisecting, session, active, agent, busy])
			expect(existsSync(record.path)).toBe(true);
		expect(existsSync(merged.path)).toBe(false);

		// An ended session's released checkout goes once its last session ends.
		await worktrees.detach("live", true);
		clock += IDLE_MS;
		expect((await worktrees.prune()).removed).toEqual([session.path]);
		expect(existsSync(active.path)).toBe(true);
	});
	it("prunes on creation only when free space could not admit the reserve otherwise", async () => {
		const gib = 2 ** 30;
		let clock = 1_000_000_000_000;
		let free = 100 * gib;
		const { repo, worktrees } = pruning({ space: () => ({ free, total: 100 * gib }), now: () => clock });
		const idle = await worktrees.create(repo, "idle", 1_000_000);
		worktrees.release(idle.id);
		clock += IDLE_MS;
		await worktrees.create(repo, "roomy", 1_000_000);
		expect(existsSync(idle.path)).toBe(true);
		// Short of space, creation prunes first and still refuses, naming what pruning removed.
		free = 5 * gib;
		await expect(worktrees.create(repo, "short", 1 * gib)).rejects.toThrow(
			`${5 * gib} bytes free after pruning 1 idle checkouts`,
		);
		expect(existsSync(idle.path)).toBe(false);
	});
	it("keeps pruning when a released checkout's directory was deleted by hand", async () => {
		let clock = 1_000_000_000_000;
		const { repo, worktrees } = pruning({ inUse: (path) => agentHeld(path), now: () => clock });
		const gone = await worktrees.create(repo, "gone", 1_000_000);
		const other = await worktrees.create(repo, "other", 1_000_000);
		worktrees.release(gone.id);
		worktrees.release(other.id);
		rmSync(gone.path, { recursive: true, force: true });
		clock += IDLE_MS;
		const pruned = await worktrees.prune();
		expect(pruned.removed).toEqual([other.path]);
		expect(pruned.kept.map(({ path }) => path)).toEqual([gone.path]);
	});
	it("keeps every checkout, and refuses --all, where the host cannot tell which processes use one", async () => {
		const gib = 2 ** 30;
		let clock = 1_000_000_000_000;
		let free = 100 * gib;
		const { root, repo, worktrees } = pruning({
			merged: async () => true,
			processes: () => undefined,
			space: () => ({ free, total: 100 * gib }),
			now: () => clock,
		});
		const idle = await worktrees.create(repo, "idle", 1_000_000);
		worktrees.release(idle.id);
		const landed = join(root, "landed");
		git(repo, "worktree", "add", "-q", "--detach", landed, "HEAD");
		clock += IDLE_MS;

		expect(await worktrees.prune()).toEqual({ removed: [], kept: [] });
		// Short of space, creation prunes nothing and refuses.
		free = 5 * gib;
		await expect(worktrees.create(repo, "short", 1 * gib)).rejects.toThrow(
			`${5 * gib} bytes free after pruning 0 idle checkouts`,
		);
		await expect(worktrees.prune({ repository: repo })).rejects.toThrow(
			`cannot tell which processes use a checkout on ${process.platform}`,
		);
		expect(existsSync(idle.path)).toBe(true);
		expect(existsSync(landed)).toBe(true);
	});
	it("refuses a reserve that would leave less than the floor free, naming what pruning reclaimed", async () => {
		const gib = 2 ** 30;
		const { repo, worktrees } = pruning({
			space: () => ({ free: 10 * gib, total: 100 * gib }),
		});
		await expect(worktrees.create(repo, "large", 6 * gib)).rejects.toThrow(
			`insufficient free space for the reserve: ${10 * gib} bytes free after pruning 0 idle checkouts reclaimed 0 bytes, but the reserve of ${6 * gib} bytes needs ${5 * gib} more kept free`,
		);
		expect(worktrees.status().records).toEqual([]);
		expect((await worktrees.create(repo, "small", 4 * gib)).phase).toBe("active");
	});
	it("removes other tools' finished worktrees only with --all", async () => {
		const used = new Set<string>();
		const cwds = new Set<string>();
		const { root, repo, worktrees } = pruning({ inUse: (path) => used.has(path), processes: () => cwds });
		const add = (name: string, ...flags: string[]) => {
			const path = join(root, name);
			git(repo, "worktree", "add", "-q", "--detach", ...flags, path, "HEAD");
			return canonical(path);
		};
		const landed = add("landed");
		const ahead = add("ahead");
		git(ahead, "commit", "--allow-empty", "-m", "unmerged");
		const locked = add("locked", "--lock", "--reason", "another tool");
		const dirty = add("dirty");
		writeFileSync(join(dirty, "file"), "changed\n");
		// A ref private to the worktree is its only hold on that commit.
		const bisected = add("bisected");
		git(bisected, "commit", "--allow-empty", "-m", "only a private ref holds this");
		git(bisected, "update-ref", "refs/worktree/kept", "HEAD");
		git(bisected, "checkout", "-q", "--detach", "HEAD~1");
		// A queued turn holds a landed checkout before any process works in it.
		const queued = add("queued");
		used.add(queued);
		const busy = add("busy");
		cwds.add(busy);
		const owned = await worktrees.create(repo, "owned", 1_000_000);

		expect(await worktrees.prune()).toEqual({ removed: [], kept: [] });
		const pruned = await worktrees.prune({ repository: repo });
		expect(pruned.removed).toEqual([landed]);
		expect(Object.fromEntries(pruned.kept.map(({ path, reason }) => [path, reason]))).toEqual({
			[ahead]: expect.stringContaining("neither the remote's default branch nor a merged change"),
			[locked]: "locked by its owner: another tool",
			[dirty]: expect.stringContaining("modified or untracked files"),
			[bisected]: expect.stringContaining("neither the remote's default branch nor a merged change"),
			[queued]: "another tool still uses it",
			[busy]: `a process works in ${busy}`,
		});
		for (const path of [ahead, locked, dirty, bisected, queued, busy, owned.path])
			expect(existsSync(path)).toBe(true);
		expect(existsSync(landed)).toBe(false);
	});
	it.if(process.platform === "linux" || process.platform === "darwin")(
		"probes this user's processes for their resolved working directories",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "quest-worktree-test-"));
			roots.push(root);
			mkdirSync(join(root, "target"));
			symlinkSync(join(root, "target"), join(root, "link"));
			const child = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1e6)"], {
				cwd: join(root, "link"),
				stdio: ["ignore", "pipe", "ignore"],
			});
			try {
				await new Promise((resolve) => child.stdout.once("data", resolve));
				expect(processDirectories()).toContain(realpathSync(join(root, "target")));
			} finally {
				child.kill();
			}
		},
	);
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchDir } from "../../packages/test-support/src/state";
import { reconcileBackSync } from "./back-sync";
import { script, served } from "./fixture";
import { type Api, git } from "./github";
import { backSync, changes, remote } from "./sync";

const cwd = process.cwd();
const repo = "org/repo";
let origin: string, main: string, stable: string, root: string;
const point = (name: string, id: string) => git("update-ref", `refs/remotes/origin/${name}`, id);
function commit(file: string, text: string) {
	writeFileSync(file, text);
	git("add", file);
	git("commit", "-qm", text);
	return git("rev-parse", "HEAD");
}

beforeEach(() => {
	const dir = scratchDir("stable-sync-");
	mkdirSync(join(dir, "repo"));
	mkdirSync(join(dir, "quest"));
	process.chdir(join(dir, "repo"));
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Bot");
	git("config", "user.email", "bot@example.org");
	git("config", "diff.ignoreSubmodules", "all");
	origin = join(dir, "origin");
	git("init", "--bare", "-q", origin);
	git("remote", "add", "origin", origin);
	const pin = commit("code", "original");
	git("update-index", "--add", "--cacheinfo", "160000", pin, "dep");
	git("commit", "-qm", "initial pin");
	root = git("rev-parse", "HEAD");
	main = commit("code", "new");
	point("main", main);
	git("switch", "-qc", "stable", root);
	stable = commit("version", "1.0.0");
	point("stable", stable);
});
afterEach(() => process.chdir(cwd));

function fake() {
	const writes: [string, object | undefined][] = [];
	let open = false;
	const request: Api = async (path, body, method) => {
		if (path === "pulls?state=open&base=main&head=org%3Aquest-sync%2Fstable-to-main&per_page=100&page=1")
			return open ? [{ number: 7, draft: false, head: { sha: remote(backSync), repo: { full_name: repo } } }] : [];
		if (path === "git/ref/heads/stable" || path === "git/ref/heads/main")
			return { object: { sha: remote(path.split("/")[3]!) } };
		if (path === "pulls" && !open && body) open = true;
		else if (path === "pulls/7" && open && method === "PATCH") open = false;
		else throw new Error(path);
		writes.push([path, body]);
		return {};
	};
	return {
		request,
		writes,
		close: () => {
			open = false;
		},
		run: (enabled = true, head = stable) => reconcileBackSync(request, repo, head, enabled),
	};
}

test("opt-out retires a stale PR independently of main", async () => {
	const { request, run } = fake();
	expect(await run()).toBe("opened");
	git("update-ref", "-d", "refs/remotes/origin/main");
	const withoutMain: Api = (path, body, method) => {
		if (path === "git/ref/heads/main") throw new Error("main moved");
		return request(path, body, method);
	};
	expect(await reconcileBackSync(withoutMain, repo, stable, false)).toBe("closed");
});

test.each(["unrelated", "absorbed", "reverted", "superseded"])(
	"reconciles the same stable push after a concurrent main landing (%s)",
	async (change) => {
		const { request, writes, run } = fake();
		if (change === "absorbed") expect(await run()).toBe("opened");
		if (change === "reverted") point("main", git("commit-tree", `${stable}^{tree}`, "-p", main, "-m", "same tree"));
		// Create the new tip only in the remote, as if the workflow had already checked out.
		const before = remote("main")!;
		git("push", "-q", "origin", `${before}:refs/heads/main`, `${stable}:refs/heads/stable`);
		const tree = change === "absorbed" ? stable : change === "reverted" ? root : main;
		const after = git(
			"-C",
			origin,
			"-c",
			"user.name=Bot",
			"-c",
			"user.email=bot@example.org",
			"commit-tree",
			`${tree}^{tree}`,
			"-p",
			before,
			"-m",
			"land",
		);
		git("-C", origin, "update-ref", "refs/heads/main", after);
		const live: Api = (path, body, method) => {
			if (path === "git/ref/heads/main") return Promise.resolve({ object: { sha: after } });
			if (change === "superseded" && path === "git/ref/heads/stable")
				return Promise.resolve({ object: { sha: after } });
			return request(path, body, method);
		};
		const result = await reconcileBackSync(live, repo, stable, true);
		if (change === "superseded") {
			expect(result).toBe("superseded");
			expect(writes).toEqual([]);
		} else if (change === "absorbed") {
			expect(result).toBe("closed");
			expect(writes.at(-1)).toEqual(["pulls/7", { state: "closed" }]);
		} else {
			expect(result).toBe("opened");
			expect(git("-C", origin, "rev-parse", backSync)).toBe(stable);
		}
	},
);

test.each(["kept", "deleted"])("a previous sync lands during setup with its branch %s", async (branch) => {
	const { request, writes, run, close } = fake();
	expect(await run()).toBe("opened");
	const previous = stable;
	stable = commit("version", "1.1.0");
	point("stable", stable);
	const tree = git("merge-tree", "--write-tree", main, previous);
	const landed = git("commit-tree", tree, "-p", main, "-p", previous, "-m", "land previous sync");
	let pending = true;
	const live: Api = (path, body, method) => {
		if (path === "git/ref/heads/main") {
			if (pending) {
				pending = false;
				close();
				git("push", "-q", origin, `${landed}:refs/heads/main`);
				if (branch === "deleted") git("-C", origin, "update-ref", "-d", `refs/heads/${backSync}`);
			}
			return Promise.resolve({ object: { sha: landed } });
		}
		return request(path, body, method);
	};
	expect(await reconcileBackSync(live, repo, stable, true)).toBe("opened");
	expect(writes.map(([path]) => path)).toEqual(["pulls", "pulls"]);
	expect(git("-C", origin, "rev-parse", backSync)).toBe(stable);
});

test("a changing merge or a conflict refreshes only the bot PR, and an opt-out retires it across pushes", async () => {
	const { writes, run } = fake();
	expect(await run()).toBe("opened");
	expect(writes).toEqual([["pulls", expect.objectContaining({ head: backSync, base: "main" })]]);
	expect(git("-C", origin, "rev-parse", backSync)).toBe(stable);
	const old = stable;
	stable = commit("code", "conflicting");
	point("stable", stable);
	expect(await run()).toBe("updated");
	expect(await run()).toBe("nothing");
	expect(git("-C", origin, "show-ref", "--heads")).toBe(`${stable} refs/heads/${backSync}`);
	expect(await run(false)).toBe("closed");
	stable = commit("version", "1.1.0");
	point("stable", stable);
	expect(await run(false)).toBe("nothing");
	expect(await run(true, old)).toBe("superseded");
	expect(writes.slice(1)).toEqual([["pulls/7", { state: "closed" }]]);
});

test("promoting A after main advanced to B closes the obsolete PR even though their tips differ", async () => {
	const { run } = fake();
	await run();
	const promoted = git("commit-tree", `${main}^{tree}`, "-p", root, "-p", main, "-m", "promote A");
	stable = promoted;
	point("stable", stable);
	git("switch", "-q", "main");
	main = commit("later", "B");
	point("main", main);
	expect(git("rev-parse", `${main}^{tree}`)).not.toBe(git("rev-parse", `${stable}^{tree}`));
	expect(await run()).toBe("closed");
	expect(await run()).toBe("nothing");
});

test("equal cherry-picked trees need neither direction, but hidden gitlinks do need back-sync", async () => {
	const { run } = fake();
	git("switch", "-q", "--detach", root);
	commit("code", "new");
	git("commit", "--amend", "-qm", "cherry-picked");
	stable = git("rev-parse", "HEAD");
	point("stable", stable);
	expect(main).not.toBe(stable);
	expect(changes(stable, main)).toBeFalse();
	expect(await run()).toBe("nothing");
	git("update-index", "--add", "--cacheinfo", "160000", root, "dep");
	git("commit", "-qm", "release pin");
	stable = git("rev-parse", "HEAD");
	point("stable", stable);
	expect(await run()).toBe("opened");
	expect(git("-C", origin, "rev-parse", backSync)).toBe(stable);
});

test("a conflict resolution survives reruns until a new stable tip needs syncing", async () => {
	const { run, writes, close } = fake();
	stable = commit("code", "release fix");
	point("stable", stable);
	expect(await run()).toBe("opened");
	expect(git("-C", origin, "rev-parse", backSync)).toBe(stable);
	expect(writes[0]?.[1]).toMatchObject({ body: expect.stringContaining("/quest-iterate") });
	git("switch", "-qc", backSync, stable);
	git("merge", "--no-edit", "-X", "ours", main);
	const resolved = git("rev-parse", "HEAD");
	git("push", "-q", "origin", backSync);
	expect(await run()).toBe("nothing");
	expect(git("-C", origin, "rev-parse", backSync)).toBe(resolved);
	close();
	expect(await run()).toBe("opened");
	expect(git("-C", origin, "rev-parse", backSync)).toBe(resolved);

	git("switch", "-q", "stable");
	stable = commit("version", "1.1.0");
	point("stable", stable);
	expect(await run()).toBe("updated");
	expect(git("-C", origin, "rev-parse", backSync)).toBe(stable);
	expect(writes.map(([path]) => path)).toEqual(["pulls", "pulls"]);
});

test("the workflow entry point runs pinned code outside the repository with the enabled input", async () => {
	const file = join(cwd, "scripts/nightly/back-sync.ts");
	const workflow = readFileSync(join(cwd, ".github/workflows/back-sync.yml"), "utf8");
	expect(workflow).toContain("default: true");
	expect(workflow).toContain("github.ref_protected");
	const env = {
		...process.env,
		GH_TOKEN: "fake",
		GITHUB_EVENT_NAME: "push",
		GITHUB_REF: "refs/heads/stable",
		GITHUB_SHA: stable,
		GITHUB_REPOSITORY: repo,
		GITHUB_STEP_SUMMARY: join(origin, "summary"),
	};
	await served(
		(path) => {
			if (path.startsWith("pulls?")) return [];
			if (path === "git/ref/heads/main") return { object: { sha: main } };
			if (path === "git/ref/heads/stable") return { object: { sha: stable } };
			if (path === "pulls") return {};
			throw new Error(path);
		},
		async (url) => {
			for (const ENABLED of ["false", "true"]) {
				const result = await script(file, { ...env, GITHUB_API_URL: url, ENABLED }, [], "../quest");
				if (result.status !== 0) throw new Error(result.stderr);
			}
		},
	);
	expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toBe("Back-sync · nothing\nBack-sync · opened\n");
});

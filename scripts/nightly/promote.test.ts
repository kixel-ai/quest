import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { scratchDir } from "../../packages/test-support/src/state";
import { mock } from "../shell";
import { script, served } from "./fixture";
import { type Api, git } from "./github";
import { prepare, publish, reconcile, snapshot } from "./promote";

import { changes, promotion, pushSync } from "./sync";

const cwd = process.cwd();
let root: string, main: string, stable: string;
const commit = (path: string, text: string) => {
	writeFileSync(path, text);
	git("add", path);
	git("commit", "-qm", text);
	return git("rev-parse", "HEAD");
};
const point = (branch: string, id: string) => git("update-ref", `refs/remotes/origin/${branch}`, id);
const bot = "quest-sync/main-to-stable";
const repo = "org/repo";
const pr = (tip: string, draft = false, body = "") => ({
	number: 7,
	draft,
	body,
	head: { repo: { full_name: repo }, sha: tip },
	auto_merge: null,
});
beforeEach(() => {
	process.chdir(scratchDir("nightly-promote-"));
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Bot");
	git("config", "user.email", "bot@example.org");
	git("config", "diff.ignoreSubmodules", "all");
	root = commit("code", "old");
	main = commit("code", "new");
	git("switch", "-qc", "stable", root);
	stable = commit("version", "bump");
	point("stable", stable);
	git("switch", "-q", "main");
});
afterEach(() => process.chdir(cwd));

async function exercise({
	green = true,
	cut = "",
	preview = "",
	release = "v1",
	pull = null,
	fail = false,
}: {
	green?: boolean;
	cut?: string;
	preview?: string;
	release?: string;
	pull?: ReturnType<typeof pr> | null;
	fail?: boolean;
} = {}) {
	const writes: unknown[] = [];
	const request: Api = async (path, body, method) => {
		if (body) {
			if (fail) throw new Error("HTTP 503");
			writes.push([method ?? "POST", path, body]);
			return {};
		}
		if (path.startsWith("pulls?state=open&base=stable&head=org%3Aquest-sync%2Fmain-to-stable&"))
			return pull ? [pull] : [];
		if (path.startsWith("releases?")) return [{ draft: false, prerelease: false }];
		if (path === "releases/latest") return { id: 123, tag_name: release };
		throw new Error(path);
	};
	const state = (await snapshot(request, repo, main, !!preview))!;
	const result = prepare(state, { green, cut, preview });
	const action = reconcile(state, green, result);
	await publish(request, state, action, (id, old) => {
		writes.push(["push", id, old]);
		point(bot, id);
	});
	return { action, writes };
}

test("stock retry after the branch moved creates just the missing PR, never auto-merges", async () => {
	await expect(exercise({ fail: true })).rejects.toThrow("503");
	expect((await exercise()).writes).toEqual([
		[
			"POST",
			"pulls",
			{
				head: bot,
				base: "stable",
				title: "Promote main to stable",
				body: expect.stringContaining(main),
				draft: false,
			},
		],
	]);
	expect((await exercise({ pull: pr(main) })).writes).toEqual([]);
	expect((await exercise({ green: false, pull: pr(main) })).writes).toEqual([]);
});
test("current version preview skips, while stable or latest release drift refreshes only the body", async () => {
	const preview = "./preview";
	mock(
		".",
		preview,
		`#!/bin/sh
echo '[{"name":"lib","version":"2.0.0","breaking":true}]'`,
	);
	point(bot, main);
	const { action } = await exercise({ pull: pr(main), preview });
	if (action.kind !== "publish") throw new Error("expected preview");
	expect(action.body).toContain("lib → 2.0.0 **breaking**");
	const pull = pr(main, false, `${action.body.replaceAll("\n", "\r\n")}\r\n\r\nMigration guide`);
	expect((await exercise({ pull, preview })).writes).toEqual([]);
	expect((await exercise({ pull, preview, release: "v2" })).writes).toEqual([
		["PATCH", "pulls/7", { body: expect.stringMatching(/v2[\s\S]*<!-- \/quest-preview -->\r\n\r\nMigration guide$/) }],
	]);
	git("switch", "-q", "stable");
	stable = commit("backport", "fix");
	point("stable", stable);
	expect((await exercise({ pull, preview })).writes).toEqual([
		["PATCH", "pulls/7", { body: expect.stringContaining(stable) }],
	]);
	mock(".", preview, "#!/bin/sh\necho '[]'");
	await expect(exercise({ pull, preview })).rejects.toThrow("Empty version preview");
});
test("both first red and green reverts close A despite a stable-only version bump, and retry failed closes", async () => {
	point(bot, main);
	const pull = pr(main);
	main = commit("code", "old");
	await expect(exercise({ pull, green: false, fail: true })).rejects.toThrow("503");
	for (const green of [false, true])
		expect((await exercise({ pull, green })).writes).toEqual([["PATCH", "pulls/7", { state: "closed" }]]);
	expect((await exercise()).writes).toEqual([]);
});
test("cached red preserves work until stable backports it, even via a merge", async () => {
	point(bot, root);
	const pull = pr(root);
	expect((await exercise({ green: false, pull })).writes).toEqual([]);
	git("switch", "-q", "stable");
	git("merge", "--no-ff", "--no-edit", main);
	point("stable", git("rev-parse", "HEAD"));
	expect((await exercise({ green: false, pull })).action.kind).toBe("close");
	expect((await exercise()).action.kind).toBe("nothing");
});
test("identical cherry-picks need no PR, conflicts and hidden submodule-only changes need manual promotion", async () => {
	git("switch", "-qc", "pick", root);
	commit("code", "new");
	git("commit", "--amend", "-qm", "cherry-pick");
	const picked = git("rev-parse", "HEAD");
	expect(changes(picked, main)).toBeFalse();
	git("switch", "-q", "stable");
	point("stable", commit("code", "conflict"));
	expect((await exercise()).writes[0]).toEqual(["push", main, null]);
	point("stable", picked);
	point(bot, picked);
	git("switch", "-q", "main");
	git("update-index", "--add", "--cacheinfo", "160000", stable, "dep");
	git("commit", "-qm", "pin");
	main = git("rev-parse", "HEAD");
	expect((await exercise({ pull: pr(picked) })).writes[0]).toEqual(["push", main, picked]);
});
function builder(response: unknown, pin = root) {
	mock(
		".",
		"cut",
		`#!/bin/sh
if [ "$1" = lookup ]; then echo '{"dep":"${pin}"}'; else echo '${JSON.stringify(response)}'; fi`,
	);
}
function candidate(pin: string, base = stable, verified = main) {
	git("read-tree", verified);
	git("update-index", "--add", "--cacheinfo", "160000", pin, "dep");
	return git("commit-tree", git("write-tree"), "-p", base, "-p", verified, "-m", "cut");
}
test("cut validates both parents, the exact resolved gitlink, and the builder's inputs before publishing", async () => {
	const cut = "./cut";
	for (const id of [candidate(root, main, stable), candidate(stable)]) {
		builder({ candidate: id, inputs: { dep: root } });
		await expect(exercise({ cut })).rejects.toThrow();
	}
	const id = candidate(root);
	builder({ candidate: id, inputs: { dep: stable } });
	await expect(exercise({ cut })).rejects.toThrow("inputs");
	builder({ candidate: id, inputs: { dep: root }, body: "Dropped backports" });
	expect((await exercise({ cut })).writes).toEqual([
		["push", id, null],
		["POST", "pulls", expect.objectContaining({ draft: true, body: expect.stringContaining("Dropped backports") })],
	]);
	builder({ candidate: candidate(stable), inputs: { dep: stable } }, stable);
	expect((await exercise({ cut, pull: pr(id, true) })).writes[0]).toEqual(["push", expect.any(String), id]);
});
test("cuts preserve reviewed tips and report main or simultaneous drift even on no-change, but red preserves every tip", async () => {
	const cut = "./cut";
	const id = candidate(root);
	point(bot, id);
	const pull = pr(id);
	builder({ noChange: true, inputs: { dep: root } });
	expect((await exercise({ cut, pull })).writes).toEqual([]);
	main = commit("code", "later");
	await expect(exercise({ cut, pull })).rejects.toThrow("drift");
	point("stable", commit("version", "backport"));
	await expect(exercise({ cut, pull })).rejects.toThrow("drift");
	const draft = pr(id, true);
	expect((await exercise({ cut, pull: draft })).action.kind).toBe("close");
	mock(".", "cut", "#!/bin/sh\nexit 1");
	expect((await exercise({ green: false, cut, pull: draft })).writes).toEqual([]);
	await expect(exercise({ cut, pull: draft })).rejects.toThrow();
});
test("a backport alone rebuilds a fresh draft and a candidate identical to stable closes a stale draft", async () => {
	const cut = "./cut";
	const id = candidate(root);
	point(bot, id);
	git("switch", "-q", "stable");
	stable = commit("backport", "later");
	point("stable", stable);
	const next = candidate(root);
	builder({ candidate: next, inputs: { dep: root } });
	expect((await exercise({ cut, pull: pr(id) })).writes).toEqual([
		["PATCH", "pulls/7", { state: "closed" }],
		["push", next, id],
		["POST", "pulls", expect.objectContaining({ draft: true })],
	]);
	stable = git("commit-tree", git("write-tree"), "-p", stable, "-m", "synced");
	point("stable", stable);
	builder({ candidate: candidate(root), inputs: { dep: root } });
	expect((await exercise({ cut, pull: pr(next, true) })).action.kind).toBe("close");
});

test("a moving resolved pin invalidates no-change before closing a draft", async () => {
	const tip = candidate(root, stable, root);
	point(bot, tip);
	mock(
		".",
		"cut",
		`#!/bin/sh
if [ "$1" = build ]; then touch moved; echo '{"noChange":true,"inputs":{"dep":"${root}"}}'
elif [ -f moved ]; then echo '{"dep":"${main}"}'
else echo '{"dep":"${root}"}'; fi`,
	);
	await expect(exercise({ cut: "./cut", pull: pr(tip, true) })).rejects.toThrow("inputs changed");
});

test("rerunning an older green schedule cannot rewind the observed stock promotion", async () => {
	const newer = commit("code", "newer");
	point(bot, newer);
	await expect(exercise({ pull: pr(newer) })).rejects.toThrow("rewind");
	await expect(exercise()).rejects.toThrow("rewind");
	point("stable", main);
	await expect(exercise({ pull: pr(newer) })).rejects.toThrow("rewind");
});

test("stock pushes reject a stale lease even for a fast-forward, and can replace an observed divergent tip", () => {
	const origin = scratchDir("promotion-origin-");
	git("init", "--bare", "-q", origin);
	git("remote", "add", "origin", origin);
	pushSync(promotion, root, null);
	expect(() => pushSync(promotion, main, null)).toThrow();
	expect(() => pushSync(promotion, main, stable)).toThrow();
	expect(git("-C", origin, "rev-parse", bot)).toBe(root);
	pushSync(promotion, stable, root);
	pushSync(promotion, main, stable);
	expect(git("-C", origin, "rev-parse", bot)).toBe(main);
});

test("preview and cut executables cannot traverse or link outside the checkout", async () => {
	const outside = scratchDir("promotion-outside-");
	mock(outside, "preview", "#!/bin/sh\nexit 1");
	const target = join(outside, "preview");
	symlinkSync(target, "link");
	for (const path of [`./${relative(process.cwd(), target)}`, "./link"]) {
		await expect(exercise({ preview: path })).rejects.toThrow("repository executable");
		await expect(exercise({ cut: path })).rejects.toThrow("repository executable");
	}
});

test("prepare and refresh hand a large stock plan across jobs by file and recheck the snapshot", async () => {
	const temp = scratchDir("promotion-");
	point("main", main);
	point(bot, root);
	const origin = scratchDir("promotion-origin-");
	git("init", "--bare", "-q", origin);
	git("remote", "add", "origin", origin);
	pushSync(promotion, root, null);
	const file = join(cwd, "scripts/nightly/promote.ts");
	const body = "📝".repeat(40_000);
	let updated = false;
	await served(
		(path) => {
			if (path.startsWith("actions/runs/11/attempts/1/jobs?"))
				return { jobs: [{ name: `quest-v1 schedule tests root..${main} green 1`, conclusion: "success" }] };
			if (path.startsWith("actions/workflows/")) return { workflow_runs: [] };
			if (path.startsWith("pulls?")) return [pr(root, false, body)];
			if (path === "pulls/7") {
				updated = true;
				return {};
			}
			throw new Error(path);
		},
		async (url) => {
			const env = {
				...process.env,
				GITHUB_API_URL: url,
				GITHUB_REPOSITORY: repo,
				GITHUB_WORKFLOW_REF: "org/repo/.github/workflows/nightly.yml@refs/heads/main",
				GITHUB_EVENT_NAME: "schedule",
				GITHUB_REF: "refs/heads/main",
				GITHUB_SHA: main,
				GITHUB_RUN_ID: "11",
				GITHUB_RUN_ATTEMPT: "1",
				SUITES: '["tests"]',
				GITHUB_OUTPUT: join(temp, "out"),
				GITHUB_STEP_SUMMARY: join(temp, "summary"),
				RUNNER_TEMP: temp,
				PROMOTION_TOKEN: "test",
				PLAN: "invalid",
			};
			expect(await script(file, env, ["prepare"])).toEqual({ status: 0, stderr: "" });
			expect(readFileSync(env.GITHUB_OUTPUT, "utf8")).toBe("action=publish\nartifact=promotion-1\n");
			expect(JSON.parse(readFileSync(join(temp, "promotion/plan.json"), "utf8")).s.pull.body).toBe(body);
			point("stable", root);
			expect((await script(file, env, ["refresh"])).stderr).toContain("inputs moved");
			expect(updated).toBeFalse();
			point("stable", stable);
			const refresh = await script(file, env, ["refresh"]);
			if (refresh.status) throw new Error(refresh.stderr);
			expect(updated).toBeTrue();
			expect(git("-C", origin, "rev-parse", bot)).toBe(main);
		},
	);
});

test("a committed preview input makes the preview mandatory without release-plz", async () => {
	mkdirSync(".github/workflows", { recursive: true });
	main = commit(
		".github/workflows/nightly.yaml",
		"jobs:\n  publish:\n    uses: kixel-ai/quest/.github/workflows/promote.yml@v1\n    with: {preview: ./preview}\n",
	);
	await expect(exercise()).rejects.toThrow("requires a version preview");
});

test("versioned repositories cannot publish a stock promotion with an absent or broken preview", async () => {
	main = commit(".release-plz.toml", "[workspace]");
	await expect(exercise()).rejects.toThrow("requires a version preview");
	await expect(exercise({ cut: "./cut" })).rejects.toThrow("Cuts cannot supply a preview");
	mock(".", "preview", "#!/bin/sh\nexit 1");
	await expect(exercise({ preview: "./preview" })).rejects.toThrow();
	mock(
		".",
		"preview",
		`#!/bin/sh
echo '[{"name":"lib","version":"1.0.0","breaking":false}]'`,
	);
	const first = await exercise({ preview: "./preview" });
	if (first.action.kind !== "publish") throw new Error("expected stock promotion");
	const pull = pr(main, false, first.action.body);
	main = commit("later", "later");
	expect((await exercise({ pull, preview: "./preview" })).writes).toEqual([
		["push", main, pull.head.sha],
		["PATCH", "pulls/7", { body: expect.stringContaining(main) }],
	]);
});

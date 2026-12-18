import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { scratchDir } from "../../test/state";
import { mock } from "../shell";
import { git, type Api } from "./github";
import { changes, snapshot, prepare, reconcile, publish } from "./promote";

const cwd = process.cwd();
let root: string, main: string, stable: string;
const commit = (path: string, text: string) => {
	writeFileSync(path, text);
	git("add", path);
	git("commit", "-qm", text);
	return git("rev-parse", "HEAD");
};
const point = (branch: string, id: string) => git("update-ref", "refs/remotes/origin/" + branch, id);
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

function exercise({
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
	const request: Api = (path, body, method) => {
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
	const state = snapshot(request, repo, main, !!preview)!;
	const result = prepare(state, { green, cut, preview });
	const action = reconcile(state, green, result);
	publish(request, state, action, (id, old) => {
		writes.push(["push", id, old]);
		point(bot, id);
	});
	return { action, writes };
}

test("stock retry after the branch moved creates just the missing PR, never auto-merges", () => {
	expect(() => exercise({ fail: true })).toThrow("503");
	expect(exercise().writes).toEqual([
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
	expect(exercise({ pull: pr(main) }).writes).toEqual([]);
	expect(exercise({ green: false, pull: pr(main) }).writes).toEqual([]);
});
test("current version preview skips, while stable or latest release drift refreshes only the body", () => {
	const preview = "./preview";
	mock(
		".",
		preview,
		`#!/bin/sh
echo '[{"name":"lib","version":"2.0.0","breaking":true}]'`,
	);
	point(bot, main);
	const { action } = exercise({ pull: pr(main), preview });
	if (action.kind !== "publish") throw new Error("expected preview");
	expect(action.body).toContain("lib → 2.0.0 **breaking**");
	const pull = pr(main, false, action.body.replaceAll("\n", "\r\n") + "\r\n\r\nMigration guide");
	expect(exercise({ pull, preview }).writes).toEqual([]);
	expect(exercise({ pull, preview, release: "v2" }).writes).toEqual([
		[
			"PATCH",
			"pulls/7",
			{ body: expect.stringMatching(/v2[\s\S]*<!-- \/quest-preview -->\r\n\r\nMigration guide$/) },
		],
	]);
	git("switch", "-q", "stable");
	stable = commit("backport", "fix");
	point("stable", stable);
	expect(exercise({ pull, preview }).writes).toEqual([
		["PATCH", "pulls/7", { body: expect.stringContaining(stable) }],
	]);
	mock(".", preview, "#!/bin/sh\necho '[]'");
	expect(() => exercise({ pull, preview })).toThrow("Empty version preview");
});
test("both first red and green reverts close A despite a stable-only version bump, and retry failed closes", () => {
	point(bot, main);
	const pull = pr(main);
	main = commit("code", "old");
	expect(() => exercise({ pull, green: false, fail: true })).toThrow("503");
	for (const green of [false, true])
		expect(exercise({ pull, green }).writes).toEqual([["PATCH", "pulls/7", { state: "closed" }]]);
	expect(exercise().writes).toEqual([]);
});
test("cached red preserves work until stable backports it, even via a merge", () => {
	point(bot, root);
	const pull = pr(root);
	expect(exercise({ green: false, pull }).writes).toEqual([]);
	git("switch", "-q", "stable");
	git("merge", "--no-ff", "--no-edit", main);
	point("stable", git("rev-parse", "HEAD"));
	expect(exercise({ green: false, pull }).action.kind).toBe("close");
	expect(exercise().action.kind).toBe("nothing");
});
test("identical cherry-picks need no PR, conflicts and hidden submodule-only changes need manual promotion", () => {
	git("switch", "-qc", "pick", root);
	commit("code", "new");
	git("commit", "--amend", "-qm", "cherry-pick");
	const picked = git("rev-parse", "HEAD");
	expect(changes(picked, main)).toBeFalse();
	git("switch", "-q", "stable");
	point("stable", commit("code", "conflict"));
	expect(exercise().writes[0]).toEqual(["push", main, null]);
	point("stable", picked);
	point(bot, picked);
	git("switch", "-q", "main");
	git("update-index", "--add", "--cacheinfo", "160000", stable, "dep");
	git("commit", "-qm", "pin");
	main = git("rev-parse", "HEAD");
	expect(exercise({ pull: pr(picked) }).writes[0]).toEqual(["push", main, picked]);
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
test("cut validates both parents, the exact resolved gitlink, and the builder's inputs before publishing", () => {
	const cut = "./cut";
	for (const id of [candidate(root, main, stable), candidate(stable)]) {
		builder({ candidate: id, inputs: { dep: root } });
		expect(() => exercise({ cut })).toThrow();
	}
	const id = candidate(root);
	builder({ candidate: id, inputs: { dep: stable } });
	expect(() => exercise({ cut })).toThrow("inputs");
	builder({ candidate: id, inputs: { dep: root }, body: "Dropped backports" });
	expect(exercise({ cut }).writes).toEqual([
		["push", id, null],
		["POST", "pulls", expect.objectContaining({ draft: true, body: expect.stringContaining("Dropped backports") })],
	]);
	builder({ candidate: candidate(stable), inputs: { dep: stable } }, stable);
	expect(exercise({ cut, pull: pr(id, true) }).writes[0]).toEqual(["push", expect.any(String), id]);
});
test("cuts preserve reviewed tips and report main or simultaneous drift even on no-change, but red preserves every tip", () => {
	const cut = "./cut";
	const id = candidate(root);
	point(bot, id);
	const pull = pr(id);
	builder({ noChange: true, inputs: { dep: root } });
	expect(exercise({ cut, pull }).writes).toEqual([]);
	main = commit("code", "later");
	expect(() => exercise({ cut, pull })).toThrow("drift");
	point("stable", commit("version", "backport"));
	expect(() => exercise({ cut, pull })).toThrow("drift");
	const draft = pr(id, true);
	expect(exercise({ cut, pull: draft }).action.kind).toBe("close");
	mock(".", "cut", "#!/bin/sh\nexit 1");
	expect(exercise({ green: false, cut, pull: draft }).writes).toEqual([]);
	expect(() => exercise({ cut, pull: draft })).toThrow();
});
test("a backport alone rebuilds a fresh draft and a candidate identical to stable closes a stale draft", () => {
	const cut = "./cut";
	const id = candidate(root);
	point(bot, id);
	git("switch", "-q", "stable");
	stable = commit("backport", "later");
	point("stable", stable);
	const next = candidate(root);
	builder({ candidate: next, inputs: { dep: root } });
	expect(exercise({ cut, pull: pr(id) }).writes).toEqual([
		["PATCH", "pulls/7", { state: "closed" }],
		["push", next, id],
		["POST", "pulls", expect.objectContaining({ draft: true })],
	]);
	stable = git("commit-tree", git("write-tree"), "-p", stable, "-m", "synced");
	point("stable", stable);
	builder({ candidate: candidate(root), inputs: { dep: root } });
	expect(exercise({ cut, pull: pr(next, true) }).action.kind).toBe("close");
});

test("a moving resolved pin invalidates no-change before closing a draft", () => {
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
	expect(() => exercise({ cut: "./cut", pull: pr(tip, true) })).toThrow("inputs changed");
});

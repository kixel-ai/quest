// Offline regressions for Release's plan: what ships, and the next version, each `next` test in a fresh repository.

import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { scratchDir } from "../../packages/test-support/src/state";
import { mock, run } from "../shell";
import {
	type Bump,
	next,
	REQUIRED_ASSETS,
	type ReleaseInfo,
	redSuites,
	rollback,
	ships,
	yankedAbove,
} from "./release-plan";

test("ships what a release builds, checks, or publishes", () => {
	for (const path of [
		"packages/cli/src/main.ts",
		"packages/core/package.json",
		"packages/cli/assets/skills/x/SKILL.md",
		"packages/cli/bunfig.toml",
		"nix/package.nix",
		"scripts/release/installer.sh",
		"package.json",
		"bun.lock",
		"bunfig.toml",
		"tsconfig.json",
		"flake.nix",
		"flake.lock",
		".github/workflows/release.yml",
		".github/workflows/rollback-release.yml",
		".github/workflows/install-check.yml",
		".github/workflows/gate-macos.yml",
		".github/workflows/platform.yml",
		".github/workflows/batch.yml",
		".github/workflows/promote.yml",
		".github/workflows/back-sync.yml",
		".github/workflows/npm-publish.yml",
		".github/workflows/ci-alert.yml",
		".github/workflows/nix-cache-publish.yml",
		"packages/land/src/land-checks.ts",
		".github/actions/setup-nix/action.yml",
	])
		expect([path, ships([path])]).toEqual([path, true]);
	for (const path of [
		"README.md",
		"quest/m0/x.md",
		"packages/cli/test/cli.test.ts",
		"docs/windows.md",
		".github/workflows/check.yml",
		"package.json.bak",
		"srcs/x.ts",
	])
		expect([path, ships([path])]).toEqual([path, false]);
	expect(ships(["README.md", "packages/cli/src/main.ts"])).toBe(true);
});

const assets = REQUIRED_ASSETS.map((name) => ({ name, state: "uploaded" }));

function release(tag_name: string, extra: Partial<ReleaseInfo> = {}): ReleaseInfo {
	return { id: 1, tag_name, name: tag_name, body: null, draft: false, prerelease: false, assets, ...extra };
}

test("rollback selects the greatest earlier stable release and preserves existing notes", () => {
	const latest = "v1.11.0";
	const notes = "Rolled-back: true\nOriginal notes\n";
	const releases = [
		release("v1.10.0"),
		release("v1.10.1", { prerelease: true }),
		release("v1.10.2", { draft: true }),
		release("v1.10.3", { name: "[yanked] v1.10.3" }),
		release("v1.10.4", { body: "notes\r\nRolled-back: true\r\n" }),
		release(latest, { body: "Original notes\n" }),
		release("v1.9.9"),
		release("v1.12.0"),
		release("vNext"),
	];
	expect(rollback(latest, latest, "", releases)).toEqual({ target: "v1.10.0", notes });
	expect(rollback("v1.12.0", latest, "", [release(latest, { body: notes })])).toEqual({ target: "", notes });
	expect(rollback("v1.12.0", latest, "v1.9.9", releases)).toEqual({ target: "v1.9.9", notes });
});

test("rejects invalid tags, drafts, yanks, self-promotion, and incomplete uploads", () => {
	const bad = release("v2.0.0");
	const plan = (prior: ReleaseInfo, requested = "v1.0.0") =>
		rollback(bad.tag_name, bad.tag_name, requested, [prior, bad]);
	for (const tag of ["v2.0.0", "v7.0.0", "--latest", "v1.0.0-rc", "v1.0.0\n"])
		expect(() => plan(release("v1.0.0"), tag)).toThrow();
	for (const extra of [
		{ draft: true },
		{ prerelease: true },
		{ name: "[yanked] v1.0.0" },
		{ body: "Rolled-back: true" },
	]) {
		expect(() => plan(release("v1.0.0", extra))).toThrow("eligible");
	}
	for (const asset of assets) {
		const incomplete = assets.map((a) => (a === asset ? { ...a, state: "starter" } : a));
		expect(() => plan(release("v1.0.0", { assets: incomplete }), "")).toThrow(asset.name);
	}
	// A rollback never rolls forward, even when asked to.
	expect(() => rollback("v2.0.0", "v2.0.0", "v2.0.1", [bad, release("v2.0.1")])).toThrow("eligible");
	expect(() => rollback("v2.0.0", "bad", "", [])).toThrow("vX.Y.Z");
	expect(() => rollback("v2.0.0", "v2.0.0", "", [bad])).toThrow("eligible");
});

test("planning a yank again finishes it, and never moves latest once it is done", () => {
	const bad = release("v2.0.0", { prerelease: true, name: "[yanked] v2.0.0", body: "Rolled-back: true\n" });
	const releases = [release("v1.0.0"), release("v1.1.0"), bad, release("v2.0.1")];
	const again = (latest: string, requested = "") => rollback(latest, "v2.0.0", requested, releases).target;
	expect(again("")).toBe("v1.1.0");
	expect(again("v1.0.0")).toBe("v1.1.0");
	expect(again("v1.0.0", "v1.0.0")).toBe("v1.0.0");
	expect(again("v2.0.1")).toBe("");
	// An unyanked release that is not latest leaves latest alone, even with none.
	expect(rollback("", "v2.0.1", "", releases).target).toBe("");
	expect(() => again("nightly")).toThrow("invalid latest");
});

test("either marker above latest pauses the schedule until a higher fix ships", () => {
	for (const marker of [{ name: "[yanked] v1.10.0" }, { body: "Notes\r\nRolled-back: true\r\n" }]) {
		const releases = [release("v1.10.0", { ...marker, prerelease: true })];
		for (const tag of ["", "v1.9.99"]) expect(yankedAbove(tag, releases)).toBe("v1.10.0");
		for (const tag of ["v1.10.0", "v1.10.1", "v2.0.0"]) expect(yankedAbove(tag, releases)).toBe("");
	}
	expect(
		yankedAbove("v1.0.0", [
			release("v2.0.0", { body: "Not Rolled-back: true" }),
			release("v3.0.0", { draft: true, body: "Rolled-back: true" }),
		]),
	).toBe("");
	const yanks = ["v1.2.0", "v1.10.0", "v1.9.0"].map((tag) => release(tag, { name: `[yanked] ${tag}` }));
	expect(yankedAbove("v1.0.0", yanks)).toBe("v1.10.0");
	expect(() => yankedAbove("latest", [])).toThrow();
});

const { YAML } = (globalThis as unknown as { Bun: { YAML: { parse(text: string): unknown } } }).Bun;
function step(workflow: string, job: string, name: string) {
	const text = readFileSync(new URL(`../../.github/workflows/${workflow}.yml`, import.meta.url), "utf8");
	const { jobs } = YAML.parse(text) as { jobs: Record<string, { steps: { name: string; run: string }[] }> };
	return jobs[job]!.steps.find((s) => s.name === name)!.run;
}

function route(source: string, branch: string, event: string, scheduled = false, protectedRef = true) {
	const env = {
		PATH: process.env.PATH,
		GITHUB_OUTPUT: join(scratchDir("release-route-"), "output"),
		GITHUB_REF: `refs/heads/${branch}`,
		GITHUB_REF_PROTECTED: String(protectedRef),
		GITHUB_EVENT_NAME: event,
		SOURCE: source,
		SCHEDULED: String(scheduled),
	};
	const shell = (script: string) => run("bash", ["-eo", "pipefail", "-c", script], env);
	writeFileSync(env.GITHUB_OUTPUT, "");
	const release = shell(step("release", "route", "Select the release branch"));
	const rollback = shell(step("rollback-release", "validate", "Require the release branch"));
	const { mode, event: effective } = Object.fromEntries(
		readFileSync(env.GITHUB_OUTPUT, "utf8")
			.trim()
			.split("\n")
			.map((line) => line.split("=")),
	);
	return { status: release.status, mode, event: effective, rollback: rollback.status };
}

test("one publisher and rollback ref throughout bootstrap, promotion and cutover", () => {
	// Before stable exists, even a lookup of that branch would break the daily release.
	for (const source of ["", "main", "stable"]) {
		const active = source || "main";
		expect(route(source, "main", "schedule")).toMatchObject({
			status: 0,
			mode: active === "main" ? "publish" : "dispatch",
			event: "schedule",
		});
		for (const branch of ["main", "stable"]) {
			const manual = route(source, branch, "workflow_dispatch");
			if (branch === active)
				expect(manual).toEqual({ status: 0, mode: "publish", event: "workflow_dispatch", rollback: 0 });
			else expect(manual).toMatchObject({ status: 1, rollback: 1 });
		}
		expect(route(source, active, "workflow_dispatch", false, false)).toMatchObject({ status: 1, rollback: 1 });
		expect(route(source, "topic", "workflow_dispatch")).toMatchObject({ mode: "check", rollback: 1 });
	}
	expect(route("stabel", "main", "schedule")).toMatchObject({ status: 1, rollback: 1 });
	expect(route("main", "stable", "workflow_dispatch", true).status).toBe(1);
});

test("the daily dispatcher waits for exactly its child and propagates dispatch, ID and publish failures", () => {
	const dir = scratchDir("dispatch-");
	mock(
		dir,
		"gh",
		`#!/usr/bin/env bash
case "$*" in
  "api repos/example/project/actions/workflows/release.yml/dispatches -f ref=stable -F inputs[scheduled]=true -F return_run_details=true")
    echo "$RESPONSE"; exit "$DISPATCH" ;;
  "run watch 451 --exit-status --compact --interval "*) echo watched; exit "$WATCH" ;;
  *) exit 2 ;;
esac`,
	);
	const dispatch = (response: string, post = 0, watch = 0) =>
		run("bash", ["-eo", "pipefail", "-c", step("release", "dispatch", "Dispatch and wait for stable")], {
			PATH: `${dir}:${process.env.PATH}`,
			GH_REPO: "example/project",
			RESPONSE: response,
			DISPATCH: String(post),
			WATCH: String(watch),
		});
	const ok = JSON.stringify({ workflow_run_id: 451 });
	expect(dispatch(ok)).toMatchObject({ status: 0, stdout: expect.stringContaining("watched") });
	expect(dispatch(ok, 0, 7).status).toBe(7);
	expect(dispatch(ok, 1).status).not.toBe(0);
	for (const bad of ["", "{}", '{"workflow_run_id":"451"}', "not JSON"]) expect(dispatch(bad).status).not.toBe(0);
});

test("a scheduled stable dispatch stays paused at plan and stage after a yank, a manual dispatch publishes the fix", () => {
	const dir = scratchDir("release-steps-");
	mkdirSync(join(dir, "release"));
	symlinkSync(fileURLToPath(new URL("../", import.meta.url)), join(dir, "scripts"), "junction");
	const log = join(dir, "log");
	const output = join(dir, "output");
	const pages = join(dir, "pages");
	mock(
		dir,
		"gh",
		`#!/usr/bin/env bash
case "$*" in
  "api repos/example/project/releases/latest --jq .tag_name") echo "$LATEST" ;;
  "api --paginate --slurp repos/example/project/releases?per_page=100") cat "$RUNNER_TEMP/pages" ;;
  "api -X DELETE "*) echo "$*" >>"$RUNNER_TEMP/log" ;;
  "release edit "*) echo "$*" >>"$RUNNER_TEMP/log"; if [[ $* == *--notes-file* ]]; then cat >"$RUNNER_TEMP/notes"; fi ;;
  "release create "*) echo "$*" >>"$RUNNER_TEMP/log" ;;
  *) exit 2 ;;
esac`,
	);
	const env = {
		PATH: `${dir}:${process.env.PATH}`,
		GH_REPO: "example/project",
		RUNNER_TEMP: dir,
		GITHUB_OUTPUT: output,
		LATEST: "v1.1.0",
		BAD_TAG: "v1.1.0",
		REQUESTED_TARGET: "",
		RELEASED: "v1.0.0",
		TAG: "v1.2.0",
		GITHUB_REF: "refs/heads/stable",
		MODE: "publish",
		EVENT: route("stable", "stable", "workflow_dispatch", true).event!,
	};
	const execute = (script: string) => run("bash", ["-eo", "pipefail", "-c", script], env, { cwd: dir });
	const yank = step("rollback-release", "rollback", "Validate and roll back the release");
	const publish = step("release", "publish", "Publish the GitHub release");
	const good = release("v1.0.0");
	const bad = release(env.BAD_TAG, { body: "Release notes\n" });
	writeFileSync(pages, JSON.stringify([[bad], [{ ...good, assets: [] }]]));
	expect(execute(yank).status).not.toBe(0);
	expect(existsSync(log)).toBe(false);
	writeFileSync(pages, JSON.stringify([[bad], [good]]));
	expect(execute(yank)).toMatchObject({ status: 0 });
	expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
		`release edit v1.1.0 --prerelease --title [yanked] v1.1.0 --notes-file -`,
		"release edit v1.0.0 --latest",
	]);
	expect(readFileSync(join(dir, "notes"), "utf8")).toBe("Rolled-back: true\nRelease notes\n");
	env.LATEST = env.RELEASED;
	writeFileSync(pages, JSON.stringify([[good], [{ ...bad, prerelease: true, name: "[yanked] v1.1.0" }]]));
	expect(execute(step("release", "build", "Plan the release")).status).toBe(0);
	expect(readFileSync(output, "utf8")).toBe("build=false\nrelease=false\n");
	expect(execute(publish).status).toBe(0);
	expect(readFileSync(log, "utf8")).not.toContain("release create");
	expect(readFileSync(output, "utf8")).not.toContain("published=true");
	writeFileSync(pages, "invalid");
	expect(execute(publish).status).not.toBe(0);
	// The manual fix ships during the pause, replacing only its own version's draft.
	const drafts = [release(env.TAG, { id: 7, draft: true }), release("v1.3.0", { id: 8, draft: true })];
	writeFileSync(pages, JSON.stringify([[good, ...drafts], [{ ...bad, prerelease: true, name: "[yanked] v1.1.0" }]]));
	env.EVENT = route("stable", "stable", "workflow_dispatch", false).event!;
	// Unless latest moved since its plan.
	env.LATEST = "v0.9.0";
	expect(execute(publish)).toMatchObject({ status: 1, stderr: expect.stringContaining("latest moved") });
	expect(readFileSync(log, "utf8")).not.toMatch(/DELETE|release create/);
	env.LATEST = env.RELEASED;
	expect(execute(publish).status).toBe(0);
	const published = readFileSync(log, "utf8");
	expect(published.match(/DELETE .*/g)).toEqual(["DELETE repos/example/project/releases/7"]);
	expect(published).toContain("release create v1.2.0");
	expect(readFileSync(output, "utf8")).toContain("published=true");
	// A fix that only reverts the yanked release matches the restored one, and still ships.
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
	git("init", "--quiet");
	for (const [key, value] of [
		["user.name", "test"],
		["user.email", "test@example.com"],
		["commit.gpgSign", "false"],
		["tag.gpgSign", "false"],
	])
		git("config", key!, value!);
	const source = "packages/cli/src/a.ts";
	mkdirSync(dirname(join(dir, source)), { recursive: true });
	for (const tag of [env.RELEASED, env.BAD_TAG]) {
		writeFileSync(join(dir, source), tag);
		git("add", source);
		git("commit", "--quiet", "-m", tag);
		git("tag", tag);
	}
	git("revert", "--no-edit", "HEAD");
	writeFileSync(output, "");
	const head = git("rev-parse", "HEAD");
	git("update-ref", "refs/remotes/origin/main", head);
	Object.assign(env, { GITHUB_SHA: head, BUMP: "patch" });
	const plan = step("release", "build", "Plan the release");
	expect(execute(plan)).toMatchObject({ status: 0 });
	expect(readFileSync(output, "utf8")).toBe("build=true\nrelease=true\nreleased=v1.0.0\nversion=1.1.1\n");
	const red = "quest/m0/red/windows.md";
	mkdirSync(dirname(join(dir, red)), { recursive: true });
	writeFileSync(join(dir, red), "failure");
	git("add", red);
	git("commit", "--quiet", "-m", "nightly failed on main after promotion");
	git("update-ref", "refs/remotes/origin/main", "HEAD");
	expect(execute(plan).stderr).toContain(red);
	Object.assign(env, { ALLOW_RED_SUITES: "true" });
	expect(execute(plan).status).toBe(0);
	env.EVENT = "schedule";
	writeFileSync(pages, JSON.stringify([[good]]));
	// A scheduled run cannot opt out of the gate, even with a forged manual override.
	env.LATEST = env.BAD_TAG;
	expect(execute(plan).stderr).toContain(red);
	Object.assign(env, { GITHUB_SHA: git("rev-parse", "HEAD") });
	git("update-ref", "refs/remotes/origin/main", head);
	expect(execute(plan).stderr).toContain(red);
	Object.assign(env, { GITHUB_SHA: env.RELEASED });
	expect(execute(plan).stderr).toContain("does not contain latest");
});

describe("next", () => {
	let repo = "";
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
	let edits = 0;
	const commit = (path: string, message: string) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		appendFileSync(join(repo, path), `${++edits}\n`);
		git("add", path);
		git("commit", "--quiet", "-m", message);
	};
	const plan = (released: string, head: string, bump: Bump = "patch") => {
		const { version, release } = next(released, head, bump, repo);
		return `${version} ${release}`;
	};

	beforeEach(() => {
		repo = scratchDir("release-plan-");
		git("init", "--quiet");
		git("config", "user.name", "test");
		git("config", "user.email", "test@example.com");
		// A signing setup in the user's config would sign each tag, opening an editor for its message.
		git("config", "commit.gpgSign", "false");
		git("config", "tag.gpgSign", "false");
	});

	test("bumps the greatest release tag", () => {
		// Nothing released or tagged yet.
		commit("README.md", "docs: start");
		expect(plan("", "HEAD")).toBe("0.0.1 false");
		commit("packages/cli/src/a.ts", "feat: ship");
		expect(plan("", "HEAD")).toBe("0.0.1 true");
		expect(plan("", "HEAD", "minor")).toBe("0.1.0 true");
		expect(plan("", "HEAD", "major")).toBe("1.0.0 true");

		git("tag", "v0.1.0");
		expect(plan("v0.1.0", "HEAD")).toBe("0.1.1 false");
		// A `!` subject is informational: only an explicit bump leaves patch.
		commit("README.md", "feat(docs)!: only docs");
		expect(plan("v0.1.0", "HEAD")).toBe("0.1.1 false");
		commit("packages/cli/assets/x.md", "fix(skills): ship a skill");
		expect(plan("v0.1.0", "HEAD")).toBe("0.1.1 true");
		expect(plan("v0.1.0", "HEAD", "minor")).toBe("0.2.0 true");
		expect(plan("v0.1.0", "HEAD", "major")).toBe("1.0.0 true");

		// A tag whose release never published is skipped, as are prerelease and odd tags.
		git("tag", "v0.2.0");
		git("tag", "v0.9.0-rc.1");
		git("tag", "vnext");
		expect(plan("v0.1.0", "HEAD")).toBe("0.2.1 true");
		expect(plan("v0.1.0", "HEAD", "minor")).toBe("0.3.0 true");
		expect(plan("v0.1.0", "HEAD", "major")).toBe("1.0.0 true");
		commit("packages/cli/src/b.ts", "fix: patch");
		expect(plan("v0.2.0", "HEAD")).toBe("0.2.1 true");
		commit("packages/cli/src/b.ts", "refactor!: break");
		expect(plan("v0.1.0", "HEAD")).toBe("0.2.1 true");

		// A release at or past the head leaves nothing to release.
		git("tag", "v0.3.0");
		expect(plan("v0.3.0", "HEAD")).toBe("0.3.1 false");
		expect(plan("v0.3.0", "HEAD~1")).toBe("0.3.1 false");

		// The CLI bundles the server's shared modules and the protocol, not the rest of the server or the cache Worker.
		commit("packages/server/src/ui/app.ts", "fix(server): page");
		expect(plan("v0.3.0", "HEAD")).toBe("0.3.1 false");
		commit("packages/cache/src/tasks.ts", "fix(cache): admit");
		expect(plan("v0.3.0", "HEAD")).toBe("0.3.1 false");
		commit("packages/protocol/src/crypto.ts", "fix(protocol): key");
		expect(plan("v0.3.0", "HEAD")).toBe("0.3.1 true");

		// After 1.0, `!` still stays on patch, and explicit bumps reset the lower parts. Tags compare numerically.
		git("tag", "v1.4.2");
		git("tag", "v1.10.0-rc.1");
		commit("packages/cli/src/c.ts", 'fix: handle "a!: b"');
		expect(plan("v1.4.2", "HEAD")).toBe("1.4.3 true");
		commit("nix/package.nix", "build(nix)!: change");
		expect(plan("v1.4.2", "HEAD")).toBe("1.4.3 true");
		expect(plan("v1.4.2", "HEAD", "minor")).toBe("1.5.0 true");
		expect(plan("v1.4.2", "HEAD", "major")).toBe("2.0.0 true");
		git("tag", "v1.10.0");
		expect(plan("v1.10.0", "HEAD")).toBe("1.10.1 false");

		// Moving a file out of a shipping path ships, though git would report only the destination.
		git("tag", "v2.0.0");
		mkdirSync(join(repo, "docs"));
		git("mv", "packages/cli/src/c.ts", "docs/c.ts");
		git("commit", "--quiet", "-m", "docs: move");
		expect(plan("v2.0.0", "HEAD")).toBe("2.0.1 true");
	});

	test("judges the net change, merge edits included", () => {
		commit("packages/cli/src/a.ts", "feat: ship");
		commit("README.md", "docs: start");
		git("tag", "v1.0.0");
		commit("packages/cli/src/a.ts", "fix: break");
		expect(plan("v1.0.0", "HEAD")).toBe("1.0.1 true");
		git("revert", "--no-edit", "HEAD");
		expect(plan("v1.0.0", "HEAD")).toBe("1.0.1 false");
		// A merge commit's own edit is in neither parent.
		const main = git("branch", "--show-current").trim();
		git("checkout", "--quiet", "-b", "side");
		commit("docs/side.md", "docs: side");
		git("checkout", "--quiet", main);
		commit("docs/main.md", "docs: main");
		git("merge", "--quiet", "--no-commit", "--no-ff", "side");
		commit("packages/cli/src/a.ts", "Merge branch side");
		expect(plan("v1.0.0", "HEAD")).toBe("1.0.1 true");
	});

	test("reads workspaces' optional and peer packages, and skips other workspaces", () => {
		const lock = (optional: string, peer: string) => {
			const packages = {
				native: [`native@${optional}`, "", {}],
				host: [`host@${peer}`, "", {}],
			};
			const workspaces = {
				"": { name: "quest", devDependencies: { "@example/tools": "workspace:*" } },
				"packages/cli": {
					name: "@example/cli",
					optionalDependencies: { native: "^1.0.0" },
					peerDependencies: { host: "^1.0.0", absent: "*" },
				},
				"packages/tools": { name: "@example/tools" },
			};
			writeFileSync(join(repo, "bun.lock"), JSON.stringify({ lockfileVersion: 2, workspaces, packages }));
			git("add", "bun.lock");
			git("commit", "--quiet", "--allow-empty", "-m", "build: lock");
		};
		lock("1.0.0", "1.0.0");
		git("tag", "v1.0.0");
		lock("1.1.0", "1.0.0");
		expect(plan("v1.0.0", "HEAD")).toBe("1.0.1 true");
		lock("1.1.0", "1.1.0");
		expect(plan("HEAD~1", "HEAD")).toBe("1.0.1 true");
	});

	test("ships a lockfile change only where the CLI resolves differently", () => {
		// A published workspace lockfile with a scoped package that resolves a nested dependency.
		const lock = (cache: string, transitive: string) =>
			writeFileSync(
				join(repo, "bun.lock"),
				`{
  "lockfileVersion": 2,
  "workspaces": {
    "": { "name": "quest" },
    "packages/cli": { "name": "@example/cli", "dependencies": { "@example/core": "workspace:*" } },
    "packages/core": { "name": "@example/core", "dependencies": { "@scope/reader": "1.0.0" } },
    "packages/cache": { "name": "@example/cache", "dependencies": { "transitive": "1.0.0" } },
  },
  "packages": {
    "@scope/reader": ["@scope/reader@1.0.0", "", { "dependencies": { "transitive": "^1.0.0" } }],
    "transitive": ["transitive@2.0.0", "", {}],
    "@scope/reader/transitive": ["transitive@${transitive}", "", {}],
    "packages/cache": ["@kixel-ai/quest-cache@${cache}", "", {}],
  },
}
`,
			);
		commit("README.md", "docs: start");
		lock("1.0.0", "1.0.0");
		git("add", "bun.lock");
		git("commit", "--quiet", "-m", "build: lock the workspace");
		// With nothing released, any lockfile counts.
		expect(plan("", "HEAD")).toBe("0.0.1 true");
		git("tag", "v2.0.1");
		lock("1.1.0", "1.0.0");
		mkdirSync(join(repo, "packages/cache"), { recursive: true });
		writeFileSync(join(repo, "packages/cache/package.json"), "{}\n");
		git("add", "bun.lock", "packages/cache/package.json");
		git("commit", "--quiet", "-m", "build(cache): bump a cache-only dependency");
		expect(plan("v2.0.1", "HEAD")).toBe("2.0.2 false");
		lock("1.2.0", "1.0.0");
		git("commit", "--quiet", "-am", "build(cache): refresh only a cache resolution");
		expect(plan("v2.0.1", "HEAD")).toBe("2.0.2 false");
		lock("1.3.0", "1.1.0");
		git("commit", "--quiet", "-am", "build: update both the cache and a CLI transitive dependency");
		expect(plan("v2.0.1", "HEAD")).toBe("2.0.2 true");
		lock("1.3.0", "1.2.0");
		git("commit", "--quiet", "-am", "build: refresh a CLI resolution");
		expect(plan("HEAD~1", "HEAD")).toBe("2.0.2 true");
	});

	test("prints the plan, and refuses bad arguments", () => {
		const cli = (...args: string[]) =>
			run(
				process.execPath,
				["--no-env-file", fileURLToPath(new URL("release-plan.ts", import.meta.url)), ...args],
				process.env,
				{ cwd: repo },
			);
		commit("packages/cli/src/a.ts", "feat: ship");
		git("tag", "v1.0.0");
		commit("README.md", "docs: after");
		expect(cli("next", "v1.0.0", "HEAD", "minor")).toMatchObject({
			status: 0,
			stdout: "version=1.1.0\nrelease=false\n",
		});
		expect(cli("next", "", "HEAD")).toMatchObject({ status: 0, stdout: "version=1.0.1\nrelease=true\n" });
		for (const args of [
			[],
			["ships"],
			["next", "v1.4.2"],
			["next", "v1.4.2", "HEAD", ""],
			["next", "v1.4.2", "HEAD", "Minor"],
			["next", "v1.4.2", "HEAD", "breaking"],
			["next", "v1.4.2", "HEAD", "1"],
			["next", "v1.4.2", "HEAD", "patch", "extra"],
			["next", "v1.4.2", "HEAD", "patch", "--unknown"],
			["next", "v1.4.2", "HEAD", "--allow-red-suites", "--skip-red-suite-gate"],
		])
			expect([args, cli(...args).status]).toEqual([args, 2]);
	});

	test("blocks an open red suite unless explicitly overridden", () => {
		commit("packages/cli/src/red-suite-gate.ts", "fix: ship a release change");
		commit("quest/m0/red/windows-test.md", "test: record a red suite");
		expect(redSuites("HEAD", repo)).toEqual(["quest/m0/red/windows-test.md"]);
		expect(() => next("", "HEAD", "patch", repo)).toThrow("windows-test.md");
		expect(next("", "HEAD", "patch", repo, { allowRedSuites: true })).toEqual({ version: "0.0.1", release: true });
		expect(next("", "HEAD", "patch", repo, { enforceRedSuites: false })).toEqual({ version: "0.0.1", release: true });
		commit("quest/m0/red/README.md", "docs: describe the red suite");
		expect(redSuites("HEAD", repo)).toEqual(["quest/m0/red/windows-test.md"]);
	});
});

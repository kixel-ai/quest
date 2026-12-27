// Offline regressions for Release's plan: what ships, and the next version, each `next` test in a fresh repository.

import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { scratchDir } from "../../packages/test-support/src/state";
import { run } from "../shell";
import { type Bump, next, redSuites, ships } from "./release-plan";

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
		".github/workflows/install-check.yml",
		".github/workflows/gate-macos.yml",
		".github/workflows/platform.yml",
		".github/workflows/batch.yml",
		".github/workflows/promote.yml",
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

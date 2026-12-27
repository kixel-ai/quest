import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { branchCheckout, worktreeLocation } from "../src/pr/worktree-root";
import { configDirectory } from "../src/sys/user-config";
import { initRepository, tempDir } from "./fixture";

const BRANCH = "quest/m0/example";

function namespace(main: string): string {
	return `${basename(main)}-${createHash("sha256").update(main).digest("hex").slice(0, 8)}`;
}

describe("worktree root", () => {
	test("a checkout alias and its native path share the same worktree namespace", () => {
		const main = initRepository();
		const alias = join(tempDir(), "alias");
		symlinkSync(main, alias, "junction");
		const root = join(main, "worktrees");
		mkdirSync(root);
		const location = worktreeLocation(alias, BRANCH, { QUEST_WORKTREES_DIR: join(alias, "worktrees") });
		expect(location).toEqual(worktreeLocation(main, BRANCH, { QUEST_WORKTREES_DIR: root }));
		expect(location.insideMain).toBe(true);
	});

	test("uses the default root and stable branch name", () => {
		const main = initRepository();
		const location = worktreeLocation(main, BRANCH, { XDG_CONFIG_HOME: tempDir() });
		expect(location).toEqual({ path: join(main, ".worktrees", branchCheckout(BRANCH)), insideMain: true });
	});

	test("uses the environment root and namespaces each repository", () => {
		const main = initRepository();
		const root = tempDir();
		const location = worktreeLocation(main, BRANCH, { QUEST_WORKTREES_DIR: root });
		expect(location).toEqual({
			path: join(root, namespace(main), branchCheckout(BRANCH)),
			insideMain: false,
		});
		expect(existsSync(join(root, namespace(main)))).toBe(true);
	});

	test("keeps same-named branches separate for different repositories", () => {
		const root = tempDir();
		const first = initRepository(join(tempDir(), "repo"));
		const second = initRepository(join(tempDir(), "repo"));
		const firstPath = worktreeLocation(first, BRANCH, { QUEST_WORKTREES_DIR: root }).path;
		const secondPath = worktreeLocation(second, BRANCH, { QUEST_WORKTREES_DIR: root }).path;
		expect(firstPath).not.toBe(secondPath);
	});

	test("recognizes a configured root beneath the main checkout", () => {
		const main = initRepository();
		const root = join(main, "external");
		mkdirSync(root);
		expect(worktreeLocation(main, BRANCH, { QUEST_WORKTREES_DIR: root }).insideMain).toBe(true);
	});

	test("takes the environment root before config.json", () => {
		const main = initRepository();
		const configHome = tempDir();
		const configured = tempDir();
		const fromEnv = tempDir();
		mkdirSync(configDirectory({ XDG_CONFIG_HOME: configHome }), { recursive: true });
		writeFileSync(
			join(configDirectory({ XDG_CONFIG_HOME: configHome }), "config.json"),
			JSON.stringify({ worktreesDir: configured }),
		);
		expect(worktreeLocation(main, BRANCH, { XDG_CONFIG_HOME: configHome, QUEST_WORKTREES_DIR: fromEnv }).path).toBe(
			join(fromEnv, namespace(main), branchCheckout(BRANCH)),
		);
		expect(worktreeLocation(main, BRANCH, { XDG_CONFIG_HOME: configHome }).path).toBe(
			join(configured, namespace(main), branchCheckout(BRANCH)),
		);
	});

	test.each([
		["relative", "relative/worktrees"],
		["missing", join(tempDir(), "missing")],
	])("rejects a %s configured root without creating it", (_, root) => {
		const main = initRepository();
		expect(() => worktreeLocation(main, BRANCH, { QUEST_WORKTREES_DIR: root })).toThrow();
		expect(existsSync(root)).toBe(false);
		expect(existsSync(join(main, ".worktrees"))).toBe(false);
	});

	test("rejects a regular file as the configured root", () => {
		const main = initRepository();
		const root = join(tempDir(), "worktrees");
		writeFileSync(root, "not a directory");
		expect(() => worktreeLocation(main, BRANCH, { QUEST_WORKTREES_DIR: root })).toThrow();
		expect(existsSync(join(main, ".worktrees"))).toBe(false);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("rejects an unwritable configured root", () => {
		const main = initRepository();
		const root = tempDir();
		chmodSync(root, 0o555);
		try {
			expect(() => worktreeLocation(main, BRANCH, { QUEST_WORKTREES_DIR: root })).toThrow(/not writable/);
			expect(existsSync(join(main, ".worktrees"))).toBe(false);
		} finally {
			chmodSync(root, 0o755);
		}
	});

	test("rejects an invalid config value", () => {
		const main = initRepository();
		const configHome = tempDir();
		const dir = configDirectory({ XDG_CONFIG_HOME: configHome });
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "config.json"), JSON.stringify({ worktreesDir: "" }));
		expect(() => worktreeLocation(main, BRANCH, { XDG_CONFIG_HOME: configHome })).toThrow(/worktreesDir/);
	});
});

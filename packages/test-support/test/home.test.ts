import { expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guard, REAL_HOMES } from "../src/home";
import { tempDir } from "../src/teardown";

test("the real-home guard fails on a created, rewritten, or removed agent settings file", () => {
	const home = tempDir();
	const agy = join(home, ".gemini", "config", "hooks.json");
	const claude = join(home, ".claude", "settings.json");
	mkdirSync(join(home, ".gemini", "config"), { recursive: true });
	mkdirSync(join(home, ".claude"));
	writeFileSync(claude, "{}");
	utimesSync(claude, 1, 1);

	const untouched = guard([home]);
	writeFileSync(join(home, ".claude", "other.json"), "{}");
	untouched();

	const created = guard([home]);
	writeFileSync(agy, "{}");
	expect(created).toThrow(agy);

	const rewritten = guard([home, home]);
	writeFileSync(claude, "{}");
	expect(rewritten).toThrow(`real settings, which every test must leave alone: ${claude}`);

	const removed = guard([home]);
	rmSync(agy);
	expect(removed).toThrow(agy);
});

test("tests run with a temporary home, away from the real one", () => {
	for (const name of ["HOME", "USERPROFILE"]) expect(REAL_HOMES).not.toContain(process.env[name]);
	expect(process.env.CODEX_HOME).toBeUndefined();
	expect(process.env.CLAUDE_CONFIG_DIR).toBeUndefined();
	expect(process.env.T3CODE_HOME).toBeUndefined();
});

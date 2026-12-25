import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { gateSource } from "../src/telemetry/host-runs";
import { initRepository, tempDir } from "./fixture";

test("a gate run names its repository, task, and unit, never a credential or an unchecked value", () => {
	const cwd = initRepository(tempDir());
	execFileSync("git", ["-C", cwd, "remote", "add", "origin", "https://user:secret@github.com/owner/repo.git"]);
	const env = {
		...process.env,
		CODEX_THREAD_ID: "secret-argument",
		CLAUDE_CODE_SESSION_ID: "",
		CI: "true",
		QUEST_RUN_TASK: "lint-app",
	};
	const source = gateSource(cwd, env);
	expect(source).toEqual({
		context: "ci",
		repository: "owner/repo",
		recipe: null,
		task: "lint-app",
		crate: null,
	});
	// A batch of one crate or package names it, a scoped npm name up to 200 characters included; a batch of several
	// stays at the task's scope.
	const unit = (units: string) => gateSource(cwd, { ...env, QUEST_UNITS: units }).crate;
	const scoped = `@kixel-ai/${"p".repeat(150)}`;
	expect(unit(scoped)).toBe(scoped);
	expect(unit("rand_core")).toBe("rand_core");
	expect(unit(`@kixel-ai/${"p".repeat(200)}`)).toBeNull();
	expect(unit("a b")).toBeNull();
	expect(unit("../../password")).toBeNull();
});

// Claude Code fires SessionEnd for non-session commands too, naming a transcript it never writes.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hook } from "../src/quest/hooks/dispatch";
import type { HookDependencies } from "../src/quest/hooks/types";
import { readSessionStart } from "../src/review/routing";
import { stateDirectory } from "../src/telemetry/queue";
import { ingestPath } from "../src/telemetry/tokens";
import { tempDir } from "./fixture";
import { checkout, home, transcript } from "./send-fixture";

/** A SessionEnd in a checkout whose transcript is missing. */
function ending(extra: Partial<HookDependencies> = {}) {
	const env: NodeJS.ProcessEnv = home();
	const counts = { flushes: 0 };
	const deps: HookDependencies = {
		env,
		flush: () => counts.flushes++,
		...extra,
	};
	const input = {
		hook_event_name: "SessionEnd",
		cwd: checkout(),
		session_id: "c1",
		transcript_path: join(tempDir(), "missing.jsonl"),
	};
	return { env, deps, input, counts };
}

test("a Claude MCP command with no SessionStart ends without a record or an error", () => {
	const { env, deps, input, counts } = ending();
	expect(hook(input, deps)).toBe("");
	expect(existsSync(join(stateDirectory(env), "pending"))).toBe(false);
	expect(counts).toEqual({ flushes: 0 });
});

test.each(["startup", "clear", "resume", "compact"])(
	"a session from %s missing its transcript fails after its universal SessionStart marker",
	(source) => {
		const { env, deps, input, counts } = ending();
		hook({ ...input, hook_event_name: "SessionStart", source }, deps);
		expect(readSessionStart(env, "claude", "c1")).toBe(true);
		expect(() => hook(input, deps)).toThrow("ENOENT");
		expect(counts.flushes).toBe(0);
	},
);

test("the SessionStart marker is kept without a GitHub origin, and SessionEnd exits cleanly when telemetry skips it", () => {
	const { env, deps, input } = ending();
	const root = input.cwd;
	// The fixture's remote is only needed by keepStart, not by the universal marker.
	execFileSync("git", ["-C", root, "remote", "remove", "origin"]);
	hook({ ...input, hook_event_name: "SessionStart", source: "startup" }, deps);
	expect(readSessionStart(env, "claude", "c1")).toBe(true);
	expect(hook(input, deps)).toBe("");
});

test("a session with a kept start is never exempt", () => {
	const { deps, input, counts } = ending();
	hook({ ...input, hook_event_name: "SessionStart", source: "startup" }, deps);
	expect(() => hook(input, deps)).toThrow("ENOENT");
	expect(counts.flushes).toBe(0);
});

test("only Claude Code's SessionEnd skips a missing transcript", () => {
	const { deps, input, counts } = ending();
	for (const hook_event_name of ["Stop", "SubagentStop"])
		expect(JSON.parse(hook({ ...input, hook_event_name, background_tasks: [] }, deps)).systemMessage).toContain(
			"ENOENT",
		);
	expect(() => hook(input, { ...deps, codex: true })).toThrow("ENOENT");
	expect(counts.flushes).toBe(0);
});

test("a Claude MCP command still reports every other failure", () => {
	const { env, deps, input, counts } = ending();
	const at = (text: string) => {
		const transcript_path = join(tempDir(), "s.jsonl");
		writeFileSync(transcript_path, text);
		return { ...input, transcript_path };
	};
	for (const text of ["", "{", `{"type":"user"}\n`]) expect(() => hook(at(text), deps)).toThrow("records no instant");
	expect(() => hook({ ...input, transcript_path: tempDir() }, deps)).toThrow("EISDIR");
	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		const unreadable = at("{}");
		chmodSync(unreadable.transcript_path, 0);
		expect(() => hook(unreadable, deps)).toThrow("EACCES");
	}
	// A state directory that cannot hold a queue.
	const blocked = { ...env, XDG_STATE_HOME: join(tempDir(), "state") };
	mkdirSync(join(blocked.XDG_STATE_HOME, "quest", "records"), { recursive: true });
	writeFileSync(join(blocked.XDG_STATE_HOME, "quest", "records", "pending"), "");
	expect(() => hook({ ...input, transcript_path: transcript() }, { ...deps, env: blocked })).toThrow();
	writeFileSync(ingestPath(env), "{");
	expect(() => hook(input, deps)).toThrow();
	expect(counts).toEqual({ flushes: 0 });
});

test("non-Quest and telemetry-disabled sessions neither write SessionStart markers nor crash SessionEnd (#3133)", () => {
	// Non-Quest checkout: no marker written and SessionEnd exits cleanly.
	const nonQuest = ending();
	const nonQuestCwd = tempDir();
	execFileSync("git", ["init", "-q", nonQuestCwd]);
	const nonQuestInput = { ...nonQuest.input, cwd: nonQuestCwd };
	expect(hook({ ...nonQuestInput, hook_event_name: "SessionStart", source: "startup" }, nonQuest.deps)).toBe("");
	expect(readSessionStart(nonQuest.env, "claude", "c1")).toBeNull();
	expect(hook(nonQuestInput, nonQuest.deps)).toBe("");
	expect(nonQuest.counts.flushes).toBe(0);

	// Quest checkout with telemetry disabled (no ingest target): no marker written and SessionEnd exits cleanly.
	const disabled = ending();
	const noIngestEnv = { ...disabled.env, XDG_CONFIG_HOME: tempDir() };
	const disabledDeps = { ...disabled.deps, env: noIngestEnv };
	hook({ ...disabled.input, hook_event_name: "SessionStart", source: "startup" }, disabledDeps);
	expect(readSessionStart(noIngestEnv, "claude", "c1")).toBeNull();
	expect(hook(disabled.input, disabledDeps)).toBe("");
	expect(disabled.counts.flushes).toBe(0);
});

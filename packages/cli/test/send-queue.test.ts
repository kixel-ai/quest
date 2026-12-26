// What a session's hooks queue for Kixel Quest as it stops.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Routing } from "@kixel-ai/quest-core/record";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { agyHook } from "../src/quest/hooks/agy";
import { hook } from "../src/quest/hooks/dispatch";
import { readRole, readRouting, saveRouting } from "../src/review/routing";
import { type Pending, queue, writeFailure } from "../src/telemetry/queue";
import { ingestPath } from "../src/telemetry/tokens";
import { run, tempDir } from "./fixture";
import { checkout, home, pending, stopped, transcript } from "./send-fixture";

test("a host without an ingest token quietly skips queueing", () => {
	const env = home(null);
	const root = checkout();
	expect(queue(stopped(root), env)).toEqual({ notices: [], queued: false });
	// Outside a checkout that uses Quest, nothing is said.
	expect(queue(stopped(tempDir()), env)).toEqual({ notices: [], queued: false });
});

// The lines moq-dev/moq (2026-12-14 to 12-18) and moq-dev/moq.pro (12-12, 12-18 to 12-20) shipped, under which
// neither repository's sessions were queued on any host.
test.each([
	"Before any work, run `quest context` and follow it, unless this session already holds its rules.",
	"Run and follow `quest context` first unless already loaded.",
])("a reworded reference line still queues the checkout's sessions: %s", (line) => {
	const env = home();
	const root = checkout();
	writeFileSync(join(root, "AGENTS.md"), `# Agents\n\n${line}\n`);
	expect(queue(stopped(root), env)).toEqual({ notices: [], queued: true });
	expect(pending(env)).toHaveLength(1);
});

test("an origin that a URL rewrite points at GitHub is read as configured", () => {
	const env = home();
	const root = checkout();
	execFileSync("git", ["-C", root, "remote", "set-url", "origin", "gh:acme/proj"]);
	execFileSync("git", ["-C", root, "config", "url.https://github.com/.insteadOf", "gh:"]);
	expect(queue(stopped(root), env).queued).toBe(true);
	execFileSync("git", ["-C", root, "config", "--unset", "url.https://github.com/.insteadOf"]);
	execFileSync("git", ["-C", root, "remote", "set-url", "origin", "https://github.com/acme/proj.git"]);
	execFileSync("git", ["-C", root, "config", "url.git@github-work:.insteadOf", "https://github.com/"]);
	expect(queue(stopped(root), env).queued).toBe(true);
});

test("Claude Code and Codex queue the session when a turn, subagent, or session ends", () => {
	const env = home();
	const cwd = checkout();
	const deps = { env };
	const base = { hook_event_name: "Stop", cwd, session_id: "c1", transcript_path: transcript() };
	expect(hook({ ...base, background_tasks: [] }, deps)).toBe("");
	expect(hook({ ...base, session_id: "x1", turn_id: "t1" }, deps)).toBe("");
	expect(pending(env)).toHaveLength(2);
	// Claude sweeps the parent. Codex's child belongs with its own transcript.
	const subagent = {
		...base,
		hook_event_name: "SubagentStop",
		agent_id: "child",
		agent_transcript_path: transcript(),
	};
	expect(hook({ ...subagent, background_tasks: [] }, deps)).toBe("");
	expect(hook({ ...subagent, session_id: "child", turn_id: "t1", transcript_path: null }, { env, codex: true })).toBe(
		"",
	);
	const end = { ...base, hook_event_name: "SessionEnd", reason: "other" };
	expect(hook(end, deps)).toBe("");
	expect(hook({ ...end, session_id: "x1" }, { env, codex: true })).toBe("");
	const queued = pending(env).map((name) => {
		const { harness, session } = JSON.parse(
			readFileSync(join(env.XDG_STATE_HOME!, "quest", "records", "pending", name), "utf8"),
		) as Pending;
		return `${harness}:${session}`;
	});
	expect(queued.sort()).toEqual(["claude:c1", "claude:c1", "claude:c1", "codex:child", "codex:x1", "codex:x1"]);
	// What it cannot queue, it says instead of failing the hook.
	writeFileSync(ingestPath(env), "{");
	expect(JSON.parse(hook({ ...base, background_tasks: [] }, deps)).systemMessage).toContain(
		"cannot queue this session's record",
	);
	expect(() => hook({ hook_event_name: "Stop", cwd, turn_id: "t1" }, deps)).toThrow("session_id");
	// An ephemeral Codex session keeps no transcript, so its stop queues nothing.
	expect(hook({ ...base, session_id: "e1", transcript_path: null, turn_id: "t1" }, deps)).toBe("");
	expect(hook({ ...subagent, agent_transcript_path: "" }, { env, codex: true })).toBe("");
	expect(pending(env)).toHaveLength(6);
});

test.each([false, true])("SessionEnd leaves flush notices for the next visible stop (Codex: %s)", (codex) => {
	const env = home();
	const cwd = checkout();
	const deps = { env, codex };
	const base = { cwd, session_id: "s1", transcript_path: transcript() };
	writeFailure(env, "flush failed");
	expect(hook({ ...base, hook_event_name: "SessionEnd" }, deps)).toBe("");
	expect(pending(env)).toHaveLength(1);
	const stop = { ...base, hook_event_name: "Stop", background_tasks: [] };
	expect(JSON.parse(hook(stop, deps)).systemMessage).toBe("quest: flush failed");
	// The notice has now been seen.
	expect(hook(stop, deps)).toBe("");
});

test.each([false, true])("every stop that queues starts a flush (Codex: %s)", (codex) => {
	const env = home();
	const cwd = checkout();
	let started = 0;
	const deps = { env, codex, flush: () => started++ };
	const base = { cwd, session_id: "s1", transcript_path: transcript() };
	hook({ ...base, hook_event_name: "Stop", background_tasks: [], ...(codex && { turn_id: "t1" }) }, deps);
	hook({ ...base, hook_event_name: "SessionEnd" }, deps);
	expect(started).toBe(2);
	// Nothing queued, as for a user signed in nowhere, starts nothing.
	const signedOut = { ...deps, env: home(null) };
	hook({ ...base, hook_event_name: "SessionEnd" }, signedOut);
	expect(started).toBe(2);
	const agyTranscript = join(tempDir(), "transcript.jsonl");
	writeFileSync(agyTranscript, `{"step_index":0,"created_at":"2026-11-06T10:00:00Z"}\n`);
	const agy = JSON.stringify({ hookEventName: "Stop", cwd, conversationId: "c1", transcriptPath: agyTranscript });
	agyHook(agy, env, deps.flush);
	expect(started).toBe(3);
});

test("invalid routing fails at its source, with a review seat still queued", () => {
	const env = home();
	const routing: Routing = {
		size: "M",
		picked: { harness: "claude", model: "claude-opus-5-5", effort: "medium" },
		arm: "B",
		cohort: null,
		passed: [],
	};
	expect(() => saveRouting(env, "claude", "s2", routing)).toThrow("holds an arm or a cohort alone");
	const seat = queue(
		{
			harness: "codex",
			session: "seat",
			cwd: checkout(),
			start: Date.parse("2026-11-06T10:00:00Z"),
			pull: null,
			branch: "quest/m0/a",
			role: "reviewing",
			routing,
		},
		env,
	);
	expect(seat).toEqual({
		queued: true,
		notices: [expect.stringContaining("cannot keep this session's routing: malformed routing")],
	});
});

test("a route takes its harness from the calling session, and its entry in any one form", async () => {
	const env = home();
	const cwd = checkout();
	const route = (...flags: string[]) => run("--root", cwd, "records", "route", "--size", "S", ...flags);
	const entry = { harness: "agy", model: "gemini-4-neon", effort: "medium" } as const;
	const json = JSON.stringify({ ...entry, routeCommand: "quest records route" });
	const listed = "agy/gemini-4-neon/medium";
	stubEnv("XDG_STATE_HOME", env.XDG_STATE_HOME);
	stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
	stubEnv("CODEX_THREAD_ID", undefined);
	try {
		for (const [session, flags] of [
			["bare", ["--model", entry.model, "--effort", entry.effort]],
			["entry", ["--entry", listed]],
			["json", ["--json", json]],
		] as const) {
			stubEnv("ANTIGRAVITY_CONVERSATION_ID", session);
			expect(await route(...flags)).toEqual({ code: 0, stdout: "", stderr: "" });
			expect(readRouting(env, "agy", session)?.picked).toEqual(entry);
		}
		stubEnv("ANTIGRAVITY_CONVERSATION_ID", "refused");
		for (const flags of [
			["--entry", listed, "--json", json],
			["--entry", listed, "--effort", "high"],
			["--entry", "agy/gemini-4-neon"],
			["--entry", "cursor/gemini-4-neon/medium"],
			["--entry", "agy/gemini-4-neon/max"],
			["--json", JSON.stringify({ ...entry, extra: 1 })],
			["--json", "{"],
		])
			expect((await route(...flags)).code).toBe(2);
		expect((await route("--entry", "claude/claude-opus-5-6/medium")).stderr).toContain("runs in agy, not claude");
		// Claude Code's hook names the caller, whatever else the environment inherited.
		const claude = ["--claude-session", "c1"];
		expect((await route("--entry", listed, ...claude)).stderr).toContain("runs in claude, not agy");
		expect((await route("--entry", "claude/claude-opus-5-6/medium", ...claude)).code).toBe(0);
		expect(readRouting(env, "claude", "c1")?.picked.harness).toBe("claude");
		// Among several sessions with no hook, only the call itself can say which is calling.
		stubEnv("CODEX_THREAD_ID", "outer");
		expect((await route("--model", entry.model, "--effort", entry.effort)).stderr).toContain(
			"sessions of codex and agy",
		);
		expect(readRouting(env, "agy", "refused")).toBeNull();
		expect((await route("--entry", listed)).code).toBe(0);
		expect(readRouting(env, "agy", "refused")?.picked).toEqual(entry);
		const role = (harness: string) =>
			run("--root", cwd, "records", "route", "--role", "coordinating", "--harness", harness);
		expect((await role("claude")).code).toBe(2);
		expect((await role("agy")).code).toBe(0);
		expect(readRole(env, "agy", "refused")).toBe("coordinating");
	} finally {
		unstubAllEnvs();
	}
});

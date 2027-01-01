// What `quest hook` says when a session stops or compacts.

import { afterEach, expect, mock, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { hook, RUNAWAY_ROTATION_NOTICE } from "../src/quest/hooks/dispatch";
import { cacheRunawaySessions } from "../src/telemetry/health";
import { initRepository, tempDir } from "./fixture";
import { checkout, sampled } from "./hooks-fixture";

afterEach(() => {
	mock.restore();
});

/** A background task as Claude Code lists it in a Stop hook's input. */
const shell = (id: string, command: string) => ({ id, type: "shell", status: "running", description: id, command });

test.each([
	["Stop", "transcript_path"],
	["SubagentStop", "agent_transcript_path"],
])("%s refuses while a gated command or wait the agent started runs in the background", (event, key) => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const transcript = join(tempDir(), "agent.jsonl");
	writeFileSync(
		transcript,
		["b1", "b4", "b5", "b7", "b8", "b9", "b10", "b11", "c1", "c2", "c3", "c4", "c6", "c7"]
			.map((id) => `{"content":"Command running in background with ID: ${id}. Output is being written to: x"}\n`)
			.join(""),
	);
	const gate = shell("b1", "cd repo && quest gate just test > .tmp/test.log 2>&1");
	const admit = shell("b4", "quest --root . admit");
	const wait = shell("b5", "bun run --silent quest wait pr 806 --since 2026-11-21T00:00:00Z");
	// The global --root, in each spelling, still names the command.
	const rooted = shell("b9", "quest --root .worktrees/a --root='a b' --root a\\ b wait land 807");
	const nested = shell("c2", "cd x && bash -c '/nix/store/q/bin/quest gate quest wait pr 808'");
	const loop = shell("c3", 'for target in check test; do quest gate just "$target"; done');
	const escaped = shell("c4", "/bin/bash -lc 'quest gate -- status'");

	const pinned = shell("c6", "taskset -c 0 quest gate just test");
	// It gates its own tasks.
	const tested = shell("c7", "cd repo && quest --root . test --all");
	const stop = {
		hook_event_name: event,
		cwd,
		session_id: "s1",
		transcript_path: transcript,
		[key]: transcript,
		stop_hook_active: true,
		background_tasks: [
			gate,
			// Another agent's gate.
			shell("b2", 'quest --root "a b" gate just check'),

			// This agent's commands that it need not block on.
			shell("b3", "npm run dev"),
			admit,
			wait,
			shell("b7", "quest admit"),
			shell("b8", "quest waiting"),
			shell("b10", "bun run --silent quest wait decisions"),
			shell("b11", "quest wait -- decisions"),
			rooted,
			// A quoted argument runs nothing.
			shell("c1", "tail -F .tmp/a.log | grep 'quest wait pr 806'"),
			nested,
			loop,
			escaped,
			pinned,
			tested,
			{ id: "a1", type: "subagent", status: "running", description: "review" },
		],
	};
	// A user's own state, so a flush's failure on this host is never said here; this checkout has no origin.
	// No CLAUDE_CODE_ENTRYPOINT, as an Agent SDK session, so waits hold its Stop too.
	const deps = sampled();
	const output = JSON.parse(hook(stop, deps));
	expect(output.decision).toBe("block");
	expect(output.reason.split("\n").filter((line: string) => line.startsWith("- "))).toEqual([
		`- ${gate.command}`,
		`- ${wait.command}`,
		`- ${rooted.command}`,
		`- ${nested.command}`,
		`- ${loop.command}`,
		`- ${escaped.command}`,
		`- ${pinned.command}`,
		`- ${tested.command}`,
	]);
	// Without a transcript, every running gate counts as the agent's, but no wait does.
	const unowned = JSON.parse(hook({ ...stop, [key]: "" }, deps)).reason;
	expect(unowned).toContain("just check");
	expect(unowned).toContain(nested.command);
	expect(unowned).toContain(loop.command);
	expect(unowned).toContain(pinned.command);
	expect(unowned).toContain(tested.command);
	for (const task of [admit, wait, rooted]) expect(unowned).not.toContain(task.command);
	const gates = new Set(["b1", "b2", "c2", "c3", "c4", "c6", "c7"]);
	const ungated = { ...stop, background_tasks: stop.background_tasks.filter((task) => !gates.has(task.id)) };
	expect(hook({ ...ungated, [key]: "" }, deps)).toBe("");
	// A running wait alone still holds the agent that started it.
	expect(JSON.parse(hook(ungated, deps)).reason).toContain(wait.command);
	// It lets the turn end once they end, and outside a repository that uses Quest.
	const owned = new Set(["b1", "b5", "b9", "c2", "c3", "c4", "c6", "c7"]);
	expect(hook({ ...stop, background_tasks: stop.background_tasks.filter((task) => !owned.has(task.id)) }, deps)).toBe(
		"",
	);
	expect(hook({ ...stop, cwd: checkout(null) }, deps)).toBe("");
	expect(() => hook({ hook_event_name: event, cwd }, deps)).toThrow("background_tasks");
	// Print mode holds like any unattended session.
	const entry = (CLAUDE_CODE_ENTRYPOINT: string) => ({ ...deps, env: { ...deps.env, CLAUDE_CODE_ENTRYPOINT } });
	expect(JSON.parse(hook(ungated, entry("sdk-cli"))).reason).toContain(wait.command);
	expect(JSON.parse(hook(stop, entry("sdk-cli"))).reason).toContain(gate.command);
	for (const attended of ["cli", "t3-code"].map(entry)) {
		// A subagent's background commands stop when it ends, even in an attended session.
		if (event === "SubagentStop") {
			const held = JSON.parse(hook(stop, attended)).reason;
			expect(held).toContain(gate.command);
			expect(held).toContain(wait.command);
			continue;
		}
		// An attended session's Stop ends on long gates and waits, since the harness wakes it when each ends.
		expect(hook(stop, attended)).toBe("");
		expect(hook({ ...stop, [key]: "" }, attended)).toBe("");
	}
});

test("Stop hook emits a rotation notice when the session is cached as runaway and ignores stale or other sessions", () => {
	const dir = tempDir();
	const env = { HOME: dir, XDG_STATE_HOME: join(dir, "state") };
	const cwd = initRepository();
	writeFileSync(join(cwd, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	const transcript = join(dir, "rollout.jsonl");
	writeFileSync(transcript, "");
	const stop = {
		hook_event_name: "Stop",
		cwd,
		session_id: "sess-runaway",
		transcript_path: transcript,
		turn_id: "t1",
	};

	// Uncached: no rotation notice.
	expect(hook(stop, { env, codex: true })).toBe("");
	const pre = {
		hook_event_name: "PreToolUse",
		cwd,
		session_id: "sess-runaway",
		tool_name: "Bash",
		tool_input: { command: "echo hi" },
	};
	expect(hook(pre, { env, codex: true })).toBe("");

	// Cached fresh: delivers the notice to the model (PreToolUse + resumed SessionStart additionalContext)
	// and to the human (Stop systemMessage), and never to another session.
	cacheRunawaySessions(env, { count: 1, sessions: [{ harness: "codex", session: "sess-runaway" }] });
	const warned = JSON.parse(hook(stop, { env, codex: true })) as { systemMessage: string };
	expect(warned.systemMessage).toContain(RUNAWAY_ROTATION_NOTICE);
	expect(hook({ ...stop, session_id: "sess-other" }, { env, codex: true })).toBe("");
	const preWarned = JSON.parse(hook(pre, { env, codex: true })) as {
		hookSpecificOutput: { hookEventName: string; additionalContext: string };
	};
	expect(preWarned.hookSpecificOutput).toEqual({
		hookEventName: "PreToolUse",
		additionalContext: RUNAWAY_ROTATION_NOTICE,
	});
	expect(hook({ ...pre, session_id: "sess-other" }, { env, codex: true })).toBe("");
	const resumed = JSON.parse(
		hook({ hook_event_name: "SessionStart", cwd, session_id: "sess-runaway", source: "resume" }, { env, codex: true }),
	) as { hookSpecificOutput: { additionalContext: string } };
	expect(resumed.hookSpecificOutput.additionalContext).toContain(RUNAWAY_ROTATION_NOTICE);

	// Stale cache (>2h old): ignored.
	cacheRunawaySessions(
		env,
		{ count: 1, sessions: [{ harness: "codex", session: "sess-runaway" }] },
		Date.now() - 3 * 60 * 60_000,
	);
	expect(hook(stop, { env, codex: true })).toBe("");
	expect(hook(pre, { env, codex: true })).toBe("");
});

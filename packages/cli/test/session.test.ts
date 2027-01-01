import { expect, test } from "bun:test";
import { agentProcesses, callingSession, envSession, envSessions, procArguments } from "../src/sys/session";

test("the environment names each harness's session, an empty variable none", () => {
	const env = { CLAUDE_CODE_SESSION_ID: "c", CODEX_THREAD_ID: "x", ANTIGRAVITY_CONVERSATION_ID: "a" };
	expect(envSessions(env)).toEqual([
		{ harness: "claude", session: "c" },
		{ harness: "codex", session: "x" },
		{ harness: "agy", session: "a" },
	]);
	expect(envSession(env, "agy")).toBe("a");
	expect(envSessions({ ...env, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: undefined })).toEqual([
		{ harness: "agy", session: "a" },
	]);
	expect(envSession({ ANTIGRAVITY_CONVERSATION_ID: "" }, "agy")).toBeUndefined();
});

test("the nearest agent process names the calling session, unless it serves several", () => {
	const shell = { pid: 90, command: ["/bin/bash", "-c", "quest pr hold 1"] };
	const claude = { pid: 50, command: ["/home/me/.local/share/claude/versions/2.1.0"] };
	const codex = { pid: 60, command: ["/opt/codex/bin/codex", "exec", "go"] };
	const inClaude = { CLAUDE_CODE_SESSION_ID: "c", CLAUDE_PID: "50" };
	const inBoth = { ...inClaude, CODEX_THREAD_ID: "x" };
	expect(callingSession(inClaude, [shell, claude])).toEqual({ harness: "claude", session: "c", pid: 50 });
	expect(callingSession(inBoth, [shell, codex, claude])).toEqual({ harness: "codex", session: "x", pid: 60 });
	expect(callingSession(inBoth, [shell, claude, codex])).toEqual({ harness: "claude", session: "c", pid: 50 });
	// A command that outlived its session's process, or runs where it cannot see it.
	expect(callingSession(inClaude, [shell])).toEqual({ harness: "claude", session: "c", pid: null });
	for (const command of [
		["codex", "app-server"],
		["codex", "exec-server"],
		["codex", "sandbox", "linux"],
	])
		expect(callingSession({ CODEX_THREAD_ID: "x" }, [shell, { pid: 60, command }])).toEqual({
			harness: "codex",
			session: "x",
			pid: null,
		});
	expect(callingSession({ ANTIGRAVITY_CONVERSATION_ID: "a" }, [shell])).toEqual({
		harness: "agy",
		session: "a",
		pid: null,
	});
	// Antigravity started from either harness inherits its variable, and either started from it inherits Antigravity's.
	const agy = { pid: 70, command: ["/opt/antigravity/bin/agy", "acp"] };
	const inAll = { ...inBoth, ANTIGRAVITY_CONVERSATION_ID: "a" };
	expect(callingSession(inAll, [shell, agy, claude])).toEqual({ harness: "agy", session: "a", pid: null });
	expect(callingSession(inAll, [shell, codex, agy])).toEqual({ harness: "codex", session: "x", pid: 60 });
	expect(callingSession(inAll, [shell, claude, agy])).toEqual({ harness: "claude", session: "c", pid: 50 });
	expect(callingSession({}, [shell])).toEqual({ harness: "none", session: "none", pid: null });
});

test("a Linux command line keeps its empty arguments", () => {
	expect(procArguments("claude\0mcp\0list\0")).toEqual(["claude", "mcp", "list"]);
	expect(procArguments("claude\0-p\0\0mcp\0")).toEqual(["claude", "-p", "", "mcp"]);
	expect(procArguments("claude\0-p\0\0")).toEqual(["claude", "-p", ""]);
});

test("an agent that names no session is still the nearest, though the calling session is the one above it", () => {
	const codex = { pid: 60, command: ["codex", "exec", "go"] };
	const agy = { pid: 70, command: ["/opt/bin/agy", "acp"] };
	const shell = { pid: 90, command: ["/bin/bash"] };
	expect(agentProcesses({ ANTIGRAVITY_CONVERSATION_ID: "a" }, [shell, codex, agy])).toEqual([
		{ harness: "codex", ...codex },
		{ harness: "agy", ...agy },
	]);
	expect(agentProcesses({}, [shell])).toEqual([]);
});

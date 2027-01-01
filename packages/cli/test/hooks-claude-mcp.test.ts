// Claude Code fires SessionEnd for `claude mcp` commands too, naming a transcript it never writes.

import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hook } from "../src/quest/hooks/dispatch";
import type { HookDependencies } from "../src/quest/hooks/types";
import { readStarted } from "../src/review/routing";
import { stateDirectory } from "../src/telemetry/queue";
import { ingestPath } from "../src/telemetry/tokens";
import { tempDir } from "./fixture";
import { checkout, home, transcript } from "./send-fixture";

const PID = 50;

/** A SessionEnd in a checkout, whose transcript is missing, from a Claude Code run as `command`. */
function ending(command: string[], extra: Partial<HookDependencies> = {}) {
	const env: NodeJS.ProcessEnv = { ...home(), CLAUDE_PID: String(PID) };
	const counts = { flushes: 0, reads: 0 };
	const deps: HookDependencies = {
		env,
		platform: "linux",
		flush: () => counts.flushes++,
		ancestors: () => {
			counts.reads++;
			return [
				{ pid: 90, command: ["/bin/sh", "-c", "quest hook"] },
				{ pid: PID, command },
			];
		},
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

const LIST = ["claude", "mcp", "list"];

test.each(
	[
		LIST,
		["claude", "mcp", "get", "linear"],
		["/home/me/.local/share/claude/versions/2.1.358", "mcp", "list"],
		["/usr/bin/node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js", "mcp", "list"],
		["bun", "cli.js", "mcp", "list"],
		["claude", "--verbose", "--strict-mcp-config", "mcp", "list"],
		["claude", "--settings", "a b.json", "--setting-sources=user", "--plugin-dir", "p", "mcp", "list"],
		["claude", "--mcp-config=m.json", "mcp", "list"],
		["claude", "--debug=hooks", "mcp", "list"],
		["claude", "--debug", "--verbose", "mcp", "list"],
	].map((command) => [command]),
)("a claude mcp command ends without a record or an error: %p", (command) => {
	const { env, deps, input, counts } = ending(command);
	expect(hook(input, deps)).toBe("");
	expect(existsSync(join(stateDirectory(env), "pending"))).toBe(false);
	expect(counts).toEqual({ flushes: 0, reads: 1 });
});

test.each(
	[
		["claude"],
		["claude", "fix", "mcp"],
		["claude", "-p", "mcp list"],
		["claude", "-p", "", "mcp"],
		["claude", "--print", "mcp", "list"],
		["claude", "--", "mcp"],
		["claude", "--system-prompt", "foo mcp"],
		["claude", "--append-system-prompt", "foo", "mcp"],
		["claude", "--resume", "mcp"],
		["claude", "--unknown", "mcp"],
		["claude", "--settings", "mcp"],
		// Claude Code 2.1.354 takes `mcp` as these options' value and starts a session.
		["claude", "--debug", "mcp", "list"],
		["claude", "-d", "mcp", "list"],
		["claude", "--mcp-config", "m.json", "mcp", "list"],
		["node", "--inspect", "cli.js", "mcp"],
	].map((command) => [command]),
)("a session missing its transcript still fails: %p", (command) => {
	const { env, deps, input, counts } = ending(command);
	expect(() => hook(input, deps)).toThrow("ENOENT");
	expect(existsSync(join(stateDirectory(env), "pending"))).toBe(false);
	expect(counts.flushes).toBe(0);
});

test("macOS's space-joined arguments are never read past an option's value", () => {
	const ends = (line: string) => {
		const { deps, input } = ending(line.split(" "), { platform: "darwin" });
		return () => hook(input, deps);
	};
	expect(ends("claude --verbose mcp list")()).toBe("");
	for (const line of [
		"claude -p mcp list",
		"claude mcp servers are broken, fix them",
		"claude --system-prompt foo mcp",
		"claude --settings /My mcp files/settings.json",
		"claude --settings=/My mcp files/settings.json",
		"claude --plugin-dir /My mcp plugins",
	])
		expect(ends(line)).toThrow("ENOENT");
});

test("a Claude Code process it cannot find is not a claude mcp command", () => {
	for (const pid of [undefined, "", "0", "-50", "50x", " 50", "51"]) {
		const { env, deps, input } = ending(LIST);
		env.CLAUDE_PID = pid;
		expect(() => hook(input, deps)).toThrow("ENOENT");
	}
	// As on Windows.
	const { deps, input } = ending(LIST, { ancestors: () => [] });
	expect(() => hook(input, deps)).toThrow("ENOENT");
});

test.each(["startup", "clear", "resume", "compact"])("a session from %s missing its transcript fails", (source) => {
	const { env, deps, input } = ending(["claude"]);
	hook({ ...input, hook_event_name: "SessionStart", source }, deps);
	expect(readStarted(env, "claude", "c1") !== null).toBe(source === "startup" || source === "clear");
	expect(() => hook(input, deps)).toThrow("ENOENT");
});

test("a session with a kept start is never exempt, whatever its command says", () => {
	const { deps, input, counts } = ending(LIST);
	hook({ ...input, hook_event_name: "SessionStart", source: "startup" }, deps);
	expect(() => hook(input, deps)).toThrow("ENOENT");
	expect(counts.reads).toBe(0);
});

test("only Claude Code's SessionEnd is exempt", () => {
	const { deps, input, counts } = ending(LIST);
	for (const hook_event_name of ["Stop", "SubagentStop"])
		expect(JSON.parse(hook({ ...input, hook_event_name, background_tasks: [] }, deps)).systemMessage).toContain(
			"ENOENT",
		);
	expect(() => hook(input, { ...deps, codex: true })).toThrow("ENOENT");
	expect(counts.reads).toBe(0);
});

test("a claude mcp command still reports every other failure", () => {
	const { env, deps, input, counts } = ending(LIST);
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
	expect(counts).toEqual({ flushes: 0, reads: 0 });
});

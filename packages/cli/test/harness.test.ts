import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { boundedLines, codexEnvironment, strippedEnvironment } from "../src/review/harness";
import { batchArgument, programCommand, programEnvironment, signalProcess, which } from "../src/sys/program";
import { tempDir } from "./fixture";

const windows = process.platform === "win32";

test("the agent environment holds no session credentials or harness state", () => {
	const env = strippedEnvironment({
		PATH: "/bin",
		HOME: "/home/me",
		CLAUDECODE: "1",
		CLAUDE_CODE_SSE_PORT: "1",
		ANTHROPIC_API_KEY: "sk-session",
		ANTHROPIC_BASE_URL: "https://proxy",
		QUEST_GATE_LEASE: "cmd-1",
		QUEST_GATE_CPUS: "8",
		QUEST_GATE_COMMAND: "just",
		QUEST_GATE_ADMIT_LEASE: "agent-1",
		QUEST_GATE_BOUNDED: "1",
		QUEST_GATE_PRIORITY: "1",
		QUEST_GATE_NESTING: "/tmp/quest-scope-marker",
		QUEST_GATE_SCOPE: "/sys/fs/cgroup/background.slice/quest-gate-1.scope",
		MBX_SCHEDULER_PRIORITY: "normal",
		OP_SERVICE_ACCOUNT_TOKEN: "t",
		OP_SESSION_me: "s",
		OPENAI_API_KEY: "o",
		CODEX_API_KEY: "c",
		CODEX_SANDBOX: "seatbelt",
		CODEX_HOME: "/home/me/.codex",
		CLAUDE_CONFIG_DIR: "/home/me/.claude-work",
		ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1",
		ANTIGRAVITY_CSRF_TOKEN: "t",
		AGY_LLM_GATEWAY_URL: "https://gateway",
	});
	expect(env).toEqual({
		PATH: "/bin",
		HOME: "/home/me",
		CODEX_HOME: "/home/me/.codex",
		CLAUDE_CONFIG_DIR: "/home/me/.claude-work",
	});
});

test("outside a priority gate, the agent keeps its mbx priority", () => {
	expect(strippedEnvironment({ PATH: "/bin", MBX_SCHEDULER_PRIORITY: "low" })).toEqual({
		PATH: "/bin",
		MBX_SCHEDULER_PRIORITY: "low",
	});
});

test("on Windows, the agent environment drops credentials whatever their case", () => {
	const env = strippedEnvironment(
		{
			Path: "C:\\bin",
			op_service_account_token: "t",
			Anthropic_Auth_Token: "a",
			Claude_Config_Dir: "C:\\claude",
			Codex_Home: "C:\\codex",
		},
		"win32",
	);
	expect(env).toEqual({ Path: "C:\\bin", Claude_Config_Dir: "C:\\claude", Codex_Home: "C:\\codex" });
	// POSIX names are case-sensitive, so only the exact names are credentials there.
	expect(strippedEnvironment({ op_token: "t" }, "linux")).toEqual({ op_token: "t" });
});

test("Codex gets the Claude core environment and only its route credentials", () => {
	expect(
		codexEnvironment({
			PATH: "/bin",
			HOME: "/home/me",
			LANG: "C",
			CODEX_HOME: "/home/me/.codex",
			OPENAI_BASE_URL: "https://gateway",
			OPENAI_ORGANIZATION: "org",
			OPENAI_PROJECT: "project",
			CODEX_CA_CERTIFICATE: "/etc/ca.pem",
			HTTP_PROXY: "http://proxy",
			DATABASE_URL: "secret",
			OTHER_TOKEN: "secret",
			FAKE_LOG: "/log",
			FAKE_TOKEN: "secret",
		}),
	).toEqual({
		PATH: "/bin",
		HOME: "/home/me",
		LANG: "C",
		CODEX_HOME: "/home/me/.codex",
		OPENAI_BASE_URL: "https://gateway",
		OPENAI_ORGANIZATION: "org",
		OPENAI_PROJECT: "project",
		CODEX_CA_CERTIFICATE: "/etc/ca.pem",
		HTTP_PROXY: "http://proxy",
	});
});

test("lines longer than the limit are dropped, not held", () => {
	const read: string[] = [];
	const lines = boundedLines(10, (line) => read.push(line));
	lines.data(`short\n${"x".repeat(15)}`);
	lines.data("yyy\nafter\n");
	lines.data(`${"z".repeat(20)}\nlast`);
	expect(lines.end()).toBe(2);
	expect(read).toEqual(["short", "after", "last"]);
});

test("PATH lookup skips relative entries and, on Windows, tries PATHEXT", () => {
	const bin = join(tempDir(), "bin");
	mkdirSync(bin);
	if (windows) {
		for (const name of ["tool.CMD", "tool.ps1", "tool"]) writeFileSync(join(bin, name), "");
		const env = { Path: `.;relative;"${bin}"`, PATHEXT: ".PS1;.COM;.EXE;.BAT;.CMD" };
		// A PowerShell script is not launchable, and an extensionless file is never tried.
		expect(which("tool", env)).toBe(realpathSync(join(bin, "tool.CMD")));
		expect(which("missing", env)).toBeUndefined();
		return;
	}
	writeFileSync(join(bin, "tool"), "");
	chmodSync(join(bin, "tool"), 0o755);
	writeFileSync(join(bin, "plain"), "");
	expect(which("tool", { PATH: `.:relative::${bin}` })).toBe(realpathSync(join(bin, "tool")));
	expect(which("plain", { PATH: bin })).toBeUndefined();
	expect(which("tool", { PATH: "." })).toBeUndefined();
});

test("a Windows batch file runs through System32's cmd.exe with each argument escaped", () => {
	const env = { SystemRoot: "C:\\Windows" };
	expect(programCommand("C:\\npm\\claude.cmd", ["-p", "a b&c"], env, "win32")).toEqual({
		file: "C:\\Windows\\System32\\cmd.exe",
		args: ["/d", "/v:off", "/s", "/c", '""C:\\npm\\claude.cmd" ^^^"-p^^^" ^^^"a^^^ b^^^&c^^^""'],
		windowsVerbatimArguments: true,
	});
	expect(programCommand("C:\\bin\\claude.exe", ["-p"], env, "win32")).toEqual({
		file: "C:\\bin\\claude.exe",
		args: ["-p"],
		windowsVerbatimArguments: false,
	});
	expect(programCommand("/bin/claude.cmd", ["-p"], env, "linux").windowsVerbatimArguments).toBe(false);
	// Quotes and trailing backslashes follow the C runtime's rules before cmd.exe's escapes.
	expect(batchArgument('a\\"b\\')).toBe('^^^"a\\\\\\^^^"b\\\\^^^"');
	expect(() => batchArgument("%PATH%")).toThrow("cannot pass");
	expect(() => batchArgument("a\nb")).toThrow("cannot pass");
	// A launched program keeps only PATH's absolute directories and, on Windows, skips its working directory.
	expect(programEnvironment({ Path: '.;C:\\bin;relative;;"C:\\x y"', HOME: "h" }, "win32")).toEqual({
		Path: 'C:\\bin;"C:\\x y"',
		HOME: "h",
		NoDefaultCurrentDirectoryInExePath: "1",
	});
	expect(programEnvironment({ PATH: ".:/bin::relative", HOME: "h" }, "linux")).toEqual({ PATH: "/bin", HOME: "h" });
});

test("signalling a process that already exited is not an error", () => {
	// Past Linux's and macOS's pid limits, and not a multiple of 4 as Windows pids are.
	expect(() => signalProcess(0x3ffffffe, "SIGTERM")).not.toThrow();
});

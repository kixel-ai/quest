import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import { advise } from "../packages/cli/src/advise";
import { alive, signalProcess } from "../packages/cli/src/program";
import { onTestEnd } from "./fixture";
import { FAKES, quest, setup, write } from "./review-fakes";
import { stubEnv, unstubAllEnvs } from "./stubs";

const windows = test.if(process.platform === "win32");
const instructions = "Use 100% of the evidence.\n" + "Keep reviewer arguments intact.\n".repeat(1200);
const clean = { score: 10, rationale: "The change is sound.", findings: [] };

afterEach(unstubAllEnvs);

// npm's cmd-shim output for "#!/usr/bin/env node".
const npm9 = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\review fixture.cjs" %*
`;
const npm8 = npm9
	.replace('SET "_prog=node"\n', 'SET "_prog=node"\n  SET PATHEXT=%PATHEXT:;.JS;=;%\n')
	.replace(" & set PATHEXT=%PATHEXT:;.JS;=;%", "");

const pnpm = String.raw`@SETLOCAL
@IF NOT DEFINED NODE_PATH (
  @SET "NODE_PATH=C:\pnpm store"
) ELSE (
  @SET "NODE_PATH=C:\pnpm store;%NODE_PATH%"
)
@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "%~dp0\review fixture.cjs" %*
) ELSE (
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\review fixture.cjs" %*
)
`;

for (const [install, shim] of [
	["native exe", null],
	["npm cmd-shim 8", npm8],
	["npm cmd-shim 9", npm9],
	["pnpm shim", pnpm],
] as const) {
	windows("review runs Claude through its " + install + " with a long, multiline base prompt", async () => {
		const s = setup(null, instructions);
		const script = join(s.bin, "review fixture.cjs");
		writeFileSync(script, FAKES.claude!);
		if (shim === null) {
			execFileSync(
				process.execPath,
				["build", "--compile", "--no-compile-autoload-dotenv", script, "--outfile", join(s.bin, "claude.exe")],
				{ stdio: "pipe" },
			);
		} else {
			write(s.bin, "claude.cmd", shim.replaceAll("\n", "\r\n"));
		}
		stubEnv("FAKE_REPLY", JSON.stringify(clean));
		const result = await quest("--root", s.repo, "review", "--base", "origin/main", "--harness", "claude");
		expect(result.code, result.stderr).toBe(0);
		const [classifier, review, findings] = s.calls().filter((call) => call.argv.includes("-p"));
		expect(classifier?.instructions).toContain("You set a pull request's risk tier");
		expect(review?.instructions).toContain(instructions.trimEnd());
		expect(findings?.instructions).toBe(review?.instructions);
		expect(review?.argv).toContain("--append-system-prompt-file");
		expect(review?.argv[review.argv.indexOf("--setting-sources") + 1]).toBe("");
		expect(review?.argv[review.argv.indexOf("--settings") + 1]).toBe('{"crossSessionInbound":"refuse"}');
		expect(findings?.argv).toContain("--resume");
	});
}

windows("review rejects arbitrary batch code before running it", async () => {
	const s = setup();
	const marker = join(s.bin, "ran-batch");
	// Both, so neither the classifier nor a seat reaches the host's own CLI.
	for (const name of ["claude", "codex"]) write(s.bin, name + ".cmd", '@echo started>"' + marker + '"\r\n');
	for (const name of ["claude", "codex"]) {
		const unsupported = await quest("--root", s.repo, "review", "--base", "origin/main", "--harness", name);
		expect(unsupported.code).toBe(3);
		expect(unsupported.stderr).toMatch(
			new RegExp(name + "\\.cmd is not a supported npm or pnpm reviewer shim", "i"),
		);
	}
	expect(existsSync(marker)).toBe(false);
});

/** A review fixture whose Claude and Codex are the fakes, through npm shims. */
function shimmed() {
	const s = setup();
	write(s.bin, "claude.cmd", npm9);
	write(s.bin, "review fixture.cjs", FAKES.claude!);
	write(s.bin, "codex.cmd", npm9.replace("review fixture.cjs", "codex fixture.cjs"));
	write(s.bin, "codex fixture.cjs", FAKES.codex!);
	stubEnv("FAKE_REPLY", JSON.stringify(clean));
	return s;
}

windows("review runs Codex in its MXC sandbox once the sandbox starts and denies a write", async () => {
	const s = shimmed();
	const result = await quest("--root", s.repo, "review", "--base", "origin/main", "--harness", "codex");
	expect(result.code, result.stderr).toBe(0);
	const calls = s.calls();
	const probes = calls.filter((call) => call.argv[0] === "sandbox");
	expect(probes.map((call) => call.argv.at(-1))).toEqual(["exit 0", "echo written>probe"]);
	for (const probe of probes) {
		expect(probe.argv).toContain('windows.sandbox="mxc"');
		expect(probe.cwd).not.toBe(s.repo);
		// An empty home, so no user config of Codex's reaches the check.
		expect(probe.env.CODEX_HOME).toBe(join(probe.cwd, "home"));
	}
	const turns = calls.filter((call) => call.argv[0] === "exec");
	expect(turns.length).toBeGreaterThan(0);
	for (const turn of turns) {
		expect(turn.argv).toContain('windows.sandbox="mxc"');
		expect(turn.argv).toContain("windows.allow_mxc=true");
		expect(turn.argv).toContain('sandbox_mode="read-only"');
	}
});

for (const [sandbox, reason] of [
	["broken", "Codex's MXC sandbox could not start a command (exit 3)"],
	["open", "Codex's MXC sandbox let a read-only command write"],
] as const) {
	windows(`review passes over Codex when its MXC sandbox is ${sandbox}`, async () => {
		const s = shimmed();
		stubEnv("FAKE_SANDBOX", sandbox);
		const refused = await quest("--root", s.repo, "review", "--base", "origin/main", "--harness", "codex");
		expect(refused.code).toBe(3);
		expect(refused.stderr).toContain(reason);
		expect(s.calls().filter((call) => call.argv[0] === "exec")).toEqual([]);
	});
}

windows("advise aborts the whole reviewer process tree and releases its branch lock", async () => {
	const s = setup();
	// The fake reports both PIDs over loopback once its grandchild runs, since a wall-clock poll on process startup
	// fails on a loaded host (see `sleeping` in agent.test.ts).
	const server = createServer();
	onTestEnd(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const started = new Promise<number[]>((resolve, reject) => {
		server.once("connection", (socket) => {
			let body = "";
			socket.setEncoding("utf8");
			socket.on("data", (chunk) => (body += chunk));
			socket.once("error", reject);
			socket.once("end", () => {
				try {
					resolve(JSON.parse(body) as number[]);
				} catch (error) {
					reject(error);
				}
			});
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	write(s.bin, "codex.cmd", npm9);
	write(s.bin, "probe.cjs", FAKES.codex!);
	write(
		s.bin,
		"review fixture.cjs",
		"if (process.argv[2] !== 'exec') return require('./probe.cjs');\n" +
			"const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });\n" +
			"const socket = require('node:net').connect(" +
			(server.address() as AddressInfo).port +
			", '127.0.0.1', () => socket.end(JSON.stringify([process.pid, child.pid])));\n" +
			"setInterval(() => {}, 1000);\n",
	);
	const controller = new AbortController();
	const reason = new Error("advise aborted");
	const running = advise(
		{ root: s.repo, question: "Why do fixes keep failing?", harness: "codex", base: "origin/main" },
		{ env: process.env, pull: async () => null, queue: () => {}, signal: controller.signal },
	);
	running.catch(() => {});
	let pids: number[] = [];
	try {
		// An advise that ends before the reviewer reports in fails here with its own error.
		pids = await Promise.race([
			started,
			running.then(() => {
				throw new Error("advise finished before the reviewer started");
			}),
		]);
		expect(pids.every(alive)).toBe(true);
		controller.abort(reason);
		await expect(running).rejects.toBe(reason);
		expect(pids.some(alive)).toBe(false);
	} finally {
		controller.abort(reason);
		for (const pid of pids) if (alive(pid)) signalProcess(pid, "SIGTERM");
		await running.catch(() => {});
	}
	// The interrupted call finished cleaning up, so a second reaches the advisor.
	write(s.bin, "review fixture.cjs", FAKES.codex!);
	stubEnv(
		"FAKE_ASK",
		JSON.stringify({
			approaches: [
				{ name: "Patch", summary: "Fix the loop.", tradeoffs: "Keeps an extra branch." },
				{ name: "Replace", summary: "Use the library.", tradeoffs: "Changes the dependency." },
			],
			recommendation: "Patch",
			verdict: "revise",
			beyond: false,
			rationale: "The issue is in the loop.",
			steps: ["Fix the loop."],
		}),
	);
	const again = await quest("--root", s.repo, "advise", "--base", "origin/main", "--harness", "codex", "What next?");
	expect(again.code, again.stderr).toBe(0);
});

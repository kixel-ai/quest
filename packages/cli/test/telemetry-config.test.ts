import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { hostMetricsConsent, hostMetricsEnabled, setupTelemetry } from "../src/telemetry/telemetry-config";
import { ingestPath } from "../src/telemetry/tokens";
import { onTestEnd, tempDir } from "./fixture";

// Only this fixture needs Bun's PTY. Keep the project's shared Node types for fetch and the CLI.
declare const Bun: {
	spawn(
		command: string[],
		options: {
			env: NodeJS.ProcessEnv;
			terminal: { data(terminal: { write(text: string): number }, data: Uint8Array): void };
		},
	): { exitCode: number | null; exited: Promise<number>; kill(): void };
};

const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const command = [process.execPath, "--no-env-file", bin, "setup"];
const configPath = (env: NodeJS.ProcessEnv) => join(env.XDG_CONFIG_HOME!, "quest", "config.json");

function user() {
	const home = tempDir();
	return {
		...process.env,
		QUEST_INGEST_URL: undefined,
		QUEST_INGEST_TOKEN: undefined,
		T3CODE_HOME: join(home, ".t3"),
		HOME: home,
		USERPROFILE: home,
		CLAUDE_CONFIG_DIR: join(home, "claude"),
		CODEX_HOME: join(home, "codex"),
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_STATE_HOME: join(home, "state"),
		XDG_CACHE_HOME: join(home, "cache"),
	};
}

/** A real `quest setup` subprocess, which costs hundreds of milliseconds; only routing needs one. */
function setup(env: NodeJS.ProcessEnv, ...args: string[]) {
	const result = spawnSync(command[0]!, [...command.slice(1), ...args], { env, encoding: "utf8" });
	const failure = [
		result.signal && `signal ${result.signal}`,
		result.error && `error ${result.error.message}`,
		result.stderr,
	]
		.filter(Boolean)
		.join("; ");
	return { code: result.status, out: result.stdout, err: result.stderr, failure };
}

/** One `quest setup` telemetry step in process; `answers` stand in for a terminal's replies, none for no terminal. */
async function configure(env: NodeJS.ProcessEnv, options: Parameters<typeof setupTelemetry>[0], answers?: string[]) {
	const asked: string[] = [];
	const said: string[] = [];
	await setupTelemetry(options, {
		env,
		ask:
			answers &&
			(async (question) => {
				asked.push(question);
				return answers[asked.length - 1] ?? null;
			}),
		say: (line) => said.push(line),
	});
	return { asked, said };
}

async function terminalSetup(env: NodeJS.ProcessEnv, args: string[], answers: string[]): Promise<string> {
	let output = "";
	let typed = 0;
	const decoder = new TextDecoder();
	const child = Bun.spawn([...command, ...args], {
		env,
		terminal: {
			data(terminal, data) {
				output += decoder.decode(data, { stream: true });
				if (output.split("[y/N] ").length > typed + 1 && typed < answers.length)
					terminal.write(`${answers[typed++]}\n`);
			},
		},
	});
	onTestEnd(async () => {
		if (child.exitCode === null) child.kill();
		await child.exited;
	});
	expect(await child.exited).toBe(0);
	return output;
}

const HOST_QUESTION = "gated command runs";

test.skipIf(process.platform === "win32")(
	"terminal setup asks about host metrics once and persists the answers",
	async () => {
		const env = { ...user(), QUEST_INGEST_URL: "https://ingest.example" };
		const first = await terminalSetup(env, [], ["", ""]);
		expect(first).toContain(HOST_QUESTION);
		expect(JSON.parse(readFileSync(configPath(env), "utf8"))).toEqual({ telemetry: { hostMetrics: false } });
	},
);

test("setup without a terminal leaves the choice for the first terminal setup, and each answer sticks", async () => {
	const env = user();
	mkdirSync(dirname(ingestPath(env)), { recursive: true, mode: 0o700 });
	writeFileSync(ingestPath(env), JSON.stringify({ url: "https://ingest.example", token: "token" }), { mode: 0o600 });
	const unattended = await configure(env, {});
	expect(unattended.said.join("\n")).toContain("stay off until opted in");
	expect(existsSync(configPath(env))).toBe(false);

	const first = await configure(env, {}, ["", ""]);
	expect(first.asked).toHaveLength(1);
	expect(first.asked[0]).toContain(HOST_QUESTION);
	expect(JSON.parse(readFileSync(configPath(env), "utf8"))).toEqual({ telemetry: { hostMetrics: false } });
	if (process.platform !== "win32") {
		for (const path of [configPath(env)]) expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(configPath(env))).mode & 0o777).toBe(0o700);
	}

	expect((await configure(env, {}, [])).asked).toEqual([]);

	const reconfigured = await configure(env, { reconfigure: true }, ["yes"]);
	expect(reconfigured.asked).toHaveLength(1);
	expect(hostMetricsEnabled(env)).toBe(true);
	const queues = pendingMetrics(env);
	await configure(env, { reconfigure: true }, ["n"]);
	expect(hostMetricsEnabled(env)).toBe(false);
	for (const path of queues) expect(existsSync(path)).toBe(false);
});

test("setup stays quiet when no ingest server is configured", async () => {
	const env = user();
	for (const answers of [undefined, ["y"]]) expect(await configure(env, {}, answers)).toEqual({ asked: [], said: [] });
	expect(existsSync(configPath(env))).toBe(false);
	expect((await configure(env, { reconfigure: true }, ["y"])).asked).toHaveLength(1);
	expect(hostMetricsEnabled(env)).toBe(true);
});

test("headless quest setup persists its flags, which removing hooks leaves untouched", () => {
	const env = user();
	const result = setup(env, "--host-metrics");
	expect(result.failure === "" ? result.code : result.failure).toBe(0);
	expect(JSON.parse(readFileSync(configPath(env), "utf8"))).toEqual({ telemetry: { hostMetrics: true } });
	const removed = setup(env, "remove");
	expect(removed.code).toBe(0);
	expect(removed.out).toContain("removed Quest's hooks");
	expect(hostMetricsEnabled(env)).toBe(true);
});

test("removing hooks writes no telemetry preferences, and neither it nor status takes install's flags", () => {
	const env = user();
	expect(setup(env, "remove").out).not.toContain("stay off");
	for (const command of ["remove", "status"]) expect(setup(env, command, "--host-metrics").code).toBe(2);
	for (const flag of ["--remove", "--status"]) expect(setup(env, flag).code).toBe(2);
	expect(existsSync(configPath(env))).toBe(false);
});

test("quest setup status changes nothing and exits 1 until setup installs the hooks", () => {
	const env = user();
	const before = setup(env, "status");
	expect(before.code).toBe(1);
	expect(before.out).toContain("lacks Quest's hooks");
	expect(setup(env, "install", "--no-host-metrics").code).toBe(0);
	const after = setup(env, "status");
	expect(after.out).toContain("holds Quest's hooks");
	expect(after.code).toBe(0);
});

test("setup finds an editor-only Codex home without creating Claude settings", () => {
	const env = { ...user(), CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, PATH: tempDir() };
	const codex = join(env.HOME, ".codex");
	const hooks = join(codex, "hooks.json");
	mkdirSync(codex);
	expect(setup(env, "status").code).toBe(1);
	const install = setup(env);
	expect(install.code).toBe(0);
	expect(install.err).toContain("quest is not on PATH");
	expect(existsSync(join(env.HOME, ".claude"))).toBe(false);
	expect(existsSync(hooks)).toBe(true);
	const status = setup(env, "status");
	expect(status.code).toBe(0);
	expect(status.out).toContain(`Codex hooks are installed in ${hooks}`);
	expect(status.out).toContain("their trust is unverified: codex is not installed: no codex on PATH");
	expect(status.out).toContain("/hooks in Codex");
	expect(status.err).toContain("quest is not on PATH");
	const settings = JSON.parse(readFileSync(hooks, "utf8"));
	delete settings.hooks.Stop;
	writeFileSync(hooks, JSON.stringify(settings));
	expect(setup(env, "status").code).toBe(1);
});

test("setup and status tell users how to get started before any agent is present", () => {
	const env = { ...user(), CLAUDE_CONFIG_DIR: undefined, PATH: tempDir() };
	for (const command of ["install", "status"]) {
		const result = setup(env, command);
		expect(result.code).toBe(command === "install" ? 0 : 1);
		expect(result.out).toContain("Start claude, codex, or agy");
		expect(result.out).toContain("quest setup");
	}
});

function pendingMetrics(env: ReturnType<typeof user>): string[] {
	const state = join(env.XDG_STATE_HOME, "quest");
	return [join(state, "records", "host-metrics"), join(state, "host-runs"), join(state, "cache-savings")].map(
		(path) => {
			mkdirSync(path, { recursive: true });
			writeFileSync(join(path, "pending"), "test metrics");
			return path;
		},
	);
}

test("flags work without a terminal and metrics opt-out clears data with the sender stopped", async () => {
	const env = user();
	const queues = pendingMetrics(env);
	await configure(env, { hostMetrics: true });
	await configure(env, { hostMetrics: false });
	expect(hostMetricsEnabled(env)).toBe(false);
	for (const path of queues) expect(existsSync(path)).toBe(false);
	await configure(env, { hostMetrics: true });
	for (const path of queues) expect(existsSync(path)).toBe(false);
	expect(hostMetricsEnabled(env)).toBe(true);
});

test("an explicit opt-out takes effect before a malformed hooks file fails setup", async () => {
	const env = user();
	await configure(env, { hostMetrics: true });
	mkdirSync(env.CODEX_HOME, { recursive: true });
	writeFileSync(join(env.CODEX_HOME, "hooks.json"), "not json");
	const result = setup(env, "--no-host-metrics");
	expect(result.code).toBe(1);
	expect(result.err).toMatch(/^quest: .*hooks\.json is not valid JSON: .*\n$/);
	expect(hostMetricsEnabled(env)).toBe(false);
});

test("broken ingest settings warn without blocking hook installation", () => {
	const malformed = user();
	const path = ingestPath(malformed);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, '{"token": secret}', { mode: 0o600 });
	const check = (env: NodeJS.ProcessEnv, error: string) => {
		const result = setup(env);
		expect(result.code).toBe(0);
		expect(result.err).toContain(error);
		expect(result.err).not.toContain("secret");
		expect(result.out).toContain("stay off until opted in");
		expect(existsSync(join(env.CLAUDE_CONFIG_DIR!, "settings.json"))).toBe(true);
	};
	check(malformed, "ingest.json is not JSON");
	check({ ...user(), QUEST_INGEST_TOKEN: "secret" }, "QUEST_INGEST_TOKEN is set without QUEST_INGEST_URL");
	if (process.platform !== "win32") {
		const exposed = user();
		const path = ingestPath(exposed);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ url: "https://ingest.example", token: "secret" }));
		chmodSync(path, 0o644);
		check(exposed, "chmod 600");
	}
});

test("malformed telemetry config fails and changing consent preserves other settings", async () => {
	const env = user();
	const path = configPath(env);
	mkdirSync(dirname(path), { recursive: true });
	for (const telemetry of [null, { hostMetrics: "true" }]) {
		const malformed = JSON.stringify({ telemetry });
		writeFileSync(path, malformed);
		expect(() => hostMetricsEnabled(env)).toThrow(path);
		expect(readFileSync(path, "utf8")).toBe(malformed);
	}
	// A host set up before decision uploads were dropped still names them.
	const telemetry = { decisions: true };
	writeFileSync(path, JSON.stringify({ telemetry }));
	await configure(env, { hostMetrics: true });
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ telemetry: { ...telemetry, hostMetrics: true } });
});

test("rerunning setup keeps a captured host-metrics consent, and an opt-out voids it", async () => {
	const env = user();
	await configure(env, { hostMetrics: true });
	/** Whether a consent captured now still lets its record through after `rerun`. */
	const survives = async (rerun: () => Promise<unknown>) => {
		const consent = hostMetricsConsent(env)!;
		await rerun();
		let wrote = false;
		await consent(() => {
			wrote = true;
		});
		return wrote;
	};
	expect(await survives(() => configure(env, { hostMetrics: true }))).toBe(true);
	expect(
		await survives(async () => {
			await configure(env, { hostMetrics: false });
			await configure(env, { hostMetrics: true });
		}),
	).toBe(false);
});

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { hostMetricsConsent, hostMetricsEnabled, setupTelemetry } from "../packages/cli/src/telemetry/telemetry-config";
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

const bin = fileURLToPath(new URL("../packages/cli/src/bin.ts", import.meta.url));
const command = [process.execPath, "--no-env-file", bin, "setup"];
const configPath = (env: NodeJS.ProcessEnv) => join(env.XDG_CONFIG_HOME!, "quest", "config.json");

function user() {
	const home = tempDir();
	return {
		...process.env,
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
		const env = user();
		const first = await terminalSetup(env, [], ["", ""]);
		expect(first).toContain(HOST_QUESTION);
		expect(JSON.parse(readFileSync(configPath(env), "utf8"))).toEqual({ telemetry: { hostMetrics: false } });
	},
);

test("setup without a terminal leaves the choice for the first terminal setup, and each answer sticks", async () => {
	const env = user();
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

test("headless quest setup routes flags and arguments, and persists them without a terminal", () => {
	const env = user();
	const result = setup(env, "--host-metrics");
	expect(result.failure === "" ? result.code : result.failure).toBe(0);
	expect(JSON.parse(readFileSync(configPath(env), "utf8"))).toEqual({ telemetry: { hostMetrics: true } });
});

test("removing hooks writes no telemetry preferences even with flags", () => {
	const env = user();
	expect(setup(env, "--remove", "--host-metrics", "--decisions", "--reconfigure").out).not.toContain("stay off");
	expect(existsSync(configPath(env))).toBe(false);
});

test("removing hooks leaves saved telemetry preferences untouched even with opposing flags", () => {
	const env = user();
	expect(setup(env, "--host-metrics", "--decisions").code).toBe(0);
	const removed = setup(env, "--remove", "--no-host-metrics", "--no-decisions");
	expect(removed.code).toBe(0);
	expect(removed.out).toContain("removed Quest's hooks");
	expect(hostMetricsEnabled(env)).toBe(true);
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
	expect(setup(env, "--no-host-metrics").code).toBe(1);
	expect(hostMetricsEnabled(env)).toBe(false);
});

test("malformed telemetry config fails and changing consent preserves other settings", async () => {
	const env = user();
	const path = configPath(env);
	mkdirSync(dirname(path), { recursive: true });
	for (const telemetry of [null, { hostMetrics: "true" }, { decisions: 1 }]) {
		const malformed = JSON.stringify({ telemetry });
		writeFileSync(path, malformed);
		expect(() => hostMetricsEnabled(env)).toThrow(path);
		expect(readFileSync(path, "utf8")).toBe(malformed);
	}
	const telemetry = { decisions: true };
	writeFileSync(path, JSON.stringify({ telemetry }));
	await configure(env, { hostMetrics: true });
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ telemetry: { ...telemetry, hostMetrics: true } });
});

test("setup flags persist host-wide decision consent", async () => {
	const env = user();
	await configure(env, { decisions: true });
	expect(JSON.parse(readFileSync(configPath(env), "utf8")).telemetry.decisions).toBe(true);
	await configure(env, { decisions: false });
	expect(JSON.parse(readFileSync(configPath(env), "utf8")).telemetry.decisions).toBe(false);
});

test("repeating a decisions choice keeps a captured host-metrics consent, and a host-metrics opt-out voids it", async () => {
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
	for (const decisions of [false, true]) {
		// The first explicit choice is a change, an unset one included; only its repeat must leave the file alone.
		await configure(env, { decisions });
		expect(await survives(() => configure(env, { decisions }))).toBe(true);
		expect(JSON.parse(readFileSync(configPath(env), "utf8"))).toEqual({
			telemetry: { hostMetrics: true, decisions },
		});
	}
	expect(
		await survives(async () => {
			await configure(env, { hostMetrics: false });
			await configure(env, { hostMetrics: true });
		}),
	).toBe(false);
});

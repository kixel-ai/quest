import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "bun:test";

import { hostMetricsConsent, hostMetricsEnabled, setupTelemetry } from "../packages/cli/src/telemetry-config";
import { loginFor, tokenFor, tokensPath, updateLogin } from "../packages/cli/src/tokens";
import { onTestEnd, tempDir } from "./fixture";

/** The local choices, including a pre-login transcript choice. */
const telemetryConfig = (url: string, env: NodeJS.ProcessEnv) => ({
	hostMetrics: hostMetricsEnabled(env),
	transcripts: loginFor(url, env)?.transcripts ?? false,
});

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

const origin = "https://kixel.quest";
const other = "http://localhost:8787";
const bin = fileURLToPath(new URL("../packages/cli/src/bin.ts", import.meta.url));
const command = [process.execPath, "--no-env-file", bin, "setup"];
const configPath = (env: NodeJS.ProcessEnv) => join(dirname(tokensPath(env)), "config.json");
const declinesPath = (env: NodeJS.ProcessEnv) => join(dirname(tokensPath(env)), "transcript-declines.json");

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
		QUEST_KIXEL_URL: origin,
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
		ask: answers && (async (question) => (asked.push(question), answers[asked.length - 1] ?? null)),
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

const HOST_QUESTION = "hardware specs";
const transcriptsQuestion = `agent transcripts, and the decision records read from them, with its session records to ${origin}?`;

test.skipIf(process.platform === "win32")(
	"terminal setup asks both questions once and persists the answers",
	async () => {
		const env = user();
		const first = await terminalSetup(env, [], ["", ""]);
		expect(first).toContain(HOST_QUESTION);
		expect(first).toContain(transcriptsQuestion);
		expect(JSON.parse(readFileSync(configPath(env), "utf8"))).toEqual({ telemetry: { hostMetrics: false } });
		expect(loginFor(origin, env)).toMatchObject({ token: null, transcripts: false });
	},
);

test("setup without a terminal leaves both choices for the first terminal setup, and each answer sticks", async () => {
	const env = user();
	const unattended = await configure(env, {});
	expect(unattended.said.join("\n")).toContain("stay off until opted in");
	expect(existsSync(configPath(env))).toBe(false);
	expect(existsSync(tokensPath(env))).toBe(false);
	expect(telemetryConfig(origin, env)).toEqual({ hostMetrics: false, transcripts: false });

	const first = await configure(env, {}, ["", ""]);
	expect(first.asked).toHaveLength(2);
	expect(first.asked[0]).toContain(HOST_QUESTION);
	expect(first.asked[1]).toContain(transcriptsQuestion);
	expect(JSON.parse(readFileSync(configPath(env), "utf8"))).toEqual({ telemetry: { hostMetrics: false } });
	expect(loginFor(origin, env)).toMatchObject({ token: null, transcripts: false });
	expect(tokenFor(origin, env)).toBeNull();
	if (process.platform !== "win32") {
		for (const path of [configPath(env), declinesPath(env)]) expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(configPath(env))).mode & 0o777).toBe(0o700);
	}

	expect((await configure(env, {}, [])).asked).toEqual([]);
	expect(telemetryConfig(origin, env)).toEqual({ hostMetrics: false, transcripts: false });

	const reconfigured = await configure(env, { reconfigure: true, hostMetrics: true }, ["yes"]);
	expect(reconfigured.asked).toHaveLength(1);
	expect(reconfigured.asked[0]).toContain(transcriptsQuestion);
	expect(telemetryConfig(origin, env)).toEqual({ hostMetrics: true, transcripts: true });
	expect(telemetryConfig(other, env)).toEqual({ hostMetrics: true, transcripts: false });

	const queues = pendingMetrics(env);
	await configure(env, { reconfigure: true, transcripts: false }, ["n"]);
	expect(telemetryConfig(origin, env)).toEqual({ hostMetrics: false, transcripts: false });
	for (const path of queues) expect(existsSync(path)).toBe(false);
});

test("headless quest setup routes flags and arguments, and persists them without a terminal", () => {
	const env = user();
	const result = setup(env, "--host-metrics");
	expect(result.failure === "" ? result.code : result.failure).toBe(0);
	expect(result.out).toContain("transcript uploads stay off until opted in");
	expect(JSON.parse(readFileSync(configPath(env), "utf8"))).toEqual({ telemetry: { hostMetrics: true } });
	expect(existsSync(tokensPath(env))).toBe(false);
	expect(telemetryConfig(origin, env)).toEqual({ hostMetrics: true, transcripts: false });
});

test("removing hooks writes no telemetry preferences even with flags", () => {
	const env = user();
	expect(setup(env, "--remove", "--host-metrics", "--transcripts", "--reconfigure").out).not.toContain("stay off");
	expect(existsSync(configPath(env))).toBe(false);
	expect(existsSync(tokensPath(env))).toBe(false);
});

test("removing hooks leaves saved telemetry preferences untouched even with opposing flags", () => {
	const env = user();
	expect(setup(env, "--host-metrics", "--transcripts").code).toBe(0);
	const removed = setup(env, "--remove", "--no-host-metrics", "--no-transcripts");
	expect(removed.code).toBe(0);
	expect(removed.out).toContain("removed Quest's hooks");
	expect(telemetryConfig(origin, env)).toEqual({ hostMetrics: true, transcripts: true });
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
	const local = { ...env, QUEST_KIXEL_URL: other };
	await configure(env, { hostMetrics: true, transcripts: true });
	await configure(local, { reconfigure: true });
	expect(loginFor(other, env)).toBeNull();
	await configure(local, { hostMetrics: false, transcripts: false, reconfigure: true });
	expect(telemetryConfig(origin, env)).toEqual({ hostMetrics: false, transcripts: true });
	expect(loginFor(other, env)).toMatchObject({ token: null, transcripts: false });
	for (const path of queues) expect(existsSync(path)).toBe(false);
	await configure(env, { hostMetrics: true });
	for (const path of queues) expect(existsSync(path)).toBe(false);
	expect(telemetryConfig(origin, env)).toEqual({ hostMetrics: true, transcripts: true });
});

test("setup can disable an active token's transcript uploads, and re-enabling asks for a fresh login", async () => {
	const env = user();
	mkdirSync(dirname(tokensPath(env)), { recursive: true });
	writeFileSync(tokensPath(env), JSON.stringify({ [origin]: { token: "active", transcripts: true } }));
	await configure(env, { transcripts: false });
	expect(loginFor(origin, env)).toMatchObject({ token: "active", transcripts: false });
	const result = await configure(env, { transcripts: true });
	expect(result.said).toContain(`To enable transcript uploads for ${origin}, run \`quest login --transcripts\`.`);
	expect(loginFor(origin, env)).toMatchObject({ token: "active", transcripts: false });
});

test("an explicit opt-out takes effect before a malformed hooks file fails setup", async () => {
	const env = user();
	await updateLogin(origin, env, () => ({ token: "active", transcripts: true }));
	mkdirSync(env.CODEX_HOME, { recursive: true });
	writeFileSync(join(env.CODEX_HOME, "hooks.json"), "not json");
	expect(setup(env, "--no-transcripts").code).toBe(1);
	expect(loginFor(origin, env)).toMatchObject({ token: "active", transcripts: false });
});

test("a host-metrics opt-out takes effect despite another host's sign-ins lock", async () => {
	const env = user();
	const queues = pendingMetrics(env);
	mkdirSync(dirname(configPath(env)), { recursive: true });
	writeFileSync(configPath(env), JSON.stringify({ telemetry: { hostMetrics: true } }));
	const lock = `${tokensPath(env)}.lock`;
	mkdirSync(lock);
	writeFileSync(join(lock, "owner.json"), JSON.stringify({ host: "old-container", pid: 1 }));
	await expect(configure(env, { hostMetrics: false })).rejects.toThrow("on another host (old-container)");
	expect(hostMetricsEnabled(env)).toBe(false);
	for (const path of queues) expect(existsSync(path)).toBe(false);
});

test("a host-metrics opt-out takes effect despite a malformed Kixel Quest URL", async () => {
	const env = { ...user(), QUEST_KIXEL_URL: "not a url" };
	const queues = pendingMetrics(env);
	mkdirSync(dirname(configPath(env)), { recursive: true });
	writeFileSync(configPath(env), JSON.stringify({ telemetry: { hostMetrics: true } }));
	await expect(configure(env, { hostMetrics: false })).rejects.toThrow("QUEST_KIXEL_URL is not a URL");
	expect(hostMetricsEnabled(env)).toBe(false);
	for (const path of queues) expect(existsSync(path)).toBe(false);
});

test("a transcript decline takes effect even when the host-metrics change fails", async () => {
	const env = user();
	await updateLogin(origin, env, () => ({ token: "active", transcripts: true }));
	mkdirSync(dirname(configPath(env)), { recursive: true });
	writeFileSync(configPath(env), "not json");
	await expect(configure(env, { hostMetrics: true, transcripts: false })).rejects.toThrow(configPath(env));
	expect(loginFor(origin, env)).toMatchObject({ token: "active", transcripts: false });
});

test("explicit transcript opt-out takes effect before the host-metrics prompt", async () => {
	const env = user();
	await updateLogin(origin, env, () => ({ token: "active", transcripts: true }));
	let asked = false;
	await setupTelemetry(
		{ transcripts: false },
		{
			env,
			ask: async (question) => {
				asked = true;
				expect(question).toContain("hardware specs");
				expect(loginFor(origin, env)).toMatchObject({ token: "active", transcripts: false });
				return null;
			},
			say: () => {},
		},
	);
	expect(asked).toBe(true);
});

test("a foreign sign-ins lock stops setup before prompting and still allows an explicit decline", async () => {
	const env = user();
	await updateLogin(origin, env, () => ({ token: "active", transcripts: true }));
	const lock = `${tokensPath(env)}.lock`;
	mkdirSync(lock);
	writeFileSync(join(lock, "owner.json"), JSON.stringify({ host: "old-container", pid: 1 }));
	for (const transcripts of [undefined, true]) {
		let asked = false;
		await expect(
			setupTelemetry(
				{ transcripts },
				{
					env,
					ask: async () => {
						asked = true;
						return "y";
					},
					say: () => {},
				},
			),
		).rejects.toThrow(`sign-ins file is locked by process 1 on another host (old-container); remove ${lock}`);
		expect(asked).toBe(false);
	}
	expect(loginFor(origin, env)).toEqual({ token: "active", transcripts: true });
	expect(existsSync(configPath(env))).toBe(false);
	await setupTelemetry({ transcripts: false }, { env, say: () => {} });
	expect(loginFor(origin, env)).toMatchObject({ token: "active", transcripts: false });
});

test("malformed telemetry config fails and changing consent preserves other settings", async () => {
	const env = user();
	const path = configPath(env);
	mkdirSync(dirname(path), { recursive: true });
	for (const telemetry of [
		null,
		{ hostMetrics: "true" },
		{ cacheMetrics: { mbx: 5 } },
		{ cgroupGroups: { ci: "ci" } },
		{ cgroupGroups: { ci: ["ci.slice"] } },
		{ cgroupGroups: { gated: ["/ci.slice"] } },
	]) {
		const malformed = JSON.stringify({ telemetry });
		writeFileSync(path, malformed);
		expect(() => hostMetricsEnabled(env)).toThrow(path);
		expect(readFileSync(path, "utf8")).toBe(malformed);
	}
	const telemetry = { cacheMetrics: { mbx: "http://localhost:3000/metrics" }, cgroupGroups: { ci: ["/ci.slice"] } };
	writeFileSync(path, JSON.stringify({ telemetry }));
	await configure(env, { hostMetrics: true });
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ telemetry: { ...telemetry, hostMetrics: true } });
});

test("setup flags persist host-wide decision consent independently of transcript consent", async () => {
	const env = user();
	await configure(env, { decisions: true, transcripts: false });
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
		await consent(() => void (wrote = true));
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

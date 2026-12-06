import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "bun:test";

import {
	hostMetricsEnabled,
	setupTelemetry,
} from "../packages/cli/src/telemetry-config";
import {
	loginFor,
	tokenFor,
	tokensPath,
	updateLogin,
} from "../packages/cli/src/tokens";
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
			terminal: {
				data(terminal: { write(text: string): number }, data: Uint8Array): void;
			};
		},
	): { exitCode: number | null; exited: Promise<number>; kill(): void };
};

const origin = "https://kixel.quest";
const other = "http://localhost:8787";
const bin = fileURLToPath(
	new URL("../packages/cli/src/bin.ts", import.meta.url),
);
const command = [process.execPath, "--no-env-file", bin, "setup"];
const configPath = (env: NodeJS.ProcessEnv) =>
	join(dirname(tokensPath(env)), "config.json");
const declinesPath = (env: NodeJS.ProcessEnv) =>
	join(dirname(tokensPath(env)), "transcript-declines.json");

function user() {
	const home = tempDir();
	return {
		...process.env,
		CLAUDE_CONFIG_DIR: join(home, "claude"),
		CODEX_HOME: join(home, "codex"),
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_STATE_HOME: join(home, "state"),
		XDG_CACHE_HOME: join(home, "cache"),
		QUEST_KIXEL_URL: origin,
	};
}

function setup(env: NodeJS.ProcessEnv, ...args: string[]) {
	const result = spawnSync(command[0]!, [...command.slice(1), ...args], {
		env,
		encoding: "utf8",
	});
	return { code: result.status, out: result.stdout, err: result.stderr };
}

async function terminalSetup(
	env: NodeJS.ProcessEnv,
	args: string[],
	answers: string[],
): Promise<string> {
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

test.skipIf(process.platform === "win32")(
	"non-TTY setup leaves both choices for the first terminal setup",
	async () => {
		const env = user();
		expect(
			await terminalSetup(env, ["--remove", "--reconfigure"], []),
		).not.toContain("[y/N]");
		const unattended = setup(env);
		expect(unattended.code).toBe(0);
		expect(unattended.out).toContain("stay off until opted in");
		expect(existsSync(configPath(env))).toBe(false);
		expect(existsSync(tokensPath(env))).toBe(false);
		expect(telemetryConfig(origin, env)).toEqual({
			hostMetrics: false,
			transcripts: false,
		});

		const first = await terminalSetup(env, [], ["", ""]);
		expect(first).toContain("hardware specs");
		expect(first).toContain(
			`agent transcripts, and the decision records read from them, with its session records to ${origin}?`,
		);
		expect(JSON.parse(readFileSync(configPath(env), "utf8"))).toEqual({
			telemetry: { hostMetrics: false },
		});
		expect(loginFor(origin, env)).toMatchObject({
			token: null,
			transcripts: false,
		});
		expect(tokenFor(origin, env)).toBeNull();
		for (const path of [configPath(env), declinesPath(env)])
			expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(configPath(env))).mode & 0o777).toBe(0o700);

		expect(await terminalSetup(env, [], [])).not.toContain("[y/N]");
		expect(telemetryConfig(origin, env)).toEqual({
			hostMetrics: false,
			transcripts: false,
		});

		const reconfigured = await terminalSetup(
			env,
			["--reconfigure", "--host-metrics"],
			["yes"],
		);
		expect(reconfigured).toContain(
			`agent transcripts, and the decision records read from them, with its session records to ${origin}?`,
		);
		expect(reconfigured).not.toContain("hardware specs");
		expect(telemetryConfig(origin, env)).toEqual({
			hostMetrics: true,
			transcripts: true,
		});
		expect(telemetryConfig(other, env)).toEqual({
			hostMetrics: true,
			transcripts: false,
		});

		const queues = pendingMetrics(env);
		await terminalSetup(env, ["--reconfigure", "--no-transcripts"], ["n"]);
		expect(telemetryConfig(origin, env)).toEqual({
			hostMetrics: false,
			transcripts: false,
		});
		for (const path of queues) expect(existsSync(path)).toBe(false);
	},
);

test("removing hooks leaves telemetry preferences untouched even with flags", () => {
	const env = user();
	expect(
		setup(env, "--remove", "--host-metrics", "--transcripts", "--reconfigure")
			.out,
	).not.toContain("stay off");
	expect(existsSync(configPath(env))).toBe(false);
	expect(existsSync(tokensPath(env))).toBe(false);
	expect(setup(env, "--host-metrics", "--transcripts").code).toBe(0);
	const removed = setup(
		env,
		"--remove",
		"--no-host-metrics",
		"--no-transcripts",
	);
	expect(removed.code).toBe(0);
	expect(removed.out).toContain("removed Quest's hooks");
	expect(telemetryConfig(origin, env)).toEqual({
		hostMetrics: true,
		transcripts: true,
	});
});

function pendingMetrics(env: ReturnType<typeof user>): string[] {
	const state = join(env.XDG_STATE_HOME, "quest");
	return [
		join(state, "records", "host-metrics"),
		join(state, "host-runs"),
		join(state, "cache-savings"),
	].map((path) => {
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "pending"), "test metrics");
		return path;
	});
}

test("flags work without a terminal and metrics opt-out clears data with the sender stopped", () => {
	const env = user();
	const queues = pendingMetrics(env);
	const local = { ...env, QUEST_KIXEL_URL: other };
	expect(setup(env, "--host-metrics", "--transcripts").code).toBe(0);
	expect(setup(local, "--reconfigure").code).toBe(0);
	expect(loginFor(other, env)).toBeNull();
	expect(
		setup(local, "--no-host-metrics", "--no-transcripts", "--reconfigure").code,
	).toBe(0);
	expect(telemetryConfig(origin, env)).toEqual({
		hostMetrics: false,
		transcripts: true,
	});
	expect(loginFor(other, env)).toMatchObject({
		token: null,
		transcripts: false,
	});
	for (const path of queues) expect(existsSync(path)).toBe(false);
	expect(setup(env, "--host-metrics").code).toBe(0);
	for (const path of queues) expect(existsSync(path)).toBe(false);
	expect(telemetryConfig(origin, env)).toEqual({
		hostMetrics: true,
		transcripts: true,
	});
});

test("setup can disable an active token's transcript uploads, and re-enabling asks for a fresh login", () => {
	const env = user();
	mkdirSync(dirname(tokensPath(env)), { recursive: true });
	writeFileSync(
		tokensPath(env),
		JSON.stringify({ [origin]: { token: "active", transcripts: true } }),
	);
	expect(setup(env, "--no-transcripts").code).toBe(0);
	expect(loginFor(origin, env)).toMatchObject({
		token: "active",
		transcripts: false,
	});
	const result = setup(env, "--transcripts");
	expect(result.code).toBe(0);
	expect(result.out).toContain(
		`To enable transcript uploads for ${origin}, run \`quest login --transcripts\`.`,
	);
	expect(loginFor(origin, env)).toMatchObject({
		token: "active",
		transcripts: false,
	});
});

test("explicit opt-outs take effect despite a malformed settings file or another host's lock", async () => {
	const env = user();
	const queues = pendingMetrics(env);
	await updateLogin(origin, env, () => ({
		token: "active",
		transcripts: true,
	}));
	writeFileSync(
		configPath(env),
		JSON.stringify({ telemetry: { hostMetrics: true } }),
	);
	mkdirSync(env.CODEX_HOME, { recursive: true });
	writeFileSync(join(env.CODEX_HOME, "hooks.json"), "not json");
	expect(setup(env, "--no-transcripts").code).toBe(1);
	expect(loginFor(origin, env)).toMatchObject({
		token: "active",
		transcripts: false,
	});
	const lock = `${tokensPath(env)}.lock`;
	mkdirSync(lock);
	writeFileSync(
		join(lock, "owner.json"),
		JSON.stringify({ host: "old-container", pid: 1 }),
	);
	const result = setup(env, "--no-host-metrics");
	expect(result.code).toBe(1);
	expect(result.err).toContain("on another host (old-container)");
	expect(hostMetricsEnabled(env)).toBe(false);
	for (const path of queues) expect(existsSync(path)).toBe(false);
});

test("a host-metrics opt-out takes effect despite a malformed Kixel Quest URL", () => {
	const env = { ...user(), QUEST_KIXEL_URL: "not a url" };
	const queues = pendingMetrics(env);
	mkdirSync(dirname(configPath(env)), { recursive: true });
	writeFileSync(
		configPath(env),
		JSON.stringify({ telemetry: { hostMetrics: true } }),
	);
	const result = setup(env, "--no-host-metrics");
	expect(result.code).toBe(1);
	expect(result.err).toContain("QUEST_KIXEL_URL: not a url is not a URL");
	expect(hostMetricsEnabled(env)).toBe(false);
	for (const path of queues) expect(existsSync(path)).toBe(false);
});

test("a transcript decline takes effect even when the host-metrics change fails", async () => {
	const env = user();
	await updateLogin(origin, env, () => ({
		token: "active",
		transcripts: true,
	}));
	writeFileSync(configPath(env), "not json");
	const result = setup(env, "--host-metrics", "--no-transcripts");
	expect(result.code).toBe(1);
	expect(loginFor(origin, env)).toMatchObject({
		token: "active",
		transcripts: false,
	});
});

test("explicit transcript opt-out takes effect before the host-metrics prompt", async () => {
	const env = user();
	await updateLogin(origin, env, () => ({
		token: "active",
		transcripts: true,
	}));
	let asked = false;
	await setupTelemetry(
		{ transcripts: false },
		{
			env,
			ask: async (question) => {
				asked = true;
				expect(question).toContain("hardware specs");
				expect(loginFor(origin, env)).toMatchObject({
					token: "active",
					transcripts: false,
				});
				return null;
			},
			say: () => {},
		},
	);
	expect(asked).toBe(true);
});

test("a foreign sign-ins lock stops setup before prompting and still allows an explicit decline", async () => {
	const env = user();
	await updateLogin(origin, env, () => ({
		token: "active",
		transcripts: true,
	}));
	const lock = `${tokensPath(env)}.lock`;
	mkdirSync(lock);
	writeFileSync(
		join(lock, "owner.json"),
		JSON.stringify({ host: "old-container", pid: 1 }),
	);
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
		).rejects.toThrow(
			`sign-ins file is locked by process 1 on another host (old-container); remove ${lock}`,
		);
		expect(asked).toBe(false);
	}
	expect(loginFor(origin, env)).toEqual({ token: "active", transcripts: true });
	expect(existsSync(configPath(env))).toBe(false);
	await setupTelemetry({ transcripts: false }, { env, say: () => {} });
	expect(loginFor(origin, env)).toMatchObject({
		token: "active",
		transcripts: false,
	});
});

test("malformed telemetry config fails and changing consent preserves other settings", () => {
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
	const telemetry = {
		cacheMetrics: { mbx: "http://localhost:3000/metrics" },
		cgroupGroups: { ci: ["/ci.slice"] },
	};
	writeFileSync(path, JSON.stringify({ telemetry }));
	expect(setup(env, "--host-metrics").code).toBe(0);
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
		telemetry: { ...telemetry, hostMetrics: true },
	});
});

test("setup flags persist host-wide decision consent independently of transcript consent", () => {
	const env = user();
	expect(setup(env, "--decisions", "--no-transcripts").code).toBe(0);
	expect(
		JSON.parse(readFileSync(configPath(env), "utf8")).telemetry.decisions,
	).toBe(true);
	expect(setup(env, "--no-decisions").code).toBe(0);
	expect(
		JSON.parse(readFileSync(configPath(env), "utf8")).telemetry.decisions,
	).toBe(false);
});

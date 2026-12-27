import { closeSync, fstatSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { logDirectory } from "../pr/waits";
import { acquire, unlock, waiting } from "../sys/state-io";
import { configDirectory, isObject, readObject, writeObject } from "../sys/user-config";
import { ingestTarget } from "./tokens";
import { INGEST_URL } from "./variables";

interface Config {
	worktreesDir?: string;
	telemetry?: {
		hostMetrics?: boolean;
	};
}

const configPath = (env: NodeJS.ProcessEnv) => join(configDirectory(env), "config.json");

function readConfig(env: NodeJS.ProcessEnv, fd?: number): Config {
	const path = configPath(env);
	const config = readObject(path, fd);
	if (
		config.worktreesDir !== undefined &&
		(typeof config.worktreesDir !== "string" || config.worktreesDir.trim() === "")
	)
		throw new Error(`${path}: worktreesDir must be a non-empty string`);
	const telemetry = config.telemetry;
	if (telemetry === undefined) return config;
	if (!isObject(telemetry)) throw new Error(`${path}: telemetry must be an object`);
	const { hostMetrics } = telemetry;
	if (hostMetrics !== undefined && typeof hostMetrics !== "boolean")
		throw new Error(`${path}: telemetry.hostMetrics must be a boolean`);
	return config as Config;
}

/** Whether this host opted in to host metrics: its gate runs and agent admission waits. */
export function hostMetricsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return readConfig(env).telemetry?.hostMetrics ?? false;
}

function consentVersion(env: NodeJS.ProcessEnv): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(configPath(env), "r");
		if (!readConfig(env, fd).telemetry?.hostMetrics) return undefined;
		// The descriptor pins the settings read above. Setup replaces the file on every consent change.
		const { dev, ino, ctimeNs } = fstatSync(fd, { bigint: true });
		return `${dev}:${ino}:${ctimeNs}`;
	} catch (error) {
		if (fd !== undefined || (error as NodeJS.ErrnoException).code !== "ENOENT") warnHostMetrics(error);
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** Capture consent now and persist only if it survives unchanged, serialized with opt-out and purge. */
export function hostMetricsConsent(env: NodeJS.ProcessEnv = process.env) {
	const version = consentVersion(env);
	if (version === undefined) return undefined;
	return (write: () => void | Promise<void>): Promise<void> =>
		holdingHostMetrics(env, () => {
			if (consentVersion(env) === version) return write();
		});
}

/** Report an automatic host metrics failure without changing the measured operation's outcome. */
export function warnHostMetrics(error: unknown): void {
	process.stderr.write(`quest: host metrics: ${error instanceof Error ? error.message : String(error)}\n`);
}

async function holdingHostMetrics(env: NodeJS.ProcessEnv, action: () => void | Promise<void>): Promise<void> {
	const dir = configDirectory(env);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const lock = join(dir, "host-metrics.lock");
	await waiting(async () => {
		const token = acquire(lock, "host metrics consent");
		try {
			await action();
		} finally {
			unlock(lock, token);
		}
	});
}

/** Apply any explicit or first-run telemetry choices made at setup. */
export async function setupTelemetry(
	options: { hostMetrics?: boolean; reconfigure?: boolean },
	deps: {
		env: NodeJS.ProcessEnv;
		ask?: (question: string) => Promise<string | null>;
		say(line: string): void;
	},
): Promise<void> {
	const { env, ask, say } = deps;
	const { hostMetrics } = options;
	try {
		if (ingestTarget(env) === null && !env[INGEST_URL]?.trim() && hostMetrics === undefined && !options.reconfigure)
			return;
	} catch (error) {
		// A broken upload configuration must not block consent changes or hook installation.
		warnHostMetrics(error);
	}
	if (hostMetrics !== undefined) await setHostMetrics(hostMetrics, env);
	if (hostMetrics === undefined) {
		const savedHost = readConfig(env).telemetry?.hostMetrics;
		if (savedHost === undefined || options.reconfigure) {
			const answer = await ask?.(
				"Upload this host's gated command runs (times and unwrapped program/task names) and agent " +
					"admission waits to Kixel Quest? " +
					"(No file contents, secrets, or command arguments.) [y/N] ",
			);
			if (answer != null) await setHostMetrics(["y", "yes"].includes(answer.trim().toLowerCase()), env);
			else if (savedHost === undefined)
				say("host metrics stay off until opted in via interactive `quest setup` or its flags.");
		}
	}
}

function setHostMetrics(enabled: boolean, env: NodeJS.ProcessEnv): Promise<void> {
	return holdingHostMetrics(env, () => {
		const config = readConfig(env);
		const previous = config.telemetry?.hostMetrics;
		const save = () =>
			writeObject(configPath(env), { ...config, telemetry: { ...config.telemetry, hostMetrics: enabled } });
		// Disable collectors before deleting their queues. A later opt-in also finishes any interrupted cleanup.
		if (!enabled && previous !== false) save();
		if (!enabled || previous === false) {
			// An older quest logged under cache-savings.
			for (const name of [join("records", "host-metrics"), "host-runs", "cache-savings"])
				rmSync(logDirectory(name, env), { recursive: true, force: true });
		}
		if (enabled && previous !== true) save();
	});
}

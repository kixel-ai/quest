import { closeSync, fstatSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CONFIGURED_GROUPS, type CgroupPrefixes } from "@kixel-ai/quest-core/core";
import { TRANSCRIPTS_QUESTION, answeredYes } from "./login";
import { declineTranscripts, kixelUrl, loginFor, updateLogin } from "./tokens";
import { transcriptsRefused } from "./transcripts";
import { configDirectory, isObject, readObject, writeObject } from "./user-config";
import { logDirectory } from "./waits";
import { acquire, unlock, waiting } from "./worktree";

interface Config {
	telemetry?: {
		decisions?: boolean;
		hostMetrics?: boolean;
		cacheMetrics?: { mbx?: string; nix?: string };
		cgroupGroups?: CgroupPrefixes;
	};
}

const configPath = (env: NodeJS.ProcessEnv) => join(configDirectory(env), "config.json");

function readConfig(env: NodeJS.ProcessEnv, fd?: number): Config {
	const path = configPath(env);
	const config = readObject(path, fd);
	const telemetry = config.telemetry;
	if (telemetry === undefined) return config;
	if (!isObject(telemetry)) throw new Error(`${path}: telemetry must be an object`);
	const { hostMetrics, cacheMetrics, cgroupGroups, decisions } = telemetry;
	if (decisions !== undefined && typeof decisions !== "boolean")
		throw new Error(`${path}: telemetry.decisions must be a boolean`);
	if (hostMetrics !== undefined && typeof hostMetrics !== "boolean")
		throw new Error(`${path}: telemetry.hostMetrics must be a boolean`);
	if (
		cacheMetrics !== undefined &&
		(!isObject(cacheMetrics) ||
			[cacheMetrics.mbx, cacheMetrics.nix].some(
				(endpoint) => endpoint !== undefined && typeof endpoint !== "string",
			))
	)
		throw new Error(`${path}: telemetry.cacheMetrics must be an object with string endpoints`);
	if (
		cgroupGroups !== undefined &&
		(!isObject(cgroupGroups) ||
			!Object.entries(cgroupGroups).every(
				([group, prefixes]) =>
					(CONFIGURED_GROUPS as readonly string[]).includes(group) &&
					Array.isArray(prefixes) &&
					prefixes.every((prefix) => typeof prefix === "string" && /^\/[^\0]/.test(prefix)),
			))
	)
		throw new Error(
			`${path}: telemetry.cgroupGroups must map ${CONFIGURED_GROUPS.join(", ")} to arrays of cgroup path prefixes starting with /`,
		);
	return config as Config;
}

/** Whether this host opted in to ingest decision uploads. */
export function decisionsEnabled(env: NodeJS.ProcessEnv): boolean {
	return readConfig(env).telemetry?.decisions === true;
}

/** Whether this host opted in to host metrics. */
export function hostMetricsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return readConfig(env).telemetry?.hostMetrics ?? false;
}

/** The local cache `/metrics` endpoints `config.json` names, each an http(s) URL; none unless configured. */
export function cacheMetricsEndpoints(env: NodeJS.ProcessEnv = process.env): { mbx?: string; nix?: string } {
	const configured = readConfig(env).telemetry?.cacheMetrics ?? {};
	const endpoints: { mbx?: string; nix?: string } = {};
	for (const source of ["mbx", "nix"] as const) {
		const url = configured[source];
		if (url === undefined) continue;
		if (!/^https?:\/\/[^/\s]/.test(url))
			throw new Error(`${configPath(env)}: telemetry.cacheMetrics.${source} must be an http or https URL`);
		endpoints[source] = url;
	}
	return endpoints;
}

/** The cgroup path prefixes `config.json` attributes to each configurable workload group; none unless configured. */
export function cgroupPrefixes(env: NodeJS.ProcessEnv = process.env): CgroupPrefixes {
	return readConfig(env).telemetry?.cgroupGroups ?? {};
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

/** The local choices, including a pre-login transcript choice. Uploads also need a current, unrefused token. */
export function telemetryConfig(url: string, env: NodeJS.ProcessEnv = process.env) {
	return { hostMetrics: hostMetricsEnabled(env), transcripts: loginFor(url, env)?.transcripts ?? false };
}

/** Apply any explicit or first-run telemetry choices made at setup. */
export async function setupTelemetry(
	options: { decisions?: boolean; hostMetrics?: boolean; transcripts?: boolean; reconfigure?: boolean },
	deps: {
		env: NodeJS.ProcessEnv;
		ask?: (question: string) => Promise<string | null>;
		say(line: string): void;
	},
): Promise<void> {
	const { env, ask, say } = deps;
	// Explicit choices take effect before any prompt, each attempted even if the other fails, so a decline in one
	// store never waits on the other. The origin resolves inside the transcript step, so a malformed URL cannot
	// block the host-wide opt-out.
	const failures: string[] = [];
	const attempt = async (step: () => unknown) => {
		try {
			await step();
		} catch (error) {
			failures.push(error instanceof Error ? error.message : String(error));
		}
	};
	const { hostMetrics, transcripts, decisions } = options;
	if (decisions !== undefined)
		await attempt(() =>
			holdingHostMetrics(env, () => {
				const config = readConfig(env);
				writeObject(configPath(env), { ...config, telemetry: { ...config.telemetry, decisions } });
			}),
		);
	if (transcripts !== undefined) await attempt(() => setTranscripts(kixelUrl(env), transcripts, deps));
	if (hostMetrics !== undefined) await attempt(() => setHostMetrics(hostMetrics, env));
	if (failures.length > 0) throw new Error(failures.join("; "));
	const url = kixelUrl(env);
	// Otherwise take the sign-ins lock once up front, so one held from another host fails before any prompt.
	if (transcripts === undefined) await updateLogin(url, env, (current) => current);
	const unresolved: string[] = [];
	if (hostMetrics === undefined) {
		const savedHost = readConfig(env).telemetry?.hostMetrics;
		if (savedHost === undefined || options.reconfigure) {
			const answer = await ask?.(
				"Upload this host's hardware specs, periodic CPU/RAM/PSI/disk/network-byte rollups, per-command CPU/RAM/IO " +
					"and unwrapped program/task/recipe names, and cache hit/miss savings to Kixel Quest? " +
					"(No file contents, secrets, or command arguments.) [y/N] ",
			);
			if (answer != null) await setHostMetrics(answeredYes(answer), env);
			else if (savedHost === undefined) unresolved.push("host metrics");
		}
	}
	if (transcripts === undefined) {
		const saved = loginFor(url, env);
		if (saved === null || options.reconfigure) {
			const answer = await ask?.(TRANSCRIPTS_QUESTION(url));
			if (answer != null) await setTranscripts(url, answeredYes(answer), deps);
			else if (saved === null) unresolved.push("transcript uploads");
		}
	}
	if (unresolved.length > 0)
		say(`${unresolved.join(" and ")} stay off until opted in via interactive \`quest setup\` or its flags.`);
}

async function setTranscripts(
	url: string,
	transcripts: boolean,
	{ env, say }: { env: NodeJS.ProcessEnv; say(line: string): void },
) {
	if (!transcripts) return declineTranscripts(url, env);
	// A sign-in may have finished while setup waited for answers. Keep its token and check its current consent.
	let needsLogin = false;
	await updateLogin(url, env, (current) => {
		if (current?.token != null) {
			needsLogin = !current.transcripts || transcriptsRefused(url, current.token, env);
			return current;
		}
		if (current?.transcripts) return current;
		return { token: null, transcripts: true };
	});
	if (needsLogin) say(`To enable transcript uploads for ${url}, run \`quest login --transcripts\`.`);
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
			for (const name of [join("records", "host-metrics"), "host-runs", "cache-savings"])
				rmSync(logDirectory(name, env), { recursive: true, force: true });
		}
		if (enabled && previous !== true) save();
	});
}

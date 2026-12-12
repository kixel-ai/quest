import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TRANSCRIPTS_QUESTION, answeredYes } from "./login";
import { declineTranscripts, ingestTarget, kixelUrl, loginFor, updateLogin } from "./tokens";
import { transcriptsRefused } from "./transcripts";
import { configDirectory, digest, isObject, readObject, writeObject } from "./user-config";
import { logDirectory } from "./waits";
import { acquire, unlock, waiting } from "./worktree";

/** An ingest origin this host agreed to upload transcripts to, and when, epoch ms: only sessions from then on count. */
export interface TranscriptConsent {
	origin: string;
	since: number;
}

interface Config {
	telemetry?: {
		decisions?: boolean;
		hostMetrics?: boolean;
		/** This host's ingest transcript consent, or false once declined. */
		transcripts?: TranscriptConsent | false;
	};
}

const configPath = (env: NodeJS.ProcessEnv) => join(configDirectory(env), "config.json");

function readConfig(env: NodeJS.ProcessEnv, fd?: number): Config {
	const path = configPath(env);
	const config = readObject(path, fd);
	const telemetry = config.telemetry;
	if (telemetry === undefined) return config;
	if (!isObject(telemetry)) throw new Error(`${path}: telemetry must be an object`);
	const { hostMetrics, decisions, transcripts } = telemetry;
	if (decisions !== undefined && typeof decisions !== "boolean")
		throw new Error(`${path}: telemetry.decisions must be a boolean`);
	if (hostMetrics !== undefined && typeof hostMetrics !== "boolean")
		throw new Error(`${path}: telemetry.hostMetrics must be a boolean`);
	if (
		transcripts !== undefined &&
		transcripts !== false &&
		!(
			isObject(transcripts) &&
			Object.keys(transcripts).length === 2 &&
			typeof transcripts.origin === "string" &&
			Number.isSafeInteger(transcripts.since)
		)
	)
		throw new Error(`${path}: telemetry.transcripts must be false or {"origin": <URL>, "since": <epoch ms>}`);
	return config as Config;
}

/** This host's ingest transcript consent, or null when it holds none. */
export function transcriptConsent(env: NodeJS.ProcessEnv): TranscriptConsent | null {
	return readConfig(env).telemetry?.transcripts || null;
}

/** Where ingest transcript uploads keep their cursors and pending uploads: one directory per origin, under its digest. */
export function ingestTranscriptsDirectory(env: NodeJS.ProcessEnv, origin?: string): string {
	const root = join(logDirectory("records", env), "ingest-transcripts");
	return origin === undefined ? root : join(root, digest(origin));
}

/** Run `action` holding the lock every telemetry consent change takes, so nothing sent under it outlives an opt-out. */
export function holdingTelemetry(env: NodeJS.ProcessEnv, action: () => void | Promise<void>): Promise<void> {
	return holdingHostMetrics(env, action);
}

/** The setup question for transcript uploads to the ingest server at `origin`. */
export const INGEST_TRANSCRIPTS_QUESTION = (origin: string) =>
	`Upload the transcripts of the sessions this host starts from now on, sub-agents included, to the ingest server at ${origin}? ` +
	"A transcript holds everything a session saw, which can include pasted secrets and file contents; every read-only " +
	"(quest_ro) token for that server can read it, stored rows never expire, and opting out later deletes nothing " +
	"already stored. [y/N] ";

/** Whether this host opted in to ingest decision uploads. */
export function decisionsEnabled(env: NodeJS.ProcessEnv): boolean {
	return readConfig(env).telemetry?.decisions === true;
}

/** Whether this host opted in to host metrics: its gate runs, agent admission waits, and cache savings. */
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

/** What setup asks and says with, and its clock for an opt-in's instant. */
interface SetupDependencies {
	env: NodeJS.ProcessEnv;
	ask?: (question: string) => Promise<string | null>;
	say(line: string): void;
	now?: () => number;
}

/** Apply any explicit or first-run telemetry choices made at setup. */
export async function setupTelemetry(
	options: { decisions?: boolean; hostMetrics?: boolean; transcripts?: boolean; reconfigure?: boolean },
	deps: SetupDependencies,
): Promise<void> {
	const { env, ask, say } = deps;
	// Explicit choices take effect before any prompt, each attempted even if the other fails, so a decline in one
	// store never waits on the other. The origins resolve inside the transcript step, so a malformed URL cannot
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
				// A rewrite replaces the file, which voids every host-metrics consent captured from it.
				if (config.telemetry?.decisions === decisions) return;
				writeObject(configPath(env), { ...config, telemetry: { ...config.telemetry, decisions } });
			}),
		);
	if (transcripts !== undefined) await attempt(() => setTranscripts(transcripts, deps));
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
				"Upload this host's gated command runs (CPU/RAM/IO and unwrapped program/task/recipe names), agent " +
					"admission waits, and cache hit/miss savings to Kixel Quest? " +
					"(No file contents, secrets, or command arguments.) [y/N] ",
			);
			if (answer != null) await setHostMetrics(answeredYes(answer), env);
			else if (savedHost === undefined) unresolved.push("host metrics");
		}
	}
	if (transcripts === undefined) {
		const ingest = ingestTarget(env);
		// Under ingest the question addresses the ingest origin, and is unset for one this host has not answered for.
		let unset: boolean;
		if (ingest) {
			const saved = readConfig(env).telemetry?.transcripts;
			unset = saved === undefined || (saved !== false && saved.origin !== ingest.url);
		} else unset = loginFor(url, env) === null;
		if (unset || options.reconfigure) {
			const answer = await ask?.(ingest ? INGEST_TRANSCRIPTS_QUESTION(ingest.url) : TRANSCRIPTS_QUESTION(url));
			if (answer != null) await setTranscripts(answeredYes(answer), deps);
			else if (unset) unresolved.push("transcript uploads");
		}
	}
	if (unresolved.length > 0)
		say(`${unresolved.join(" and ")} stay off until opted in via interactive \`quest setup\` or its flags.`);
}

/**
 * Opt in to transcript uploads at the configured ingest server, or else the Kixel Quest sign-in, or decline them at
 * every store: the ingest consent and its local state, and the sign-in's consent, each attempted whatever the other does.
 */
async function setTranscripts(transcripts: boolean, deps: SetupDependencies) {
	const { env, say, now = Date.now } = deps;
	if (!transcripts) {
		const failures: string[] = [];
		for (const step of [
			// Recorded as an answer only where ingest is configured, so a host without it keeps config.json as it was.
			() => setIngestTranscripts(false, env, now(), () => ingestTarget(env) !== null),
			() => declineTranscripts(kixelUrl(env), env),
		])
			try {
				await step();
			} catch (error) {
				failures.push(error instanceof Error ? error.message : String(error));
			}
		if (failures.length > 0) throw new Error(failures.join("; "));
		return;
	}
	const ingest = ingestTarget(env);
	if (ingest) {
		await setIngestTranscripts(ingest.url, env, now());
		say(`Transcripts of sessions started from now on upload to ${ingest.url}.`);
		return;
	}
	const url = kixelUrl(env);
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

/**
 * Consent to ingest transcript uploads at `origin` from `now`, or decline them (false), withdrawing any consent held
 * and saving the decline as an answer when `answered` says to. Consent already held for `origin` keeps its instant and
 * leaves `config.json` alone; any other change drops every cursor and pending upload not bound to the consent that
 * results.
 */
function setIngestTranscripts(
	origin: string | false,
	env: NodeJS.ProcessEnv,
	now: number,
	answered: () => boolean = () => true,
): Promise<void> {
	return holdingHostMetrics(env, () => {
		const config = readConfig(env);
		const saved = config.telemetry?.transcripts;
		const save = (transcripts: TranscriptConsent | false) =>
			writeObject(configPath(env), { ...config, telemetry: { ...config.telemetry, transcripts } });
		const root = ingestTranscriptsDirectory(env);
		// Withdrawn before its state is deleted, and a later opt-in finishes any interrupted cleanup.
		if (origin === false) {
			if (saved) save(false);
			rmSync(root, { recursive: true, force: true });
			if (saved === undefined && answered()) save(false);
			return;
		}
		if (saved && saved.origin === origin) {
			const kept = digest(origin);
			for (const name of existsSync(root) ? readdirSync(root) : [])
				if (name !== kept) rmSync(join(root, name), { recursive: true, force: true });
			return;
		}
		save({ origin, since: now });
		rmSync(root, { recursive: true, force: true });
	});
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

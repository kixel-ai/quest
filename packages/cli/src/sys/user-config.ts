import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Where the Quest user's configuration lives. */
export function configDirectory(env: NodeJS.ProcessEnv): string {
	return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "quest");
}

/** Whether a JSON value is an object with named fields. */
export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A short, stable file name for `text`. */
export const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Read a configuration object, with no settings when the file is missing. */
export function readObject(path: string, fd?: number): Record<string, unknown> {
	let text: string;
	try {
		text = readFileSync(fd ?? path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`${path} is not JSON: ${(error as Error).message}`);
	}
	if (!isObject(parsed)) throw new Error(`${path} does not hold a JSON object`);
	return parsed;
}

interface Config {
	worktreesDir?: string;
	authorizedOrgs?: string[];
	telemetry?: {
		hostMetrics?: boolean;
	};
}

export const configPath = (env: NodeJS.ProcessEnv) => join(configDirectory(env), "config.json");

export function readConfig(env: NodeJS.ProcessEnv, fd?: number): Config {
	const path = configPath(env);
	const config = readObject(path, fd);
	if (
		config.worktreesDir !== undefined &&
		(typeof config.worktreesDir !== "string" || config.worktreesDir.trim() === "")
	)
		throw new Error(`${path}: worktreesDir must be a non-empty string`);
	const { authorizedOrgs, telemetry } = config;
	if (
		authorizedOrgs !== undefined &&
		(!Array.isArray(authorizedOrgs) ||
			authorizedOrgs.some((owner) => typeof owner !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(owner)))
	)
		throw new Error(`${path}: authorizedOrgs must be an array of GitHub owner names`);
	if (telemetry === undefined) return config;
	if (!isObject(telemetry)) throw new Error(`${path}: telemetry must be an object`);
	const { hostMetrics } = telemetry;
	if (hostMetrics !== undefined && typeof hostMetrics !== "boolean")
		throw new Error(`${path}: telemetry.hostMetrics must be a boolean`);
	return config as Config;
}

/** Replace a private configuration file atomically. */
export function writeObject(path: string, value: object): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const next = `${path}.${randomUUID()}.new`;
	try {
		writeFileSync(next, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600, flag: "wx" });
		renameSync(next, path);
	} finally {
		rmSync(next, { force: true });
	}
}

/** A server's origin and this host's bearer token for it, as `ingest.json` and `query.json` hold them. */
export interface Target {
	url: string;
	token: string;
}

/**
 * `value` as an origin, failing on a malformed URL, one that would send a token in clear (anything but HTTPS, or HTTP
 * to this host), or one with a path, since the server's routes sit at the root of its origin. `name` says where the
 * value came from; errors leave the value out, since a URL can carry credentials in its user info or query.
 */
export function httpsOrigin(name: string, value: string, example = "https://kixel.quest"): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`${name} is not a URL`);
	}
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
		throw new Error(`${name} is not an HTTPS URL`);
	if (url.pathname !== "/" || url.search || url.hash || url.username || url.password)
		throw new Error(`${name} is not an origin, such as ${example}`);
	return url.origin;
}

/** A private file held no JSON. */
export class MalformedJson extends Error {}

/**
 * Read a private JSON file, or undefined when the file is missing. A file other users can read, or that another user owns,
 * throws, as does malformed JSON (`MalformedJson`); no error repeats the file's text, which holds a token. Windows keeps no POSIX modes,
 * so there the file's owner-only access rests on the profile directory's default ACL.
 */
export function readPrivateJson(path: string): unknown {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	let text: string;
	try {
		if (process.platform !== "win32") {
			const stat = fstatSync(fd);
			if (stat.uid !== process.getuid?.()) throw new Error(`${path} is owned by another user`);
			if ((stat.mode & 0o077) !== 0) throw new Error(`${path} is accessible by other users; run \`chmod 600 ${path}\``);
		}
		// PowerShell 5.1 writes UTF-8 with a byte-order mark.
		text = readFileSync(fd, "utf8").replace(/^\uFEFF/, "");
	} finally {
		closeSync(fd);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new MalformedJson(`${path} is not JSON`);
	}
	return parsed;
}

/** Read a private `{"url", "token"}` credential file (see `readPrivateJson`), or null when it is missing. */
export function readTarget(path: string): Target | null {
	const parsed = readPrivateJson(path);
	if (parsed === undefined) return null;
	const shape = `${path} must hold {"url": "https://...", "token": "..."} and nothing else`;
	if (!isObject(parsed) || Object.keys(parsed).sort().join() !== "token,url") throw new Error(shape);
	const { url, token } = parsed;
	if (typeof url !== "string" || typeof token !== "string") throw new Error(shape);
	if (token.trim() === "") throw new Error(`${path}: token is empty`);
	return { url: httpsOrigin(`${path}: url`, url.trim()), token: token.trim() };
}

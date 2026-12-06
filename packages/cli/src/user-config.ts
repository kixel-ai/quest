import { createHash, randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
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
export const digest = (text: string) =>
	createHash("sha256").update(text).digest("hex").slice(0, 32);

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

/** Replace a private configuration file atomically. */
export function writeObject(path: string, value: object): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const next = `${path}.${randomUUID()}.new`;
	try {
		writeFileSync(next, `${JSON.stringify(value, null, "\t")}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(next, path);
	} finally {
		rmSync(next, { force: true });
	}
}

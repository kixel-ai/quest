// Fails the test process when any test changed the settings `quest setup` writes in the developer's real home. The
// preload points HOME and the agents' config variables at temporary directories, but a subprocess given an env that
// leaves HOME out still finds the account's home through the password database, as Bun's `os.homedir()` does.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

/** The files `quest setup` writes under a home directory: Claude Code's, Codex's, and Antigravity's settings. */
const SETTINGS = [
	join(".claude", "settings.json"),
	join(".codex", "hooks.json"),
	join(".gemini", "config", "hooks.json"),
];

/** T3 Code's Antigravity profiles under `home`, whose `config/hooks.json` `quest setup` also writes. */
function t3Profiles(home: string): string[] {
	const profiles = join(home, ".t3", "userdata", "providers", "antigravity");
	if (!existsSync(profiles)) return [];
	return readdirSync(profiles, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(profiles, entry.name));
}

/**
 * What `path` holds: whether it is a symlink, and a hash of its contents, so an identical rewrite reads as unchanged.
 * A directory or unreadable file has no contents to hash and reports its modification time and size instead.
 */
function state(path: string): string | null {
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (!entry) return null;
	const kind = entry.isSymbolicLink() ? "symlink" : "direct";
	const stat = statSync(path, { throwIfNoEntry: false });
	if (!stat) return `${kind} dangling`;
	try {
		return `${kind} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
	} catch (error) {
		return `${kind} ${(error as NodeJS.ErrnoException).code} ${stat.mtimeMs} ${stat.size}`;
	}
}

/** Each settings file under `homes`, by path, with its state, or null where none exists. */
export function snapshot(homes: readonly string[]): Map<string, string | null> {
	const found = new Map<string, string | null>();
	for (const home of new Set(homes))
		for (const path of [
			...SETTINGS.map((file) => join(home, file)),
			...t3Profiles(home).map((profile) => join(profile, "config", "hooks.json")),
		])
			found.set(path, state(path));
	return found;
}

/** The paths whose state differs between two snapshots of the same homes. */
export function changed(before: Map<string, string | null>, after: Map<string, string | null>): string[] {
	return [...before].filter(([path, state]) => after.get(path) !== state).map(([path]) => path);
}

/**
 * The real homes, read before the preload replaces HOME: the one this process started with, which Bun's
 * `os.homedir()` keeps, and the account's own, where a subprocess with no HOME looks.
 */
export const REAL_HOMES: readonly string[] = [homedir(), userInfo().homedir];

/** The host Codex profile before the test preload isolates agent configuration variables. */
export const REAL_CODEX_HOME = process.env.CODEX_HOME;

/** Watches the real homes' settings from now, returning a check that throws if their contents changed. */
export function guard(homes: readonly string[] = REAL_HOMES): () => void {
	const before = snapshot(homes);
	return () => {
		const paths = changed(before, snapshot(homes));
		if (paths.length > 0)
			throw new Error(
				`a test changed the developer's real settings, which every test must leave alone: ${paths.join(", ")} (or another program changed them during the test run)`,
			);
	};
}

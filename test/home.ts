// Fails the test process when any test changed the settings `quest setup` writes in the developer's real home. The
// preload points HOME and the agents' config variables at temporary directories, but a subprocess given an env that
// leaves HOME out still finds the account's home through the password database, as Bun's `os.homedir()` does.

import { statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

/** The files `quest setup` writes under a home directory: Claude Code's, Codex's, and Antigravity's settings. */
const SETTINGS = [
	join(".claude", "settings.json"),
	join(".codex", "hooks.json"),
	join(".gemini", "config", "hooks.json"),
];

/** Each settings file under `homes`, by path, with its modification time and size, or null where none exists. */
export function snapshot(homes: readonly string[]): Map<string, string | null> {
	const found = new Map<string, string | null>();
	for (const home of new Set(homes))
		for (const file of SETTINGS) {
			const path = join(home, file);
			const stat = statSync(path, { throwIfNoEntry: false });
			found.set(path, stat ? `${stat.mtimeMs} ${stat.size}` : null);
		}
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

/** Watches the real homes' settings from now, returning a check that throws if any test changed them. */
export function guard(homes: readonly string[] = REAL_HOMES): () => void {
	const before = snapshot(homes);
	return () => {
		const paths = changed(before, snapshot(homes));
		if (paths.length > 0)
			throw new Error(
				`a test changed the developer's real settings, which every test must leave alone: ${paths.join(", ")}`,
			);
	};
}

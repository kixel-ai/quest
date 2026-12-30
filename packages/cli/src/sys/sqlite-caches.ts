import { readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Keep CLI teardown independent of bun:sqlite until a command actually needs a database.
export const openSqliteCaches = new Set<() => void>();

/** The fixed aside path for a legacy cache directory moved before SQLite initialization. */
export function sqliteLegacyAside(path: string): string {
	return `${path}.removing`;
}

/** Remove legacy cache directories left after a process was interrupted during migration. */
export function removeSqliteLegacyAsides(env: NodeJS.ProcessEnv = process.env): void {
	const root = join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest");
	let names: string[];
	try {
		names = readdirSync(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	for (const name of names)
		if (name.endsWith(sqliteLegacyAside(""))) rmSync(join(root, name), { recursive: true, force: true });
}

/** Each close removes itself from the set. */
export function closeSqliteCaches(): void {
	for (const close of openSqliteCaches) close();
}

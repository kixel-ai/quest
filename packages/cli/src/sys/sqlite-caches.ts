// Keep CLI teardown independent of bun:sqlite until a command actually needs a database.
export const openSqliteCaches = new Set<() => void>();

/** Each close removes itself from the set. */
export function closeSqliteCaches(): void {
	for (const close of openSqliteCaches) close();
}

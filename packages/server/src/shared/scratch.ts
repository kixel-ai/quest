// Temporary directories under one parent of this process's own, so a shutdown removes what its unfinished work left
// without touching a concurrent `kixel-quest-sync-tree`'s.

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const parent = join(tmpdir(), `quest-tree-${process.pid}-${randomUUID()}`);

/** Call `use` with a new temporary directory, removed once it settles. */
export async function scratch<T>(use: (dir: string) => Promise<T>): Promise<T> {
	// Each time, since a temporary-file cleaner may have removed an idle server's parent.
	await mkdir(parent, { recursive: true, mode: 0o700 });
	const dir = await mkdtemp(join(parent, "clone-"));
	try {
		return await use(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Remove this process's parent directory and every {@link scratch} directory left in it. */
export async function removeScratch(): Promise<void> {
	await rm(parent, { recursive: true, force: true });
}

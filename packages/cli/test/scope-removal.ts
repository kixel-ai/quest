import { existsSync, type FSWatcher, watch } from "node:fs";
import { dirname } from "node:path";

/** Wait for systemd to remove this cgroup, even if it disappears during subscription. */
export function waitForScopeRemoval(path: string): Promise<void> {
	if (!existsSync(path)) return Promise.resolve();
	return new Promise((resolve, reject) => {
		let watcher: FSWatcher;
		const check = () => {
			if (existsSync(path)) return;
			watcher.close();
			resolve();
		};
		try {
			watcher = watch(dirname(path), check);
		} catch (error) {
			// The parent slice may have disappeared with the scope.
			if (existsSync(path)) reject(error);
			else resolve();
			return;
		}
		watcher.once("error", (error) => {
			watcher.close();
			if (existsSync(path)) reject(error);
			else resolve();
		});
		check();
	});
}

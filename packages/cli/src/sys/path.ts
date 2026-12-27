import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const plain = (path: string) =>
	process.platform === "win32" ? path.replace(/^\\\\\?\\(?:(UNC)\\)?/i, (_, unc) => (unc ? "\\\\" : "")) : path;

/** Resolve links and Windows short names without Rust's extended-length path prefix. */
export function nativeRealpath(path: string): string {
	const file = plain(path);
	try {
		return plain(realpathSync.native(file));
	} catch (error) {
		// Some mounted volumes reject GetFinalPathNameByHandleW but allow walking links.
		if (process.platform === "win32") {
			try {
				return plain(realpathSync(file));
			} catch {
				return resolve(file);
			}
		}
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolve(file);
		throw error;
	}
}

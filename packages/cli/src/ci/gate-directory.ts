// Where gates share state between one user's processes on a host.
import { accessSync, constants, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logDirectory } from "../pr/waits";
import { privateDirectory } from "../sys/state-io";

/** What a sandbox answers a write it forbids; anything else, such as a full disk, is the host's to fix. */
const UNWRITABLE = ["EACCES", "EPERM", "EROFS"];

let warned = false;

/**
 * The directory `path` names under the gate's state directory, created if missing. A sandbox that cannot write the
 * user's state directory shares one under the temporary directory instead, and says so once, since the gates there do not
 * count the host's.
 */
export function gateDirectory(path: string[] = [], env: NodeJS.ProcessEnv = process.env): string {
	const directory = join(logDirectory("gate", env), ...path);
	try {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		accessSync(directory, constants.W_OK | constants.X_OK);
		return directory;
	} catch (error) {
		if (!UNWRITABLE.includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		const root = privateDirectory(join(tmpdir(), `quest-gate-${process.getuid?.() ?? "user"}`));
		const shared = privateDirectory(join(root, path.join("-")));
		if (!warned)
			process.stderr.write(
				`quest gate: cannot write ${directory} (${(error as Error).message}), so gates here share ${shared} and do not count the host's other gates\n`,
			);
		warned = true;
		return shared;
	}
}

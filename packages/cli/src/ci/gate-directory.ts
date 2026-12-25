// Where gates share state between one user's processes on a host.
import { accessSync, constants, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logDirectory } from "../pr/waits";
import { privateDirectory } from "../sys/state-io";

/**
 * The directory `path` names under the gate's state directory, created if missing. A sandbox that cannot write the
 * user's state directory shares one under the temporary directory instead.
 */
export function gateDirectory(path: string[] = [], env: NodeJS.ProcessEnv = process.env): string {
	const directory = join(logDirectory("gate", env), ...path);
	try {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		accessSync(directory, constants.W_OK | constants.X_OK);
		return directory;
	} catch {
		const root = privateDirectory(join(tmpdir(), `quest-gate-${process.getuid?.() ?? "user"}`));
		return privateDirectory(join(root, path.join("-")));
	}
}

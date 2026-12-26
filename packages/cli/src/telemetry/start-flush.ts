// Starts a records flush in the background. Apart from the flush itself, so what triggers one never loads it.

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { questExecutable } from "../sys/program";

/**
 * The least time between the starts of scheduled passes, since each costs a token-max run and GitHub reads: at most four an
 * hour, and a queued record waits no longer than this for its pass.
 */
export const RECORDS_INTERVAL = 15 * 60_000;

/** Start the scheduler, from the executable `entry` names, in a process of its own, and return at once. */
export function startFlush(env: NodeJS.ProcessEnv, entry: string[]): void {
	const self = questExecutable(entry);
	const child = spawn(self[0], [...self.slice(1), "records", "flush", "--schedule"], {
		// Away from the session's checkout, so a long flush never holds a worktree being removed.
		cwd: homedir(),
		env,
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});
	// A flush that cannot start leaves its request for the next trigger.
	child.once("error", () => {});
	child.unref();
}

import { setTimeout as sleep } from "node:timers/promises";
import { processes, signalGroup } from "./interrupt";

/** How often a cancelled run checks whether the processes it signalled are gone. */
export const DRAIN_MS = 50;

/** The gate allows the same ten seconds to confirm teardown of a scope or a macOS process group. */
export const STOP_TIMEOUT = 10_000;

/** Signal a process group, if it still runs. One this user may not signal, such as sudo's, only warns. */
export function send(group: number, name: NodeJS.Signals): void {
	try {
		signalGroup(group, name);
	} catch (error) {
		process.stderr.write(`quest: cannot signal process group ${group}: ${(error as Error).message}\n`);
	}
}

/**
 * Every running process of the session `leader` started: its own group, and on Linux those a job-control shell gave its
 * jobs. The session a nested gate gives its command is not among them.
 */
export const session = (
	leader: number,
	all: ReturnType<typeof processes> = processes(),
): ReturnType<typeof processes> => all.filter((each) => each.group === leader || each.session === leader);

/**
 * SIGKILL the session `leader` started and the group of every process its members started, such as a nested gate's
 * command. A process whose parents already exited is no longer linked to them; only a systemd scope holds it.
 */
export function reap(leader: number, groups = new Set<number>()): void {
	const all = processes();
	const found = session(leader, all);
	const held = new Set(found);
	// The array grows as it is walked.
	for (const { pid } of found)
		for (const child of all) {
			if (child.parent !== pid || held.has(child)) continue;
			held.add(child);
			found.push(child);
		}
	// A ps snapshot can miss a fork. Always target the command's own group, even after its leader exits.
	for (const group of new Set([leader, ...found.map(({ group }) => group)])) {
		groups.add(group);
		send(group, "SIGKILL");
	}
}

/**
 * A fork can race the group signal. Probe the known groups directly, even if their parents have
 * exited and ps can no longer link them. Retire each empty group before its ID can be reused.
 */
export async function drain(groups: Set<number>): Promise<void> {
	const deadline = performance.now() + STOP_TIMEOUT;
	for (;;) {
		// Linux kill(-pgid, 0) counts zombies. On macOS a ps snapshot can miss a live fork,
		// so trust the kernel's group probe there, including its exiting-group EPERM handling.
		const live = process.platform === "linux" ? processes() : undefined;
		for (const group of groups) {
			if (live && !live.some((member) => member.group === group)) {
				groups.delete(group);
				continue;
			}
			try {
				if (!signalGroup(group, 0) || !signalGroup(group, "SIGKILL")) groups.delete(group);
			} catch (error) {
				throw new Error(`cannot confirm that process group ${group} stopped: ${(error as Error).message}`);
			}
		}
		if (!groups.size) return;
		if (performance.now() >= deadline) throw new Error(`process groups still running after SIGKILL: ${[...groups]}`);
		await sleep(DRAIN_MS);
	}
}

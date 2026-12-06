import { join } from "node:path";

import type { SessionRecord } from "@kixel-ai/quest-core/core";
import { shellCallKeys } from "./calls";
import {
	hostMetricsConsent,
	hostMetricsEnabled,
	warnHostMetrics,
} from "./telemetry-config";
import { appendLog, logDays, logDirectory, readDays } from "./waits";

/** A local exit status, keyed by harness, owning session, and tool call. */
export interface ShellExit {
	harness: string;
	session: string;
	call: string;
	exit: number;
}

const directory = (env: NodeJS.ProcessEnv) =>
	logDirectory(join("host-runs", "exits"), env);
const key = (harness: string, session: string | null, call: string) =>
	JSON.stringify([harness, session, call]);

/** Keep exits only in the sidecar that host metrics opt-out purges. */
export async function logShellExit(
	value: ShellExit,
	now: number,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	try {
		const consent = hostMetricsConsent(env);
		if (consent === undefined || hostMetricsEnabled(env) !== true) return;
		await consent(() => appendLog(directory(env), value, now, "shell exit"));
	} catch (error) {
		warnHostMetrics(error);
	}
}

function parse(line: string): ShellExit | null {
	try {
		const row = JSON.parse(line) as Partial<ShellExit> | null;
		if (
			typeof row?.harness === "string" &&
			typeof row.session === "string" &&
			typeof row.call === "string" &&
			Number.isSafeInteger(row.exit)
		)
			return row as ShellExit;
	} catch {
		// A torn sidecar line cannot hold up the record.
	}
	return null;
}

/** Read only the sidecar days needed by this post, while the caller holds the consent lock. */
export function readShellExits(
	records: readonly SessionRecord[],
	env: NodeJS.ProcessEnv,
): Map<string, number> {
	const days = new Set<string>();
	for (const record of records)
		for (const group of record.shell ?? [])
			for (const call of group.calls) {
				const local = shellCallKeys.get(call);
				if (local) days.add(local.day);
			}
	const dir = directory(env);
	if (days.size === 0) return new Map();
	return new Map(
		readDays(
			dir,
			logDays(dir).filter((day) => days.has(day)),
			parse,
			"a shell exit",
		).map((row) => [key(row.harness, row.session, row.call), row.exit]),
	);
}

/** Build the wire copy without leaving any status on the retained record. */
export function withShellExits(
	record: SessionRecord,
	exits: ReadonlyMap<string, number> | null,
): SessionRecord {
	if (record.shell === null || record.shell.length === 0) return record;
	return {
		...record,
		shell: record.shell.map((group) => ({
			...group,
			calls: group.calls.map((call) => {
				const local = shellCallKeys.get(call);
				return {
					...call,
					exit: local
						? (exits?.get(key(record.harness, record.session, local.call)) ??
							null)
						: null,
				};
			}),
		})),
	};
}

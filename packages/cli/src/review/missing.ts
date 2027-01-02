// One clock beside the installed build's PR log. Both builds can reset it under their own log lock.
// Cleanup takes every layout's existing review lock before it starts or spends a clock.
import { readFileSync, rmSync } from "node:fs";
import { save } from "../sys/state-io";
import { digest } from "./values";

// The missing-repository decision on #3174 requires a second definite answer after two weeks.
const MISSING_MS = 14 * 24 * 60 * 60 * 1000;
export const CLOCK = ".missing.v1.json";
export const clearMissing = (path: string) => rmSync(path + CLOCK, { force: true });

export function missing(path: string): { key: string; since: number } | undefined {
	try {
		const { key, since } = JSON.parse(readFileSync(path + CLOCK, "utf8"));
		if (
			typeof key === "string" &&
			/^pr:[\w-]+\/[\w.-]+#[1-9]\d*$/.test(key) &&
			path.endsWith(`${digest(key)}.v3.json`) &&
			Number.isSafeInteger(since) &&
			since > 0 &&
			since <= Date.now()
		)
			return { key, since };
	} catch {
		// A missing, corrupt or unreadable clock cannot authorize expiry.
	}
}

/** Compare with the pre-lookup snapshot so a concurrent reset or restart always wins. */
export function stillMissing(path: string, key: string, before: number | undefined) {
	const current = missing(path)?.since;
	if (current !== before) return false;
	if (current !== undefined) return Date.now() - current >= MISSING_MS;
	save(path + CLOCK, { key, since: Date.now() });
	return false;
}
